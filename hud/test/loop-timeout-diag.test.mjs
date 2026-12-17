// When the loop kills an act at act.timeout it records what the act was doing:
// its child processes at kill time, how long its log had been quiet, and how
// long its session transcript had been. So "killed at timeout while idle in
// X" is on the act record, the acts.jsonl line and `hud loop status`, not a
// guess. The process lister is stubbed in assertions; the real `ps` is only
// checked to have run. Temp trees and a temp CLAUDE_CONFIG_DIR only.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { descendants, diagLine, listProcesses, parsePs, readActs, statusText, tick, timeoutDiag, transcriptFile } from "../loop.mjs";

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-tdiag-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

const SID = "0b9f2c1e-1111-4222-8333-444455556666";
const NOW = Date.parse("2026-06-01T12:00:00Z");
const ago = (s) => new Date(NOW - s * 1000);

// ------------------------------------------------------------- pure parts

test("parsePs reads `ps -o pid=,ppid=,command=` lines, commands with spaces intact", () => {
  const rows = parsePs("  101     1 /bin/bash -c claude -p hello\n 202   101 node /opt/hud/mail.mjs watch --session loop-review-1\n\nnot a row\n");
  assert.deepEqual(rows, [
    { pid: 101, ppid: 1, command: "/bin/bash -c claude -p hello" },
    { pid: 202, ppid: 101, command: "node /opt/hud/mail.mjs watch --session loop-review-1" },
  ]);
});

test("descendants walks every generation under the act's pid, not the act itself or its siblings", () => {
  const rows = [
    { pid: 10, ppid: 1, command: "act" },
    { pid: 11, ppid: 10, command: "claude -p" },
    { pid: 12, ppid: 11, command: "hud mail watch --session loop-review-1" },
    { pid: 13, ppid: 11, command: "git fetch" },
    { pid: 20, ppid: 1, command: "unrelated" },
    { pid: 21, ppid: 20, command: "unrelated child" },
  ];
  assert.deepEqual(descendants(rows, 10).map((r) => r.pid), [11, 12, 13]);
  assert.deepEqual(descendants(rows, 99), []);
});

test("transcriptFile finds <claude dir>/projects/*/<session>.jsonl, and nothing for an unknown or unsafe session", (t) => {
  const claude = tmp(t, "claude");
  const file = path.join(claude, "projects", "-Users-me-work-repo", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}\n");
  assert.equal(transcriptFile(SID, { CLAUDE_CONFIG_DIR: claude }), file);
  assert.equal(transcriptFile("0b9f2c1e-0000-4000-8000-000000000000", { CLAUDE_CONFIG_DIR: claude }), null);
  assert.equal(transcriptFile("../etc/passwd", { CLAUDE_CONFIG_DIR: claude }), null);
  assert.equal(transcriptFile(SID, { CLAUDE_CONFIG_DIR: path.join(claude, "missing") }), null);
});

test("timeoutDiag: the act's children from the lister, and how long its log and transcript had been quiet", (t) => {
  const dir = tmp(t, "act");
  const claude = tmp(t, "claude");
  const log = path.join(dir, "act.log");
  fs.writeFileSync(log, "");
  fs.utimesSync(log, ago(4380), ago(4380));
  const transcript = path.join(claude, "projects", "-tmp-x", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "{}\n");
  fs.utimesSync(transcript, ago(4300), ago(4300));
  const lister = () => [
    { pid: 500, ppid: 1, command: "node act" },
    { pid: 501, ppid: 500, command: "node /opt/hud/mail.mjs watch --session loop-review-1" },
  ];
  const d = timeoutDiag({ pid: 500, log, session: SID, env: { CLAUDE_CONFIG_DIR: claude }, now: NOW, listProcesses: lister });
  assert.deepEqual(d, { children: [{ pid: 501, ppid: 500, command: "node /opt/hud/mail.mjs watch --session loop-review-1" }], log_idle_s: 4380, transcript_idle_s: 4300 });
});

test("timeoutDiag never throws: a lister that fails, a missing log, no transcript each leave null and say why", () => {
  const d = timeoutDiag({
    pid: 500,
    log: "/nonexistent/act.log",
    session: SID,
    env: { CLAUDE_CONFIG_DIR: "/nonexistent/claude" },
    now: NOW,
    listProcesses: () => {
      throw new Error("ps: not found");
    },
  });
  assert.equal(d.children, null);
  assert.equal(d.log_idle_s, null);
  assert.equal(d.transcript_idle_s, null);
  assert.match(d.errors.join("\n"), /children: ps: not found/);
});

test("timeoutDiag caps what it keeps: at most 20 children, each command at most 300 characters", () => {
  const rows = [{ pid: 1, ppid: 0, command: "act" }, ...Array.from({ length: 30 }, (_, i) => ({ pid: 100 + i, ppid: 1, command: "x".repeat(1000) }))];
  const d = timeoutDiag({ pid: 1, log: null, session: null, env: {}, now: NOW, listProcesses: () => rows });
  assert.equal(d.children.length, 20);
  assert.ok(d.children.every((c) => c.command.length <= 300));
});

test("the real process lister runs here (ps on macOS and Linux) and sees this process", () => {
  const rows = listProcesses();
  assert.ok(Array.isArray(rows) && rows.length > 0, "ps printed rows");
  assert.ok(rows.some((r) => r.pid === process.pid), "this process among them");
});

test("diagLine says when, which item, how quiet, and what the act was running", () => {
  const line = diagLine({ id: "o/r#1", settled: "2026-06-01T12:00:00.000Z", timeout_diag: { children: [{ pid: 501, ppid: 500, command: "node mail.mjs watch --session loop-review-1" }], log_idle_s: 4380, transcript_idle_s: 59 } });
  assert.equal(line, "- 2026-06-01T12:00:00.000Z o/r#1  killed at timeout; log idle 73m, transcript idle 59s; running: 501 node mail.mjs watch --session loop-review-1");
  const bare = diagLine({ id: "o/r#2", settled: "2026-06-01T12:00:00.000Z", timeout_diag: { children: [], log_idle_s: null, transcript_idle_s: null } });
  assert.equal(bare, "- 2026-06-01T12:00:00.000Z o/r#2  killed at timeout; log idle unknown, transcript idle unknown; running: no child processes");
});

// --------------------------------------------------------------- in a loop

function loopTree(t, act) {
  const root = tmp(t, "root");
  // A temp Claude config dir, so the transcript lookup never reads a real one.
  act = { ...act, env: { CLAUDE_CONFIG_DIR: tmp(t, "claude") } };
  fs.mkdirSync(path.join(root, "loops"));
  fs.writeFileSync(path.join(root, "loops/example.json"), JSON.stringify({ schema: "hud.loop/1", title: "example", every: "20m", caps: { per_day: 20, concurrent: 5, attempts: 2 }, discover: ["true"], act, done: { file: "out/{number}.json", equals: { gen: "{generation}" } } }));
  return root;
}

async function tickAndSettle(root, found, opts = {}) {
  let left;
  let done;
  const settled = new Promise((r) => (done = r));
  const p = await tick(root, "example", { discover: async () => found, onSettled: () => --left === 0 && done(), ...opts });
  left = p.dispatch.length;
  if (left) await settled;
  return p;
}

const readState = (root) => JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));

test("an act killed at act.timeout carries timeout_diag on its record, its acts.jsonl line and in status", async (t) => {
  // An act that prints once, then sits: the shape of one waiting on something.
  const root = loopTree(t, { cmd: ["node", "-e", "console.log('started');setTimeout(()=>{},60000)"], timeout: "1s" });
  let actPid = null;
  const lister = () => {
    actPid = readState(root).items["o/r#1"].pid;
    return [
      { pid: actPid, ppid: process.pid, command: "node -e ..." },
      { pid: 999_001, ppid: actPid, command: "node /opt/hud/mail.mjs watch --session loop-review-1" },
    ];
  };
  await tickAndSettle(root, [{ id: "o/r#1", generation: "g1", number: 1 }], { listProcesses: lister });
  assert.ok(actPid, "the lister was asked at kill time");
  const rec = readState(root).items["o/r#1"];
  assert.equal(rec.signal, "SIGTERM");
  assert.match(rec.reason, /timed out/);
  assert.deepEqual(rec.timeout_diag.children, [{ pid: 999_001, ppid: actPid, command: "node /opt/hud/mail.mjs watch --session loop-review-1" }]);
  assert.equal(typeof rec.timeout_diag.log_idle_s, "number", "the log was written, so its quiet time is known");
  assert.equal(rec.timeout_diag.transcript_idle_s, null, "no transcript for this session");
  const [act] = readActs(root, "example");
  assert.deepEqual(act.timeout_diag, rec.timeout_diag);
  assert.match(statusText(root, "example"), /## killed at timeout[\s\S]*o\/r#1 {2}killed at timeout; log idle \d+s, transcript idle unknown; running: 999001 node \/opt\/hud\/mail\.mjs watch --session loop-review-1/);
});

test("a lister that throws at kill time still settles the act, with the failure noted", async (t) => {
  const root = loopTree(t, { cmd: ["node", "-e", "setTimeout(()=>{},60000)"], timeout: "1s" });
  const lister = () => {
    throw new Error("boom");
  };
  await tickAndSettle(root, [{ id: "o/r#1", generation: "g1", number: 1 }], { listProcesses: lister });
  const rec = readState(root).items["o/r#1"];
  assert.equal(rec.status, "failed");
  assert.equal(rec.timeout_diag.children, null);
  assert.match(rec.timeout_diag.errors.join("\n"), /boom/);
  assert.equal(readActs(root, "example").length, 1);
});

test("an act that ends on its own gets no timeout_diag, and status shows no timeout section", async (t) => {
  const root = loopTree(t, { cmd: ["node", "-e", "0"], timeout: "1m" });
  await tickAndSettle(root, [{ id: "o/r#1", generation: "g1", number: 1 }], { listProcesses: () => assert.fail("not asked") });
  assert.equal(readState(root).items["o/r#1"].timeout_diag, undefined);
  assert.equal(readActs(root, "example")[0].timeout_diag, undefined);
  assert.doesNotMatch(statusText(root, "example"), /killed at timeout/);
});
