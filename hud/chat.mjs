// hud chat: a short note per Claude Code chat, kept in the tree so it syncs.
//
//   sessions/<host>/<name>.md      one note per chat: who, where, and the
//                                  newest summary Claude Code wrote of it
//
// Claude Code writes a summary into a chat's transcript each time it compacts
// the chat. That summary is the note: nothing here asks a model for one, so a
// note says only what the chat itself already said. A SessionStart hook on
// `compact` refreshes it; `hud chat note <id>` does the same by hand.
//
// Transcripts stay where they are. They hold anything a command printed, and
// they are large; the note is the part worth syncing. A token-shaped string in
// the summary is replaced before the note is written.
//
//   hud chat note <session-id | transcript.jsonl> [--name N] [--dry-run]
//   hud chat note --hook          SessionStart hook: reads the hook's JSON on
//                                 stdin, acts only on source "compact", prints
//                                 nothing and always exits 0
//   hud chat --install-hooks [--dry-run]
//                                 add that hook to ~/.claude/settings.json, once

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { claudeDir, hooksOff, installHooks, sessionName } from "./claude-code.mjs";

const MARKER = '"isCompactSummary":true';
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Shapes that are a credential on their own. Narrower than [jobs.env]'s check
// on purpose: a summary is prose full of long paths and hashes, and a note
// with those blanked would be useless. A secret in some other shape is not
// caught; the tree is private, and that is what makes this good enough.
const SECRETS = [
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/** Replace token-shaped strings. @returns {{text: string, redacted: number}} */
export function redact(text) {
  let redacted = 0;
  let out = text;
  for (const re of SECRETS) {
    out = out.replace(re, () => {
      redacted++;
      return "[redacted]";
    });
  }
  return { text: out, redacted };
}

/**
 * The newest compaction summary in a transcript, found from the end so a
 * 100 MB chat is not parsed line by line.
 * @returns {{text: string, at: string|null, cwd: string|null, sessionId: string|null}|null}
 */
export function latestSummary(file) {
  const buf = fs.readFileSync(file);
  let from = buf.length;
  while (from > 0) {
    const at = buf.lastIndexOf(MARKER, from - 1);
    if (at < 0) return null;
    const start = buf.lastIndexOf(10, at) + 1;
    let end = buf.indexOf(10, at);
    if (end < 0) end = buf.length;
    from = start;
    let rec;
    try {
      rec = JSON.parse(buf.subarray(start, end).toString("utf8"));
    } catch {
      continue;
    }
    if (rec?.isCompactSummary !== true) continue;
    const c = rec.message?.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "";
    if (!text.trim()) continue;
    return { text, at: rec.timestamp ?? null, cwd: rec.cwd ?? null, sessionId: rec.sessionId ?? null };
  }
  return null;
}

/** The summary without Claude Code's framing: preamble, reminders, the pointer back to the transcript. */
export function cleanSummary(text) {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/^This session is being continued from a previous conversation[^\n]*\n/, "")
    .replace(/\n[^\n]*If you need specific details from before compaction[\s\S]*$/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .replace(/^Summary:\s*\n/, "");
}

/** The note's file name: the chat's name, else its id. */
export function noteFile({ root, host, name, sessionId }) {
  const base = name && NAME.test(name) ? name : sessionId;
  if (!base || !(NAME.test(base) || SESSION_ID.test(base))) throw new Error(`no usable name for the note: ${JSON.stringify(base)}`);
  if (!NAME.test(host)) throw new Error(`host ${JSON.stringify(host)} is not a usable directory name`);
  return path.join(root, "sessions", host, `${base}.md`);
}

const yamlStr = (s) => JSON.stringify(String(s));

/** The note's markdown. */
export function noteText({ name, sessionId, host, cwd, at, summary }) {
  const title = name ?? sessionId;
  const date = (at ?? new Date().toISOString()).slice(0, 10);
  return [
    "---",
    `title: ${yamlStr(`${title} (${host})`)}`,
    `date: ${date}`,
    "---",
    "",
    `- session: \`${sessionId}\``,
    `- host: ${host}`,
    ...(cwd ? [`- directory: \`${cwd}\``] : []),
    `- summary written: ${at ?? "unknown"}`,
    `- resume, on ${host}: \`claude --resume ${sessionId}\``,
    "",
    summary,
    "",
  ].join("\n");
}

/** The transcript for a session id, under any project. */
export function findTranscript(sessionId, { dir = claudeDir() } = {}) {
  if (!SESSION_ID.test(sessionId)) return null;
  const projects = path.join(dir, "projects");
  let slugs = [];
  try {
    slugs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const slug of slugs) {
    const f = path.join(projects, slug, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/**
 * Write (or with dryRun, plan) one chat's note.
 * @returns {{file: string, written: boolean, redacted: number, reason?: string}}
 */
export function writeNote({ root, host, transcript, name = null, sessionId = null, dryRun = false }) {
  const s = latestSummary(transcript);
  if (!s) return { file: null, written: false, redacted: 0, reason: "no compaction summary in the transcript yet" };
  const id = sessionId ?? s.sessionId ?? path.basename(transcript, ".jsonl");
  const file = noteFile({ root, host, name, sessionId: id });
  const { text: summary, redacted } = redact(cleanSummary(s.text));
  const text = noteText({ name, sessionId: id, host, cwd: s.cwd, at: s.at, summary });
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.hud-${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  return { file, written: !dryRun, redacted, text };
}

// ------------------------------------------------------------ hook install

const HOOK_MARK = "chat note --hook";

export function hookCommands({ root, machinery }) {
  const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
  return {
    SessionStart: { matcher: "compact", command: `HUD_ROOT=${q(root)} ${q(path.join(machinery, "hud"))} ${HOOK_MARK} >/dev/null 2>&1 || true` },
  };
}

// --------------------------------------------------------------------- cli

async function hostAndRoot() {
  const { defaultRoot, loadConfigDetail } = await import("./tree.mjs");
  const { remoteConfig } = await import("./remote/config.mjs");
  const root = defaultRoot();
  const rc = remoteConfig(loadConfigDetail(root).data);
  return { root, host: rc.host ?? os.hostname().split(".")[0].toLowerCase() };
}

function takeFlag(argv, flag) {
  const i = argv.indexOf(flag);
  if (i < 0) return { value: undefined, rest: argv };
  if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
  return { value: argv[i + 1], rest: [...argv.slice(0, i), ...argv.slice(i + 2)] };
}

async function hookMain() {
  if (hooksOff()) return;
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return;
  }
  if (input?.source !== "compact") return;
  const transcript = typeof input.transcript_path === "string" ? input.transcript_path : findTranscript(String(input.session_id ?? ""));
  if (!transcript || !fs.existsSync(transcript)) return;
  const { root, host } = await hostAndRoot();
  if (!fs.existsSync(root)) return;
  writeNote({ root, host, transcript, name: sessionName(input.session_id), sessionId: input.session_id ?? null });
}

async function main(argv) {
  const [verb, ...rest] = argv;
  if (verb === "--install-hooks") {
    const dryRun = rest.includes("--dry-run");
    const machinery = path.dirname(fileURLToPath(import.meta.url));
    const { root } = await hostAndRoot();
    const file = path.join(claudeDir(), "settings.json");
    const r = installHooks({ file, commands: hookCommands({ root, machinery }), dryRun, mark: HOOK_MARK });
    if (dryRun) process.stdout.write(r.added.length ? r.text : `${file}: already installed\n`);
    else process.stdout.write(r.added.length ? `${file}: added ${r.added.join(", ")}\n` : `${file}: already installed\n`);
    return 0;
  }
  if (verb !== "note") throw new Error(`unknown verb ${JSON.stringify(verb)}; use note or --install-hooks`);
  if (rest.includes("--hook")) {
    try {
      await hookMain();
    } catch (err) {
      process.stderr.write(`hud chat note --hook: ${err.message}\n`);
    }
    return 0;
  }
  const dryRun = rest.includes("--dry-run");
  const { value: name, rest: r1 } = takeFlag(rest.filter((a) => a !== "--dry-run"), "--name");
  const [target] = r1;
  if (!target) throw new Error("usage: hud chat note <session-id | transcript.jsonl> [--name N] [--dry-run]");
  const transcript = target.endsWith(".jsonl") ? target : findTranscript(target);
  if (!transcript || !fs.existsSync(transcript)) throw new Error(`no transcript for ${JSON.stringify(target)}`);
  const sessionId = SESSION_ID.test(path.basename(transcript, ".jsonl")) ? path.basename(transcript, ".jsonl") : null;
  const { root, host } = await hostAndRoot();
  const res = writeNote({ root, host, transcript, name: name ?? sessionName(sessionId), sessionId, dryRun });
  if (!res.file) {
    process.stdout.write(`nothing written: ${res.reason}\n`);
    return 0;
  }
  if (dryRun) process.stdout.write(res.text);
  process.stdout.write(`${dryRun ? "would write" : "wrote"} ${res.file}${res.redacted ? ` (${res.redacted} token-shaped string${res.redacted === 1 ? "" : "s"} replaced)` : ""}\n`);
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`hud chat: ${err.message}\n`);
      process.exit(2);
    },
  );
}
