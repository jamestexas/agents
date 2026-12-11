// review-queue: the board of pull requests that want the operator today,
// built from fixtures (no gh, no hud), and written only when it's valid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, checkBoard, gather, readRuns, writeBoardFile } from "../scripts/review-queue.mjs";

const SCRIPT = path.join(import.meta.dirname, "..", "scripts", "review-queue.mjs");
const NOW = new Date("2026-03-04T15:00:00Z");
const TODAY = "2026-03-04";
const H = (c) => c.repeat(40);
const live = (entries) => new Map(entries);
const pr = (head, reviews = [], state = "OPEN") => ({ state, headRefOid: head, reviews: { nodes: reviews } });
const run = (s, page = "projects/reviews/prs/PR-1/review") => ({ s, page });
const stageOf = (board, id) => board.rows.find((r) => r.id === id)?.status ?? null;

test("each stage, from loop rows, runs, asks and live state", () => {
  const board = build({
    now: NOW,
    viewer: "me",
    asks: [{ pr: "o/r#5", who: "a", where: "chat", why: "please" }],
    loopRows: [
      { id: "o/r#2", loop: "reviews", status: "running" },
      { id: "o/r#3", loop: "reviews", status: "queued" },
      { id: "o/r#4", loop: "reviews", status: "held", reason: "x approved at this head; still waiting on you" },
    ],
    requests: [{ ref: "o/r#6" }],
    runs: new Map([
      ["o/r#1", run({ repo: "o/r", pr: 1, phase: "rendered", verdict: "APPROVE", head: H("1") })],
      ["o/r#7", run({ repo: "o/r", pr: 7, phase: "posted", verdict: "APPROVE", head: H("7"), posted: { at: `${TODAY}T10:00:00Z`, url: "u7" } })],
    ]),
    live: live([
      ["o/r#1", pr(H("1"))],
      ["o/r#2", pr(H("2"))],
      ["o/r#3", pr(H("3"))],
      ["o/r#4", pr(H("4"))],
      ["o/r#5", pr(H("5"))],
      ["o/r#6", pr(H("6"))],
      ["o/r#7", pr(H("7"))],
    ]),
  });
  assert.equal(stageOf(board, "o/r/1"), "needs your OK");
  assert.equal(stageOf(board, "o/r/2"), "running");
  assert.equal(stageOf(board, "o/r/3"), "queued");
  assert.equal(stageOf(board, "o/r/4"), "held on you");
  assert.equal(stageOf(board, "o/r/5"), "queued", "an ask with no posted review is queued");
  assert.equal(stageOf(board, "o/r/6"), "queued", "a request not yet planned is queued");
  assert.equal(stageOf(board, "o/r/7"), "posted today");
  assert.deepEqual(checkBoard(board), []);
  assert.deepEqual(board.rows.map((r) => r.status), [...board.rows.map((r) => r.status)].sort((a, b) => ["needs your OK", "approve when green", "running", "queued", "held on you", "posted today"].indexOf(a) - ["needs your OK", "approve when green", "running", "queued", "held on you", "posted today"].indexOf(b)));
});

test("a review the operator posted by hand at the head counts as posted, not as waiting", () => {
  const runs = new Map([["o/r#1", run({ repo: "o/r", pr: 1, phase: "rendered", verdict: "APPROVE", head: H("1") })]]);
  const handToday = build({ now: NOW, viewer: "me", runs, live: live([["o/r#1", pr(H("1"), [{ author: { login: "me" }, state: "APPROVED", submittedAt: `${TODAY}T12:00:00Z`, url: "hand", commit: { oid: H("1") } }])]]) });
  assert.equal(stageOf(handToday, "o/r/1"), "posted today");
  assert.match(handToday.rows[0].cells.verdict.value, /you posted approved/);
  assert.equal(handToday.rows[0].cells.verdict.url, "hand");
  const handEarlier = build({ now: NOW, viewer: "me", runs, live: live([["o/r#1", pr(H("1"), [{ author: { login: "me" }, state: "APPROVED", submittedAt: "2026-03-01T12:00:00Z", commit: { oid: H("1") } }])]]) });
  assert.equal(stageOf(handEarlier, "o/r/1"), null, "posted on an earlier day: nothing to do today");
  const olderHead = build({ now: NOW, viewer: "me", runs, live: live([["o/r#1", pr(H("1"), [{ author: { login: "me" }, state: "APPROVED", submittedAt: `${TODAY}T12:00:00Z`, commit: { oid: H("0") } }])]]) });
  assert.equal(stageOf(olderHead, "o/r/1"), "needs your OK", "a review at an older head is not a post at this one");
});

test("an APPROVE verdict with the operator's COMMENT hold at the head is 'approve when green'", () => {
  const board = build({
    now: NOW,
    viewer: "me",
    runs: new Map([["o/r#1", run({ repo: "o/r", pr: 1, phase: "rendered", verdict: "APPROVE", head: H("1") })]]),
    live: live([["o/r#1", pr(H("1"), [{ author: { login: "me" }, state: "COMMENTED", submittedAt: "2026-03-01T00:00:00Z", commit: { oid: H("1") } }])]]),
  });
  assert.equal(stageOf(board, "o/r/1"), "approve when green");
  assert.match(board.rows[0].cells.verdict.value, /you posted commented/);
});

test("a closed or merged pull request leaves the board", () => {
  const board = build({ now: NOW, viewer: "me", loopRows: [{ id: "o/r#1", loop: "reviews", status: "queued" }], live: live([["o/r#1", pr(H("1"), [], "MERGED")]]) });
  assert.equal(board.rows.length, 0);
  assert.deepEqual(checkBoard(board), []);
});

test("an invalid board is not written and the last good one stays", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rq-"));
  const good = build({ now: NOW, viewer: "me", loopRows: [{ id: "o/r#1", loop: "reviews", status: "queued" }], live: live([["o/r#1", pr(H("1"))]]) });
  const out = writeBoardFile(root, "reviews", good);
  const before = fs.readFileSync(out, "utf8");
  const bad = structuredClone(good);
  bad.rows[0].cells.nowhere = { value: "x" };
  bad.rows.push({ ...bad.rows[0] });
  assert.throws(() => writeBoardFile(root, "reviews", bad), /not writing an invalid board[\s\S]*names no column[\s\S]*repeats/);
  assert.equal(fs.readFileSync(out, "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ["review-queue.json"], "no temp file left behind");
});

test("readRuns keeps the newest run per pull request across projects", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rq-runs-"));
  const put = (p, d, s) => {
    fs.mkdirSync(path.join(root, "projects", p, "prs", d, "raw"), { recursive: true });
    fs.writeFileSync(path.join(root, "projects", p, "prs", d, "raw", "state.json"), JSON.stringify(s));
  };
  put("a", "PR-1", { repo: "o/r", pr: 1, started: "2026-03-01T00:00:00Z", verdict: "COMMENT" });
  put("b", "PR-1", { repo: "o/r", pr: 1, started: "2026-03-02T00:00:00Z", verdict: "APPROVE" });
  const runs = readRuns(root);
  assert.equal(runs.get("o/r#1").s.verdict, "APPROVE");
  assert.equal(runs.get("o/r#1").page, "projects/b/prs/PR-1/review");
});

test("gather reads the tree and calls gh and hud through the injected runner", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rq-gather-"));
  fs.mkdirSync(path.join(root, "projects", "reviews"), { recursive: true });
  fs.writeFileSync(path.join(root, "projects", "reviews", "asks.jsonl"), JSON.stringify({ pr: "o/r#9", who: "a", where: "chat" }) + "\n");
  const calls = [];
  const runCmd = (cmd, args) => {
    calls.push([cmd, args[0]]);
    if (cmd === "hud") return "[]";
    if (args[0] === "user") return "me\n";
    if (args[0] === "api" && args[1] === "user") return "me\n";
    return JSON.stringify({ data: { p0: { pullRequest: pr(H("9")) } } });
  };
  const g = gather({ root, project: "reviews", loop: "reviews", runCmd });
  assert.equal(g.viewer, "me");
  assert.equal(g.live.get("o/r#9").headRefOid, H("9"));
  assert.ok(calls.some(([c]) => c === "hud"));
});

test("the CLI needs a subcommand, so a bare run never writes into a real tree", () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: review-queue\.mjs write\|print/);
});
