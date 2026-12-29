// hud chat: a short note per Claude Code chat, kept in the tree so it syncs.
//
//   sessions/<host>/<session-id>.md   one note per chat: who, where, and the
//                                     newest summary Claude Code wrote of it
//
// The file is named by the session id, not by the chat's name. Two chats can
// have the same name, and a chat can be given another; neither changes its
// id. The name is the note's title.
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

import { CHAT_HOOK_MARK as HOOK_MARK, chatHookCommands as hookCommands, claudeDir, hooksOff, installHooks, sessionName } from "./claude-code.mjs";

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

/**
 * The note's file: the chat's session id. Never its name, which another chat
 * on the same host can share and which a rename changes.
 */
export function noteFile({ root, host, sessionId }) {
  if (!sessionId || !NAME.test(sessionId)) throw new Error(`no usable session id for the note: ${JSON.stringify(sessionId)}`);
  if (!NAME.test(host)) throw new Error(`host ${JSON.stringify(host)} is not a usable directory name`);
  return path.join(root, "sessions", host, `${sessionId}.md`);
}

const yamlStr = (s) => JSON.stringify(String(s));

// The line of a note that says which chat it is of, and where it sits: after
// a front matter of exactly title and date, and a blank line. noteText writes
// it there and noteSession reads it there, and nowhere else, because the
// summary below it is the chat's own text and can quote anything.
const sessionLine = (sessionId) => `- session: \`${sessionId}\``;
const SESSION_LINE = /^- session: `([^`]+)`$/;
const SESSION_LINE_AT = 5;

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
    sessionLine(sessionId),
    `- host: ${host}`,
    ...(cwd ? [`- directory: \`${cwd}\``] : []),
    `- summary written: ${at ?? "unknown"}`,
    `- resume, on ${host}: \`claude --resume ${sessionId}\``,
    "",
    summary,
    "",
  ].join("\n");
}

/**
 * The session id a note says it is of; null for text that is not one of
 * these notes. Only the header noteText writes is read.
 */
export function noteSession(text) {
  const lines = String(text).split("\n", SESSION_LINE_AT + 1);
  if (lines[0] !== "---" || lines[3] !== "---" || lines[4] !== "") return null;
  return SESSION_LINE.exec(lines[SESSION_LINE_AT] ?? "")?.[1] ?? null;
}

/**
 * The file this chat's note had when notes were named by the chat's name, if
 * it is still there and is this chat's. It is the one file an earlier `hud
 * chat` would have overwritten with this very note, so replacing it loses
 * nothing; any other file is someone's to keep. Whose it is comes from the
 * note, not from its name: another chat called the same may have written it.
 * @returns {string|null}
 */
function formerNote({ file, name, sessionId }) {
  if (!name || !NAME.test(name)) return null;
  // A chat named by its own id has one file, and where file names ignore
  // letter case that holds however the name is capitalised.
  if (name.toLowerCase() === String(sessionId).toLowerCase()) return null;
  const former = path.join(path.dirname(file), `${name}.md`);
  let head;
  try {
    const fd = fs.openSync(former, "r");
    try {
      const buf = Buffer.alloc(4096);
      head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  return noteSession(head) === sessionId ? former : null;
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
 * Write (or with dryRun, plan) one chat's note. `replaced` is the chat's note
 * under its name, from before notes were named by session id, which this
 * write removes (or with dryRun, would).
 * @returns {{file: string, written: boolean, redacted: number, replaced?: string|null, reason?: string}}
 */
export function writeNote({ root, host, transcript, name = null, sessionId = null, dryRun = false }) {
  const s = latestSummary(transcript);
  if (!s) return { file: null, written: false, redacted: 0, reason: "no compaction summary in the transcript yet" };
  const id = sessionId ?? s.sessionId ?? path.basename(transcript, ".jsonl");
  const file = noteFile({ root, host, sessionId: id });
  const { text: summary, redacted } = redact(cleanSummary(s.text));
  const text = noteText({ name, sessionId: id, host, cwd: s.cwd, at: s.at, summary });
  const replaced = formerNote({ file, name, sessionId: id });
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.hud-${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
    // Only once the note is in place under its id.
    if (replaced) {
      try {
        fs.rmSync(replaced, { force: true });
      } catch (err) {
        throw new Error(`wrote ${file}, but could not remove this chat's note under its name, ${replaced}: ${err.message}`);
      }
    }
  }
  return { file, written: !dryRun, redacted, text, replaced };
}

// ------------------------------------------------------------ hook install

// The hook's command and marker live in claude-code.mjs, so `hud mail
// --install-hooks` can add it without importing a command.
export { CHAT_HOOK_MARK as HOOK_MARK, chatHookCommands as hookCommands } from "./claude-code.mjs";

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
  if (res.replaced) process.stdout.write(`${dryRun ? "would remove" : "removed"} ${res.replaced}: this chat's note under its name, from before notes were named by session id\n`);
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
