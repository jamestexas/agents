import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cleanSummary, hookCommands, latestSummary, noteFile, noteSession, noteText, redact, writeNote } from "../chat.mjs";
import { installHooks } from "../mail.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHAT = path.join(HERE, "..", "chat.mjs");
const ID = "11111111-2222-3333-4444-555555555555";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hud-chat-"));

const OTHER = "99999999-8888-7777-6666-555555555555";
// One with letters in it, for what depends on letter case.
const LETTERED = "abcdef01-2345-6789-abcd-ef0123456789";

function summaryLine(text, ts, id = ID) {
  return JSON.stringify({ type: "user", isCompactSummary: true, timestamp: ts, cwd: "/work/widget", sessionId: id, message: { role: "user", content: text } });
}

function transcript(dir, lines, id = ID) {
  const f = path.join(dir, `${id}.jsonl`);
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

test("noteFile is the chat's session id whatever the chat is called, and refuses a path", () => {
  assert.equal(noteFile({ root: "/r", host: "laptop", name: "widget", sessionId: ID }), `/r/sessions/laptop/${ID}.md`);
  assert.equal(noteFile({ root: "/r", host: "laptop", name: null, sessionId: ID }), `/r/sessions/laptop/${ID}.md`);
  assert.equal(noteFile({ root: "/r", host: "laptop", name: "../x", sessionId: ID }), `/r/sessions/laptop/${ID}.md`);
  assert.throws(() => noteFile({ root: "/r", host: "../h", name: "w", sessionId: ID }));
  assert.throws(() => noteFile({ root: "/r", host: "laptop", name: null, sessionId: "../../etc" }));
  assert.throws(() => noteFile({ root: "/r", host: "laptop", name: "widget", sessionId: null }), /session id/);
});

test("writeNote writes the note with session, host and the cleaned summary", () => {
  const d = tmp();
  const root = path.join(d, "hud");
  fs.mkdirSync(root);
  const f = transcript(d, [summaryLine(FRAMED(`decided X; key ghp_${"Z".repeat(36)}`), "2026-03-04T05:06:07Z")]);
  const r = writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID });
  assert.equal(r.redacted, 1);
  assert.deepEqual(fs.readdirSync(path.join(root, "sessions", "laptop")), [`${ID}.md`]);
  const text = fs.readFileSync(path.join(root, "sessions", "laptop", `${ID}.md`), "utf8");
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

// ---------------------------------------------- one note per chat, by its id
//
// A chat's name is not its identity: two chats can have the same one, and a
// chat can be given another. The session id is neither shared nor changed.

const notesDir = (root) => path.join(root, "sessions", "laptop");
const listNotes = (root) => fs.readdirSync(notesDir(root)).sort();

function treeRoot() {
  const d = tmp();
  const root = path.join(d, "hud");
  fs.mkdirSync(root);
  return { d, root };
}

// A note as it was written when the file was named by the chat's name.
function formerNote(root, name, id, summary) {
  fs.mkdirSync(notesDir(root), { recursive: true });
  const f = path.join(notesDir(root), `${name}.md`);
  fs.writeFileSync(f, noteText({ name, sessionId: id, host: "laptop", cwd: "/work/widget", at: "2026-01-01T00:00:00Z", summary }));
  return f;
}

test("two chats with the same name each keep their own note", () => {
  const { d, root } = treeRoot();
  const a = transcript(d, [summaryLine("the first chat's state", "2026-03-04T05:06:07Z")]);
  const b = transcript(d, [summaryLine("the second chat's state", "2026-03-05T05:06:07Z", OTHER)], OTHER);
  writeNote({ root, host: "laptop", transcript: a, name: "widget", sessionId: ID });
  writeNote({ root, host: "laptop", transcript: b, name: "widget", sessionId: OTHER });
  assert.deepEqual(listNotes(root), [`${ID}.md`, `${OTHER}.md`].sort());
  const first = fs.readFileSync(path.join(notesDir(root), `${ID}.md`), "utf8");
  const second = fs.readFileSync(path.join(notesDir(root), `${OTHER}.md`), "utf8");
  assert.match(first, /the first chat's state/);
  assert.match(second, /the second chat's state/);
  // Both still show the name: it is the title, not the key.
  assert.match(first, /^---\ntitle: "widget \(laptop\)"\n/);
  assert.match(second, /^---\ntitle: "widget \(laptop\)"\n/);
});

test("a renamed chat keeps one note, under its new title", () => {
  const { d, root } = treeRoot();
  const f = transcript(d, [summaryLine("before the rename", "2026-03-04T05:06:07Z")]);
  writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID });
  fs.appendFileSync(f, `${summaryLine("after the rename", "2026-03-06T05:06:07Z")}\n`);
  writeNote({ root, host: "laptop", transcript: f, name: "gadget", sessionId: ID });
  assert.deepEqual(listNotes(root), [`${ID}.md`]);
  const text = fs.readFileSync(path.join(notesDir(root), `${ID}.md`), "utf8");
  assert.match(text, /^---\ntitle: "gadget \(laptop\)"\n/);
  assert.match(text, /after the rename/);
});

test("a note says whose it is where noteSession reads it, whatever the chat is called", () => {
  for (const name of [null, "widget", 'a "quoted"\nname', "---"]) {
    const text = noteText({ name, sessionId: ID, host: "laptop", cwd: "/work", at: "2026-01-01T00:00:00Z", summary: `- session: \`${OTHER}\`` });
    assert.equal(noteSession(text), ID, JSON.stringify(name));
  }
  assert.equal(noteSession(""), null);
  assert.equal(noteSession("# a note someone wrote by hand\n"), null);
  // The line counts only in the header noteText writes, not further down.
  assert.equal(noteSession(`some text\n\n- session: \`${ID}\`\n`), null);
});

test("a chat's note from when the file had its name moves to its id", () => {
  const { d, root } = treeRoot();
  const former = formerNote(root, "widget", ID, "an older summary");
  const f = transcript(d, [summaryLine("the newest summary", "2026-03-04T05:06:07Z")]);
  const r = writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID });
  assert.equal(r.replaced, former);
  assert.deepEqual(listNotes(root), [`${ID}.md`]);
  assert.match(fs.readFileSync(path.join(notesDir(root), `${ID}.md`), "utf8"), /the newest summary/);
});

test("another chat's note under the same name is left as it is", () => {
  const { d, root } = treeRoot();
  const theirs = formerNote(root, "widget", OTHER, "the other chat's summary");
  const before = fs.readFileSync(theirs, "utf8");
  const f = transcript(d, [summaryLine("this chat's summary", "2026-03-04T05:06:07Z")]);
  const r = writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID });
  assert.equal(r.replaced, null);
  assert.deepEqual(listNotes(root), [`${ID}.md`, "widget.md"].sort());
  assert.equal(fs.readFileSync(theirs, "utf8"), before);
});

test("a file under the chat's name that is not one of these notes is left as it is", () => {
  const mine = `- session: \`${ID}\``;
  for (const text of [
    // The chat's session line, but not where a note carries it.
    `# widget, my own notes\n\n${mine}\n`,
    // On the very line a note carries it, under a rule that is not the end
    // of a front matter, since nothing opened one.
    `# widget\nmy own notes\nabout this chat\n---\n\n${mine}\n`,
    // A note's header with a line someone added to it.
    `---\ntitle: "widget (laptop)"\ndate: 2026-01-01\ntags: [keep]\n---\n\n${mine}\n`,
    // Front matter that does not close where a note's does.
    `---\ntitle: "widget (laptop)"\ndate: 2026-01-01\nkept: yes\n\n${mine}\n`,
    // No blank line between the front matter and the session line's place.
    `---\ntitle: "widget (laptop)"\ndate: 2026-01-01\n---\nmy own line\n${mine}\n`,
  ]) {
    const { d, root } = treeRoot();
    fs.mkdirSync(notesDir(root), { recursive: true });
    const byHand = path.join(notesDir(root), "widget.md");
    fs.writeFileSync(byHand, text);
    assert.equal(noteSession(text), null, text);
    const f = transcript(d, [summaryLine("s", "2026-03-04T05:06:07Z")]);
    const r = writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID });
    assert.equal(r.replaced, null, text);
    assert.equal(fs.readFileSync(byHand, "utf8"), text);
  }
});

test("only the file under the chat's name is looked at: a copy kept beside it stays", () => {
  const { d, root } = treeRoot();
  const kept = formerNote(root, "widget-before-the-refactor", ID, "a summary someone kept");
  const f = transcript(d, [summaryLine("s", "2026-03-04T05:06:07Z")]);
  const r = writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID });
  assert.equal(r.replaced, null);
  assert.ok(fs.existsSync(kept));
});

test("a chat named by its own id never has its note taken for an older one", () => {
  // Where file names ignore letter case the two spellings are one file, and
  // removing the "older" one would remove the note just written.
  assert.notEqual(LETTERED.toUpperCase(), LETTERED);
  for (const name of [LETTERED, LETTERED.toUpperCase()]) {
    const { d, root } = treeRoot();
    const f = transcript(d, [summaryLine("s", "2026-03-04T05:06:07Z", LETTERED)], LETTERED);
    writeNote({ root, host: "laptop", transcript: f, name, sessionId: LETTERED });
    fs.copyFileSync(path.join(notesDir(root), `${LETTERED}.md`), path.join(notesDir(root), `${name}.md`));
    const r = writeNote({ root, host: "laptop", transcript: f, name, sessionId: LETTERED });
    assert.equal(r.replaced, null, name);
    assert.ok(fs.existsSync(path.join(notesDir(root), `${LETTERED}.md`)), name);
    assert.ok(fs.existsSync(path.join(notesDir(root), `${name}.md`)), name);
  }
});

test("the older note stays when the new one cannot be put in place", () => {
  const { d, root } = treeRoot();
  const former = formerNote(root, "widget", ID, "an older summary");
  const before = fs.readFileSync(former, "utf8");
  // Something that is not a file sits where the note goes.
  fs.mkdirSync(path.join(notesDir(root), `${ID}.md`, "in-the-way"), { recursive: true });
  const f = transcript(d, [summaryLine("the newest summary", "2026-03-04T05:06:07Z")]);
  assert.throws(() => writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID }));
  assert.equal(fs.readFileSync(former, "utf8"), before);
});

test("dryRun says which older note it would replace and removes nothing", () => {
  const { d, root } = treeRoot();
  const former = formerNote(root, "widget", ID, "an older summary");
  const f = transcript(d, [summaryLine("s", "2026-03-04T05:06:07Z")]);
  const r = writeNote({ root, host: "laptop", transcript: f, name: "widget", sessionId: ID, dryRun: true });
  assert.equal(r.written, false);
  assert.equal(r.replaced, former);
  assert.deepEqual(listNotes(root), ["widget.md"]);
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

// A chat's name, as Claude Code records it for a running session.
function nameSession(claude, id, name, pid) {
  fs.mkdirSync(path.join(claude, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: id, name }));
}

test("the hook files a named chat's note under its id, and two chats called the same do not share one", () => {
  const { d, root } = treeRoot();
  const claude = path.join(d, "claude");
  nameSession(claude, ID, "widget", 101);
  nameSession(claude, OTHER, "widget", 102);
  const a = transcript(d, [summaryLine("the first chat's state", "2026-01-01T00:00:00Z")]);
  const b = transcript(d, [summaryLine("the second chat's state", "2026-01-02T00:00:00Z", OTHER)], OTHER);

  for (const [id, f] of [[ID, a], [OTHER, b]]) {
    const r = hook({ session_id: id, transcript_path: f, source: "compact" }, { root });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  }
  const notes = path.join(root, "sessions");
  const [host] = fs.readdirSync(notes);
  assert.deepEqual(fs.readdirSync(path.join(notes, host)).sort(), [`${ID}.md`, `${OTHER}.md`].sort());
  const first = fs.readFileSync(path.join(notes, host, `${ID}.md`), "utf8");
  assert.match(first, /the first chat's state/);
  assert.match(first, /^---\ntitle: "widget \(/);
  assert.match(fs.readFileSync(path.join(notes, host, `${OTHER}.md`), "utf8"), /the second chat's state/);
});

function chatCli(args, { root, claude }) {
  const env = { ...process.env, HUD_ROOT: root, CLAUDE_CONFIG_DIR: claude };
  return spawnSync(process.execPath, [CHAT, ...args], { env, encoding: "utf8" });
}

test("hud chat note names the file by the session id, and says when it replaces the note under the chat's name", () => {
  const { d, root } = treeRoot();
  const claude = path.join(d, "claude");
  const f = transcript(d, [summaryLine("the state", "2026-01-01T00:00:00Z")]);

  let r = chatCli(["note", f, "--name", "widget"], { root, claude });
  assert.equal(r.status, 0, r.stderr);
  const [host] = fs.readdirSync(path.join(root, "sessions"));
  const dir = path.join(root, "sessions", host);
  const file = path.join(dir, `${ID}.md`);
  assert.equal(r.stdout, `wrote ${file}\n`);

  // The same chat's note from before, under its name.
  const former = path.join(dir, "widget.md");
  fs.writeFileSync(former, fs.readFileSync(file, "utf8"));

  r = chatCli(["note", f, "--name", "widget", "--dry-run"], { root, claude });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.endsWith(`would write ${file}\nwould remove ${former}: this chat's note under its name, from before notes were named by session id\n`), r.stdout);
  assert.ok(fs.existsSync(former));

  r = chatCli(["note", f, "--name", "widget"], { root, claude });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `wrote ${file}\nremoved ${former}: this chat's note under its name, from before notes were named by session id\n`);
  assert.deepEqual(fs.readdirSync(dir), [`${ID}.md`]);
});
