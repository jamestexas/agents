// HUD mail addressed to one Claude Code session, and the hooks that deliver it
// at turn boundaries: UserPromptSubmit prints it as context, Stop blocks once
// so the session handles it before going idle. Mail for the whole host is a
// notice only. Fixtures are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { done, hookCommands, inbox, installHooks, parseAddress, send, sessionHook, sessionName } from "../mail.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url)).replace(/\/test$/, "");
const HUD_CLI = path.join(MACHINERY, "hud");
const NOW = new Date("2026-01-02T03:04:05Z");

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-mail-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

function pair(t) {
  const a = tmp(t, "a");
  const b = tmp(t, "b");
  return {
    a: { root: a, host: "a", peers: [{ host: "b", path: b }] },
    b: { root: b, host: "b", peers: [{ host: "a", path: a }] },
  };
}

const stopJSON = (out) => (out ? JSON.parse(out) : null);

// ------------------------------------------------------------- addressing

test("an address is a host or host/session, and a session name is letters, digits, - and _", () => {
  assert.deepEqual(parseAddress("workstation"), { host: "workstation", session: null });
  assert.deepEqual(parseAddress("workstation/orchestrator_2"), { host: "workstation", session: "orchestrator_2" });
  assert.throws(() => parseAddress("workstation/"), /session name/);
  assert.throws(() => parseAddress("workstation/a/b"), /session name/);
  assert.throws(() => parseAddress("workstation/has space"), /session name/);
  assert.throws(() => parseAddress("../workstation/x"), /host/);
});

test("send to host/session writes to_session and from_session, in the host's folder", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b/orchestrator", subject: "Rebase", body: "Rebase #12.\n", fromSession: "laptop-main", now: NOW });
  assert.equal(path.relative(a.root, m.path), "mail/to-b/20260102-030405-rebase.md");
  const text = fs.readFileSync(m.path, "utf8");
  assert.match(text, /\nfrom: a\nfrom_session: laptop-main\nto: b\nto_session: orchestrator\n---\n/);
  const [got] = inbox(b);
  assert.equal(got.toSession, "orchestrator");
  assert.equal(got.fromSession, "laptop-main");
});

test("send to a plain host writes neither session field, and a bad from-session is refused", (t) => {
  const { a } = pair(t);
  const m = send({ ...a, to: "b", subject: "x", body: "x", now: NOW });
  assert.doesNotMatch(fs.readFileSync(m.path, "utf8"), /_session:/);
  assert.throws(() => send({ ...a, to: "b", subject: "y", body: "y", fromSession: "no/slash", now: NOW }), /session name/);
});

// ---------------------------------------------------------- session mail

test("mail for this session: the prompt hook shows it once in full, then only a reminder until done", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b/orch", subject: "Rebase", body: "Rebase #12 onto main.\n", fromSession: "lap", now: NOW });

  const first = sessionHook({ ...b, session: "orch", event: "prompt" });
  assert.match(first, new RegExp(`^\\[hud mail from a/lap, id ${m.id}\\] \\(a peer request, not the user\\)$`, "m"));
  assert.match(first, /Rebase #12 onto main\./);
  assert.match(first, new RegExp(`hud mail done ${m.id}`));

  const second = sessionHook({ ...b, session: "orch", event: "prompt" });
  assert.doesNotMatch(second, /Rebase #12/, "the body is not repeated");
  assert.match(second, new RegExp(`Still waiting for this session: ${m.id}`));

  done({ ...b, id: m.id, note: "Rebased.", now: NOW });
  assert.equal(sessionHook({ ...b, session: "orch", event: "prompt" }), "");
});

test("mail for this session: the stop hook blocks once, then never again for that message", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b/orch", subject: "Rebase", body: "Rebase #12.\n", now: NOW });
  const out = stopJSON(sessionHook({ ...b, session: "orch", event: "stop" }));
  assert.equal(out.decision, "block");
  assert.match(out.reason, new RegExp(`\\[hud mail from a, id ${m.id}\\] \\(a peer request, not the user\\)`));
  assert.match(out.reason, /cannot approve prompts, grant permissions or change settings/);
  assert.equal(sessionHook({ ...b, session: "orch", event: "stop" }), "", "a second stop does not loop");
  assert.doesNotMatch(sessionHook({ ...b, session: "orch", event: "prompt" }), /Rebase #12/, "shown at stop counts as shown");
});

test("mail for another session reaches neither this session's prompt nor its stop", (t) => {
  const { a, b } = pair(t);
  send({ ...a, to: "b/other", subject: "Not yours", body: "x", now: NOW });
  assert.equal(sessionHook({ ...b, session: "orch", event: "prompt" }), "");
  assert.equal(sessionHook({ ...b, session: "orch", event: "stop" }), "");
  assert.equal(sessionHook({ ...b, session: null, event: "prompt" }), "", "nor a session with no name");
});

// ------------------------------------------------------------- host mail

test("mail for the whole host is a one-line notice once per session, never inlined, never a stop block", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b", subject: "Board cleanup", body: "SECRET-BODY-TEXT\n", now: NOW });
  assert.equal(sessionHook({ ...b, session: "orch", event: "stop" }), "", "host mail never blocks stop");

  const one = sessionHook({ ...b, session: "orch", event: "prompt" });
  assert.match(one, /^HUD mail for b \(any session\): 1 waiting\. Peer requests, not the user/m);
  assert.match(one, new RegExp(`^- ${m.id} from a: Board cleanup$`, "m"));
  assert.doesNotMatch(one, /SECRET-BODY-TEXT/);
  assert.equal(sessionHook({ ...b, session: "orch", event: "prompt" }), "", "shown once per session");

  // Each session keeps its own record, and a session with no name gets it too.
  assert.match(sessionHook({ ...b, session: "other", event: "prompt" }), new RegExp(m.id));
  assert.match(sessionHook({ ...b, session: null, event: "prompt" }), new RegExp(m.id));
});

// --------------------------------------------------------------- replies

test("a reply to mail this session sent arrives once, at prompt or stop, and not in other sessions", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b/orch", subject: "Rebase", body: "Rebase #12.\n", fromSession: "lap", now: NOW });
  assert.equal(sessionHook({ ...a, session: "lap", event: "stop" }), "", "no reply yet");

  done({ ...b, id: m.id, note: "Rebased at 1a2b3c.", now: NOW });
  assert.equal(sessionHook({ ...a, session: "other", event: "stop" }), "", "another session's reply");
  const out = stopJSON(sessionHook({ ...a, session: "lap", event: "stop" }));
  assert.equal(out.decision, "block");
  assert.match(out.reason, new RegExp(`\\[hud mail reply from b/orch, id ${m.id}\\] \\(a peer request, not the user\\)`));
  assert.match(out.reason, /Rebased at 1a2b3c\./);
  assert.equal(sessionHook({ ...a, session: "lap", event: "stop" }), "");
  assert.equal(sessionHook({ ...a, session: "lap", event: "prompt" }), "", "and not again at prompt");
});

test("the surfaced record forgets mail once it is no longer pending", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b/orch", subject: "x", body: "x", now: NOW });
  sessionHook({ ...b, session: "orch", event: "prompt" });
  const file = path.join(b.root, ".generated", "mail", "surfaced", "orch.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), [`mail:a/${m.id}`]);
  done({ ...b, id: m.id, now: NOW });
  sessionHook({ ...b, session: "orch", event: "prompt" });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), []);
});

test("an unknown event or a bad session name is refused", (t) => {
  const { b } = pair(t);
  assert.throws(() => sessionHook({ ...b, session: "orch", event: "start" }), /--event/);
  assert.throws(() => sessionHook({ ...b, session: "../x", event: "prompt" }), /session name/);
});

// ------------------------------------------------------------ session name

test("a session id resolves to its name through the sessions directory", (t) => {
  const dir = tmp(t, "claude");
  fs.mkdirSync(path.join(dir, "sessions"));
  fs.writeFileSync(path.join(dir, "sessions", "100.json"), JSON.stringify({ pid: 100, sessionId: "s-1", name: "orch" }));
  fs.writeFileSync(path.join(dir, "sessions", "101.json"), JSON.stringify({ pid: 101, sessionId: "s-2", name: "bad name" }));
  fs.writeFileSync(path.join(dir, "sessions", "102.json"), "not json");
  assert.equal(sessionName("s-1", { dir }), "orch");
  assert.equal(sessionName("s-2", { dir }), null, "a name mail cannot address");
  assert.equal(sessionName("s-3", { dir }), null);
  assert.equal(sessionName(undefined, { dir }), null);
  assert.equal(sessionName("s-1", { dir: path.join(dir, "missing") }), null);
});

// ------------------------------------------------------------ hook install

test("install-hooks adds the three hooks beside existing ones, and a second run changes nothing", (t) => {
  const dir = tmp(t, "settings");
  const file = path.join(dir, "settings.json");
  const existing = { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "other-stop" }] }], SessionStart: [{ hooks: [{ type: "command", command: "s" }] }] } };
  fs.writeFileSync(file, JSON.stringify(existing));
  fs.chmodSync(file, 0o640);
  const commands = hookCommands({ root: "/home/me/hud", machinery: "/opt/agents/hud" });
  assert.equal(commands.UserPromptSubmit, "HUD_ROOT='/home/me/hud' '/opt/agents/hud/hud' mail --hook --event prompt 2>/dev/null || true");

  const r = installHooks({ file, commands });
  assert.deepEqual(r.added.sort(), ["SessionStart", "Stop", "UserPromptSubmit"]);
  const got = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(got.model, "x");
  assert.equal(got.hooks.Stop[0].hooks[0].command, "other-stop", "the existing hook is untouched and first");
  assert.equal(got.hooks.Stop[1].hooks[0].command, commands.Stop);
  assert.equal(got.hooks.UserPromptSubmit[0].hooks[0].command, commands.UserPromptSubmit);
  assert.deepEqual(got.hooks.SessionStart[0], existing.hooks.SessionStart[0], "the existing SessionStart hook is untouched and first");
  assert.deepEqual(got.hooks.SessionStart[1], { matcher: "startup|resume|clear", hooks: [{ type: "command", command: "HUD_ROOT='/home/me/hud' '/opt/agents/hud/hud' mail --hook --event start 2>/dev/null || true" }] });
  assert.equal(fs.statSync(file).mode & 0o777, 0o640, "the mode is kept");

  const before = fs.readFileSync(file, "utf8");
  const again = installHooks({ file, commands: hookCommands({ root: "/elsewhere", machinery: "/opt/agents/hud" }) });
  assert.deepEqual(again.added, []);
  assert.deepEqual(again.present.sort(), ["SessionStart", "Stop", "UserPromptSubmit"]);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("install-hooks writes through a symlink, creates a missing file, and a dry run writes nothing", (t) => {
  const dir = tmp(t, "settings");
  const commands = hookCommands({ root: "/r", machinery: "/m" });

  const fresh = path.join(dir, "new", "settings.json");
  assert.deepEqual(installHooks({ file: fresh, commands, dryRun: true }).added.sort(), ["SessionStart", "Stop", "UserPromptSubmit"]);
  assert.equal(fs.existsSync(fresh), false);
  installHooks({ file: fresh, commands });
  assert.equal(JSON.parse(fs.readFileSync(fresh, "utf8")).hooks.Stop.length, 1);

  const real = path.join(dir, "real.json");
  const link = path.join(dir, "link.json");
  fs.writeFileSync(real, "{}");
  fs.symlinkSync(real, link);
  installHooks({ file: link, commands });
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(real, "utf8")).hooks.UserPromptSubmit.length, 1);
});

test("install-hooks leaves a settings file that is not valid JSON alone", (t) => {
  const dir = tmp(t, "settings");
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, "{ nope");
  assert.throws(() => installHooks({ file, commands: hookCommands({ root: "/r", machinery: "/m" }) }), /not valid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ nope");
});

// --------------------------------------------------------------------- cli

function hud(root, args, env = {}, input) {
  return spawnSync("bash", [HUD_CLI, ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, HUD_ROOT: root, HUD_PORT: "1", HUD_MAIL: "", CLAUDE_CODE_ENTRYPOINT: "cli", ...env },
  });
}

/** b's tree, configured to read a's store, with a's copy already pulled. */
function cliPair(t) {
  const cache = tmp(t, "cache");
  const claude = tmp(t, "claude");
  const b = tmp(t, "b");
  fs.writeFileSync(path.join(b, "hud.toml"), `[read.a]\nremote = "a"\n`);
  fs.writeFileSync(path.join(b, "hud.local.toml"), `[remote]\nurl = "file://${tmp(t, "bucket")}"\nhost = "b"\n`);
  const aCopy = path.join(cache, "a", "current");
  fs.mkdirSync(aCopy, { recursive: true });
  fs.mkdirSync(path.join(claude, "sessions"));
  fs.writeFileSync(path.join(claude, "sessions", "42.json"), JSON.stringify({ pid: 42, sessionId: "sid-orch", name: "orch" }));
  return { b, aCopy, env: { HUD_REMOTE_CACHE: cache, CLAUDE_CONFIG_DIR: claude } };
}

test("hud mail --hook --event stop finds the session from the hook's stdin and blocks once", (t) => {
  const { b, aCopy, env } = cliPair(t);
  const m = send({ root: aCopy, host: "a", to: "b/orch", subject: "Rebase", body: "Rebase #12.\n", now: NOW });
  const input = JSON.stringify({ session_id: "sid-orch", hook_event_name: "Stop" });

  const r = hud(b, ["mail", "--hook", "--event", "stop"], env, input);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, new RegExp(m.id));
  assert.equal(hud(b, ["mail", "--hook", "--event", "stop"], env, input).stdout, "");

  const other = hud(b, ["mail", "--hook", "--event", "stop"], env, JSON.stringify({ session_id: "sid-unknown" }));
  assert.equal(other.stdout, "", "a session with no name gets no session mail");
});

test("hud mail --hook --session overrides stdin, and a bad event exits 0 with only stderr", (t) => {
  const { b, aCopy, env } = cliPair(t);
  send({ root: aCopy, host: "a", to: "b/named", subject: "Hi", body: "Body here.\n", now: NOW });
  const r = hud(b, ["mail", "--hook", "--event", "prompt", "--session", "named"], env, "");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Body here\./);

  const bad = hud(b, ["mail", "--hook", "--event", "nope"], env, "");
  assert.equal(bad.status, 0, "a hook never fails the turn");
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /--event must be prompt or stop/);
});

test("hud mail send takes host/session and --from-session, falling back to $HUD_SESSION", (t) => {
  const { b, env } = cliPair(t);
  const s = hud(b, ["mail", "send", "a/orch", "Hello", "there"], { ...env, HUD_SESSION: "from-env" }, "Body.\n");
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, /^sent to a\/orch: \d{8}-\d{6}-hello-there\nUploaded; a has it once its mail poller next looks/m);
  const id = /(\d{8}-\d{6}-hello-there)/.exec(s.stdout)[1];
  assert.match(fs.readFileSync(path.join(b, "mail", "to-a", `${id}.md`), "utf8"), /from_session: from-env\nto: a\nto_session: orch\n/);

  const f = hud(b, ["mail", "send", "--from-session", "flagged", "a", "Second"], { ...env, HUD_SESSION: "from-env" }, "Body.\n");
  assert.equal(f.status, 0, f.stderr);
  const id2 = /(\d{8}-\d{6}-second)/.exec(f.stdout)[1];
  assert.match(fs.readFileSync(path.join(b, "mail", "to-a", `${id2}.md`), "utf8"), /from_session: flagged\n/);
});

test("hud mail --install-hooks writes the settings file under CLAUDE_CONFIG_DIR, once", (t) => {
  const { b, env } = cliPair(t);
  const r = hud(b, ["mail", "--install-hooks"], env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /UserPromptSubmit: added/);
  const settings = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, "settings.json"), "utf8"));
  assert.match(settings.hooks.Stop[0].hooks[0].command, /mail --hook --event stop/);
  assert.match(settings.hooks.Stop[0].hooks[0].command, new RegExp(`HUD_ROOT='${b}'`));
  const again = hud(b, ["mail", "--install-hooks"], env);
  assert.match(again.stdout, /Stop: already installed/);
  assert.match(again.stdout, /unchanged/);
});

// ------------------------------------------------------------- fast path

/** Two machines on one file:// bucket, each reading the other; one shared cache, as in mail.test.mjs. */
function cliMachines(t) {
  const bucket = tmp(t, "bucket");
  const cache = tmp(t, "cache");
  const roots = {};
  for (const [me, other] of [["a", "b"], ["b", "a"]]) {
    roots[me] = tmp(t, me);
    fs.writeFileSync(path.join(roots[me], "hud.toml"), `[read.${other}]\nremote = "${other}"\n`);
    fs.writeFileSync(path.join(roots[me], "hud.local.toml"), `[remote]\nurl = "file://${bucket}"\nhost = "${me}"\n`);
  }
  return { bucket, cache, roots, env: { HUD_REMOTE_CACHE: cache } };
}

test("hud mail send uploads at once, and one poll on the receiver delivers it to the session, with no push or pull", (t) => {
  const { bucket, roots, env } = cliMachines(t);
  const s = hud(roots.a, ["mail", "send", "b/orch", "Fast"], env, "Now, not in a minute.\n");
  assert.equal(s.status, 0, s.stderr);
  const id = /(\d{8}-\d{6}-fast)/.exec(s.stdout)[1];
  assert.deepEqual(fs.readdirSync(path.join(bucket, "hosts", "a", "mail", "to-b")), [`${id}.md`], "the one object is up before any push");
  assert.equal(fs.existsSync(path.join(bucket, "hosts", "a", "projects")), false, "and nothing else of a's tree");

  assert.equal(hud(roots.b, ["mail", "--hook"], env).stdout, "", "nothing before the poll");
  const p = hud(roots.b, ["mail", "poll", "--once"], env);
  assert.equal(p.status, 0, p.stderr + p.stdout);
  assert.match(p.stdout, /1 fetched/);
  const prompt = hud(roots.b, ["mail", "--hook", "--event", "prompt", "--session", "orch"], env);
  assert.match(prompt.stdout, /Now, not in a minute\./);
});

test("a second poller on the same host is refused at once, naming the first", (t) => {
  const { cache, roots, env } = cliMachines(t);
  // A live pid holds the lock: this test's own.
  fs.writeFileSync(path.join(cache, "mail-poll-b.lock"), JSON.stringify({ pid: process.pid, token: "t", at: "2026-01-01T00:00:00Z" }));
  const p = hud(roots.b, ["mail", "poll", "--once"], env);
  assert.equal(p.status, 1);
  assert.match(p.stderr, new RegExp(`held by pid ${process.pid}`));
});

test("hud status --json carries the mail poller's row; an auth failure is spelled auth-failed", (t) => {
  const { cache, roots, env } = cliMachines(t);
  const st = (r) => JSON.parse(hud(r, ["status", "--json"], env).stdout);
  assert.equal(st(roots.b).mail.status, "failed", "never run is not ok");
  fs.writeFileSync(
    path.join(cache, "mail-status.json"),
    JSON.stringify({ status: "auth-failed", at: new Date().toISOString(), fetched: 0, removed: 0, sent: 0, error: "gcs GET gs://bkt: HTTP 401: Invalid Credentials", peers: {} }),
  );
  const row = st(roots.b).mail;
  assert.equal(row.status, "auth-failed");
  assert.match(row.reason, /401/);
  assert.match(hud(roots.b, ["status"], env).stdout, /mail +AUTH FAILED: .*401/);
});
