import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cleanSummary, hookCommands, latestSummary, noteFile, redact, writeNote } from "../chat.mjs";
import { installHooks } from "../mail.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHAT = path.join(HERE, "..", "chat.mjs");
const ID = "11111111-2222-3333-4444-555555555555";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hud-chat-"));

function summaryLine(text, ts) {
  return JSON.stringify({ type: "user", isCompactSummary: true, timestamp: ts, cwd: "/work/widget", sessionId: ID, message: { role: "user", content: text } });
}

function transcript(dir, lines) {
  const f = path.join(dir, `${ID}.jsonl`);
  fs.writeFileSync(f, `${lines.join("\n")}\n`);
  return f;
}

const FRAMED = (body) =>
  `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\ntools used\n</system-reminder>\nSummary:\n${body}\n\nIf you need specific details from before compaction (like exact code snippets), read the full transcript at: /x/${ID}.jsonl`;

test("latestSummary takes the newest compaction summary and skips a broken line", () => {
  const d = tmp();
  const f = transcript(d, [
    JSON.stringify({ type: "user", message: { content: "hello" } }),
    summaryLine("first summary", "2026-01-01T00:00:00Z"),
    JSON.stringify({ type: "assistant", message: { content: "mentions \"isCompactSummary\":true in passing" } }),
    summaryLine("second summary", "2026-01-02T00:00:00Z"),
    '{"isCompactSummary":true, broken',
    JSON.stringify({ type: "user", message: { content: "after" } }),
  ]);
  const s = latestSummary(f);
  assert.equal(s.text, "second summary");
  assert.equal(s.at, "2026-01-02T00:00:00Z");
  assert.equal(s.cwd, "/work/widget");
});

test("latestSummary is null for a chat never compacted", () => {
  const d = tmp();
  assert.equal(latestSummary(transcript(d, [JSON.stringify({ type: "user", message: { content: "hi" } })])), null);
});

test("cleanSummary drops Claude Code's framing and keeps the body", () => {
  assert.equal(cleanSummary(FRAMED("## 1. Goal\nship it")), "## 1. Goal\nship it");
});

test("redact replaces credential shapes and leaves long paths alone", () => {
  const pat = `ghp_${"A".repeat(36)}`;
  const path40 = "-Users-someone-github-octo-cat-widget-service-checkout";
  const { text, redacted } = redact(`token ${pat} and github_pat_${"b".repeat(30)} at ${path40}`);
  assert.equal(redacted, 2);
  assert.ok(!text.includes(pat));
  assert.ok(text.includes(path40));
});

test("noteFile uses the chat's name, else its id, and refuses a path", () => {
  assert.equal(noteFile({ root: "/r", host: "laptop", name: "widget", sessionId: ID }), "/r/sessions/laptop/widget.md");
  assert.equal(noteFile({ root: "/r", host: "laptop", name: null, sessionId: ID }), `/r/sessions/laptop/${ID}.md`);
  assert.equal(noteFile({ root: "/r", host: "laptop", name: "../x", sessionId: ID }), `/r/sessions/laptop/${ID}.md`);
  assert.throws(() => noteFile({ root: "/r", host: "../h", name: "w", sessionId: ID }));
  assert.throws(() => noteFile({ root: "/r", host: "laptop", name: null, sessionId: "../../etc" }));
});

test("writeNote writes the note with session, host and the cleaned summary", () => {
  const d = tmp();
  const root = path.join(d, "hud");
  fs.mkdirSync(root);
  const f = transcript(d, [summaryLine(FRAMED(`decided X; key ghp_${"Z".repeat(36)}`), "2026-03-04T05:06:07Z")]);
  const r = writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID });
  assert.equal(r.redacted, 1);
  const text = fs.readFileSync(path.join(root, "sessions", "laptop", "widget.md"), "utf8");
  assert.match(text, /^---\ntitle: "widget \(laptop\)"\ndate: 2026-03-04\n---\n/);
  assert.match(text, new RegExp(`claude --resume ${ID}`));
  assert.match(text, /decided X; key \[redacted\]/);
  assert.ok(!text.includes("system-reminder"));
  assert.ok(!text.includes("If you need specific details"));
});

test("writeNote with dryRun writes nothing", () => {
  const d = tmp();
  const f = transcript(d, [summaryLine("s", "2026-01-01T00:00:00Z")]);
  const r = writeNote({ root: path.join(d, "hud"), host: "laptop", transcript: f, sessionId: ID, dryRun: true });
  assert.equal(r.written, false);
  assert.ok(!fs.existsSync(path.join(d, "hud", "sessions")));
});

function hook(input, { root, extraEnv = {} }) {
  const env = { ...process.env, HUD_ROOT: root, CLAUDE_CONFIG_DIR: path.join(root, "..", "claude"), ...extraEnv };
  delete env.HUD_MAIL;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [CHAT, "note", "--hook"], { input: JSON.stringify(input), env, encoding: "utf8" });
}

test("the hook writes a note on compact, prints nothing, and ignores other starts", () => {
  const d = tmp();
  const root = path.join(d, "hud");
  fs.mkdirSync(root);
  const f = transcript(d, [summaryLine("the state", "2026-01-01T00:00:00Z")]);
  const notes = path.join(root, "sessions");

  let r = hook({ session_id: ID, transcript_path: f, source: "startup" }, { root });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.ok(!fs.existsSync(notes));

  r = hook({ session_id: ID, transcript_path: f, source: "compact" }, { root });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  const [host] = fs.readdirSync(notes);
  assert.match(fs.readFileSync(path.join(notes, host, `${ID}.md`), "utf8"), /the state/);
});

test("the hook stays out of headless sessions and survives bad input", () => {
  const d = tmp();
  const root = path.join(d, "hud");
  fs.mkdirSync(root);
  const f = transcript(d, [summaryLine("s", "2026-01-01T00:00:00Z")]);
  let r = hook({ session_id: ID, transcript_path: f, source: "compact" }, { root, extraEnv: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } });
  assert.equal(r.status, 0);
  assert.ok(!fs.existsSync(path.join(root, "sessions")));
  r = spawnSync(process.execPath, [CHAT, "note", "--hook"], { input: "not json", env: { ...process.env, HUD_ROOT: root }, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("install adds one compact SessionStart hook, once, beside the mail hooks", () => {
  const d = tmp();
  const file = path.join(d, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup|resume|clear", hooks: [{ type: "command", command: "x hud mail --hook --event start" }] }] } }));
  const commands = hookCommands({ root: "/r", machinery: "/m" });
  const a = installHooks({ file, commands, mark: "chat note --hook" });
  assert.deepEqual(a.added, ["SessionStart"]);
  const b = installHooks({ file, commands, mark: "chat note --hook" });
  assert.deepEqual(b.added, []);
  const s = JSON.parse(fs.readFileSync(file, "utf8")).hooks.SessionStart;
  assert.equal(s.length, 2);
  assert.equal(s[1].matcher, "compact");
  assert.match(s[1].hooks[0].command, />\/dev\/null 2>&1 \|\| true$/);
});

const MAIL = path.join(HERE, "..", "mail.mjs");

function mailCli(args, claude, root) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, HUD_ROOT: root };
  return spawnSync(process.execPath, [MAIL, ...args], { env, encoding: "utf8" });
}

test("hud mail --install-hooks adds the chat-note hook too, and --check-hooks says so", () => {
  const d = tmp();
  const claude = path.join(d, "claude");
  const root = path.join(d, "hud");
  fs.mkdirSync(root);

  let r = mailCli(["--check-hooks"], claude, root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /missing mail, chat; 'hud mail --install-hooks' adds them/);

  r = mailCli(["--install-hooks"], claude, root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /chat notes SessionStart: added/);
  const s = JSON.parse(fs.readFileSync(path.join(claude, "settings.json"), "utf8")).hooks.SessionStart;
  assert.deepEqual(s.map((e) => e.matcher), ["startup|resume|clear", "compact"]);

  r = mailCli(["--install-hooks"], claude, root);
  assert.match(r.stdout, /unchanged/);

  r = mailCli(["--check-hooks", "--json"], claude, root);
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout).installed, { mail: true, chat: true });
});

test("--check-hooks reports an unreadable settings file instead of calling it empty", () => {
  const d = tmp();
  const claude = path.join(d, "claude");
  fs.mkdirSync(claude);
  fs.writeFileSync(path.join(claude, "settings.json"), "{ not json");
  const r = mailCli(["--check-hooks", "--json"], claude, d);
  assert.equal(r.status, 1);
  assert.ok(JSON.parse(r.stdout).error);
});
