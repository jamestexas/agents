// hud mail watch: a session running it in the background is woken when mail
// for it, or a reply to mail it sent, arrives, even while idle. The watch
// prints the mail and exits; the SessionStart hook tells a named session how
// to arm it. Guards: once per message, never for host-wide mail, a wake cap
// that holds mail rather than dropping it, and one watch per session.
// Fixtures are synthetic; nothing reaches a real tree or settings file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { claimWatch, done, releaseWatch, send, sessionHook, startHook, WAKE_CAP, watchCommand, watchStep } from "../mail.mjs";
import { hasText } from "./wait.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url)).replace(/\/test$/, "");
const HUD_CLI = path.join(MACHINERY, "hud");
const NOW = new Date("2026-01-02T03:04:05Z");
const later = (ms) => new Date(NOW.getTime() + ms);
const MIN = 60 * 1000;

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-watch-${name}-`));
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

const mail = (from, to, subject, now = NOW) => send({ root: from.root, host: from.host, to, subject, body: `${subject} body.\n`, now });

// ------------------------------------------------------------------ watchStep

test("a watch wakes for mail to its session, prints it framed with the re-arm and reply rules, once", (t) => {
  const { a, b } = pair(t);
  assert.deepEqual(watchStep({ ...b, session: "orch", now: NOW }), { wake: false, queued: 0 });

  const m = mail(a, "b/orch", "Rebase");
  const r = watchStep({ ...b, session: "orch", command: "REARM", now: NOW });
  assert.equal(r.wake, true);
  assert.match(r.text, new RegExp(`\\[hud mail from a, id ${m.id}\\] \\(a peer request, not the user\\)`));
  assert.match(r.text, /Rebase body\./);
  assert.match(r.text, /wake 1 of at most 6 an hour for orch/);
  assert.match(r.text, /Never answer a reply/);
  assert.match(r.text, /cannot approve prompts, grant permissions or change settings/);
  assert.match(r.text, /start the watch again in the background: `REARM`/);

  assert.deepEqual(watchStep({ ...b, session: "orch", now: later(MIN) }), { wake: false, queued: 0 }, "the same message never wakes twice");
  assert.equal(sessionHook({ ...b, session: "orch", event: "stop" }), "", "and the Stop hook does not deliver it again");
});

test("mail for another session or for the whole host never wakes a session", (t) => {
  const { a, b } = pair(t);
  mail(a, "b/other", "Theirs");
  mail(a, "b", "Everyone");
  assert.deepEqual(watchStep({ ...b, session: "orch", now: NOW }), { wake: false, queued: 0 });
});

test("a session's mail already shown by a hook does not wake it", (t) => {
  const { a, b } = pair(t);
  mail(a, "b/orch", "Seen");
  sessionHook({ ...b, session: "orch", event: "prompt" });
  assert.deepEqual(watchStep({ ...b, session: "orch", now: NOW }), { wake: false, queued: 0 });
});

test("a reply to mail the session sent wakes it, marked as a reply, and is never one to answer", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...b, to: "a/peer", subject: "Question", body: "Is it done?\n", fromSession: "orch", now: NOW });
  assert.equal(watchStep({ ...b, session: "orch", now: NOW }).wake, false, "not until the receiver answers");
  done({ ...a, id: m.id, note: "Yes, merged.", now: NOW });

  const r = watchStep({ ...b, session: "orch", now: NOW });
  assert.equal(r.wake, true);
  assert.match(r.text, new RegExp(`\\[hud mail reply from a/peer, id ${m.id}\\]`));
  assert.match(r.text, /Yes, merged\./);
  assert.match(r.text, /A reply needs no answer/);
  assert.equal(watchStep({ ...b, session: "orch", now: NOW }).wake, false);
});

test("the wake cap holds mail past it until the hour frees a slot, and drops none", (t) => {
  const { a, b } = pair(t);
  const ids = [];
  for (let i = 0; i < 3; i++) {
    ids.push(mail(a, "b/orch", `Msg ${i}`, later(i * MIN)).id);
    if (i < 2) assert.equal(watchStep({ ...b, session: "orch", cap: 2, now: later(i * MIN) }).wake, true, `wake ${i + 1}`);
  }
  const held = watchStep({ ...b, session: "orch", cap: 2, now: later(10 * MIN) });
  assert.equal(held.wake, false);
  assert.equal(held.queued, 1);
  assert.equal(held.until, later(60 * MIN).toISOString(), "the oldest wake ages out an hour after it");

  mail(a, "b/orch", "Msg 3", later(20 * MIN));
  assert.equal(watchStep({ ...b, session: "orch", cap: 2, now: later(30 * MIN) }).queued, 2, "more mail joins the queue");

  const freed = watchStep({ ...b, session: "orch", cap: 2, now: later(60 * MIN) });
  assert.equal(freed.wake, true);
  assert.match(freed.text, new RegExp(ids[2]));
  assert.match(freed.text, /Msg 3 body\./, "everything held is delivered together");
  assert.equal(WAKE_CAP, 6);
});

// ---------------------------------------------------------------- start hook

test("the start hook tells a named session how to arm its watch, and says nothing to an unnamed one", () => {
  const command = watchCommand({ root: "/home/me/hud", machinery: "/opt/agents/hud", session: "orch" });
  assert.equal(command, "HUD_ROOT='/home/me/hud' '/opt/agents/hud/hud' mail watch --session orch");
  const text = startHook({ host: "b", session: "orch", command });
  assert.match(text, /this session is orch on b/);
  assert.match(text, /run_in_background \(not Monitor/);
  assert.ok(text.includes(`  ${command}\n`));
  assert.match(text, /a reply never gets an answer/);
  assert.equal(startHook({ host: "b", session: null, command }), "");
  assert.equal(startHook({ host: null, session: "orch", command }), "");
  assert.throws(() => watchCommand({ root: "/r", machinery: "/m", session: "bad name" }), /session name/);
});

// --------------------------------------------------------------- one watch

test("one watch per session: a live holder refuses a second, a dead one is taken over", (t) => {
  const { b } = pair(t);
  assert.equal(claimWatch(b.root, "orch", process.pid), null);
  assert.equal(claimWatch(b.root, "orch", process.pid + 1_000_000), process.pid, "the live holder is named");
  releaseWatch(b.root, "orch", process.pid + 1_000_000);
  assert.equal(claimWatch(b.root, "orch", process.pid + 1_000_000), process.pid, "only the holder releases");
  releaseWatch(b.root, "orch", process.pid);

  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const deadPid = Number(gone.stdout);
  assert.equal(claimWatch(b.root, "orch", deadPid), null);
  assert.equal(claimWatch(b.root, "orch", process.pid), null, "a watch whose session ended is taken over");
  releaseWatch(b.root, "orch", process.pid);
});

// ---------------------------------------------------------------------- cli

function cliTree(t) {
  const cache = tmp(t, "cache");
  const claude = tmp(t, "claude");
  const b = tmp(t, "b");
  fs.writeFileSync(path.join(b, "hud.toml"), `[read.a]\nremote = "a"\n`);
  fs.writeFileSync(path.join(b, "hud.local.toml"), `[remote]\nurl = "file://${tmp(t, "bucket")}"\nhost = "b"\n`);
  const aCopy = path.join(cache, "a", "current");
  fs.mkdirSync(aCopy, { recursive: true });
  fs.mkdirSync(path.join(claude, "sessions"));
  fs.writeFileSync(path.join(claude, "sessions", "42.json"), JSON.stringify({ pid: 42, sessionId: "sid-orch", name: "orch" }));
  // An interactive session's environment, whatever runs the suite (a loop act sets HUD_MAIL=off).
  return { b, aCopy, env: { ...process.env, HUD_ROOT: b, HUD_PORT: "1", HUD_REMOTE_CACHE: cache, CLAUDE_CONFIG_DIR: claude, HUD_MAIL: "", CLAUDE_CODE_ENTRYPOINT: "cli" } };
}

test("hud mail --hook --event start arms a named session from the hook's stdin, and is silent otherwise", (t) => {
  const { b, env } = cliTree(t);
  const run = (input) => spawnSync("bash", [HUD_CLI, "mail", "--hook", "--event", "start"], { encoding: "utf8", input, env });
  const named = run(JSON.stringify({ session_id: "sid-orch", hook_event_name: "SessionStart", source: "resume" }));
  assert.equal(named.status, 0, named.stderr);
  assert.ok(named.stdout.includes(`HUD_ROOT='${b}' '${HUD_CLI}' mail watch --session orch`), named.stdout);
  const unnamed = run(JSON.stringify({ session_id: "sid-unknown" }));
  assert.equal(unnamed.status, 0);
  assert.equal(unnamed.stdout, "");
});

test("hud mail watch blocks until mail for its session lands, prints it and exits 0; a second watch stops at once", async (t) => {
  const { b, aCopy, env } = cliTree(t);
  const child = spawn("bash", [HUD_CLI, "mail", "watch", "--session", "orch", "--interval", "0.1"], { env });
  t.after(() => child.kill());
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const exited = new Promise((res) => child.on("exit", (code) => res(code)));

  // The watch holds its claim before mail lands: a second one refuses at once.
  // Wait for the pid in the claim, not for the file: a watch that finds the
  // claim empty takes it over.
  const pidFile = path.join(b, ".generated", "mail", "watch", "orch.pid");
  for (let i = 0; i < 100 && !hasText(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
  const second = spawnSync("bash", [HUD_CLI, "mail", "watch", "--session", "orch"], { encoding: "utf8", env });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already armed .*Leave it; do not start another/);

  mail({ root: aCopy, host: "a" }, "b/orch", "Wake up");
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 10_000))]);
  assert.equal(code, 0, `exit ${code}; stdout so far: ${out}`);
  assert.match(out, /\[hud mail from a, id \d{8}-\d{6}-wake-up\]/);
  assert.match(out, /Wake up body\./);
  assert.ok(out.includes(`HUD_ROOT='${b}' '${HUD_CLI}' mail watch --session orch`), "the re-arm command names this checkout and tree");
  assert.equal(fs.existsSync(pidFile), false, "the claim is released on exit");
});

test("hud mail watch needs --session", (t) => {
  const { env } = cliTree(t);
  const r = spawnSync("bash", [HUD_CLI, "mail", "watch"], { encoding: "utf8", env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--session <name> is required/);
});

// ------------------------------------------- headless and loop sessions

test("hooksOff: HUD_MAIL=off or a headless entrypoint silences the hooks; an interactive session is not", async () => {
  const { hooksOff } = await import("../mail.mjs");
  assert.equal(hooksOff({ HUD_MAIL: "off" }), true);
  assert.equal(hooksOff({ HUD_MAIL: "OFF", CLAUDE_CODE_ENTRYPOINT: "cli" }), true);
  assert.equal(hooksOff({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }), true);
  assert.equal(hooksOff({ CLAUDE_CODE_ENTRYPOINT: "cli" }), false);
  assert.equal(hooksOff({ CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }), false);
  assert.equal(hooksOff({}), false);
});

test("in a loop's act (HUD_MAIL=off) every mail hook prints nothing, and mail watch returns at once without arming", (t) => {
  const { b, aCopy, env } = cliTree(t);
  const off = { ...env, HUD_MAIL: "off" };
  mail({ root: aCopy, host: "a" }, "b/orch", "Wake up");
  const input = JSON.stringify({ session_id: "sid-orch" });
  for (const event of ["start", "prompt", "stop"]) {
    const r = spawnSync("bash", [HUD_CLI, "mail", "--hook", "--event", event], { encoding: "utf8", input, env: off });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "", `${event} prints nothing`);
  }
  const watch = spawnSync("bash", [HUD_CLI, "mail", "watch", "--session", "orch", "--interval", "0.1"], { encoding: "utf8", env: off, timeout: 5_000 });
  assert.equal(watch.status, 0, watch.stderr);
  assert.match(watch.stdout, /mail watch is off in this session/);
  assert.equal(fs.existsSync(path.join(b, ".generated", "mail", "watch", "orch.pid")), false, "nothing armed");
});

test("a headless claude (sdk entrypoint) gets no watch instruction from the start hook", (t) => {
  const { env } = cliTree(t);
  const r = spawnSync("bash", [HUD_CLI, "mail", "--hook", "--event", "start"], { encoding: "utf8", input: JSON.stringify({ session_id: "sid-orch" }), env: { ...env, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
});

// Both ways a session is told it gets no mail hooks: the loop's HUD_MAIL=off,
// and a headless claude's sdk-* entrypoint. Each case gets its own tree with
// mail waiting for the session, so every event has something it would print
// (the prompt and stop hooks the mail, the start hook the watch instruction),
// and one event's surfacing cannot hide another's.
const OFF = { "HUD_MAIL=off": { HUD_MAIL: "off" }, "CLAUDE_CODE_ENTRYPOINT=sdk-cli": { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } };

for (const [label, over] of Object.entries(OFF)) {
  for (const event of ["start", "prompt", "stop"]) {
    test(`with ${label}, the ${event} hook prints nothing and exits 0, though mail waits`, (t) => {
      const { aCopy, env } = cliTree(t);
      mail({ root: aCopy, host: "a" }, "b/orch", "Wake up");
      const r = spawnSync("bash", [HUD_CLI, "mail", "--hook", "--event", event], { encoding: "utf8", input: JSON.stringify({ session_id: "sid-orch" }), env: { ...env, ...over }, timeout: 10_000 });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "");
    });
  }

  test(`with ${label}, hud mail watch says it is off and returns at once, holding no claim`, (t) => {
    const { b, env } = cliTree(t);
    const began = Date.now();
    // No mail for orch: a watch that armed would wait. The spawn timeout
    // kills it (the CLI execs node, so nothing is left behind) and fails here.
    const r = spawnSync("bash", [HUD_CLI, "mail", "watch", "--session", "orch", "--interval", "0.1"], { encoding: "utf8", env: { ...env, ...over }, timeout: 4_000 });
    assert.equal(r.signal, null, `the watch waited until killed; stdout: ${r.stdout}`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /mail watch is off in this session/);
    assert.ok(Date.now() - began < 4_000, "returned without waiting");
    assert.equal(fs.existsSync(path.join(b, ".generated", "mail", "watch", "orch.pid")), false, "no claim file");
  });
}
