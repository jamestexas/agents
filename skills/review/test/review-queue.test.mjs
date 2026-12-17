// review-queue: the board of pull requests that want the operator today,
// built from fixtures (no gh, no hud), and written only when it's valid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build as buildBoard, checkBoard, gather, readJsonl, readRuns, writeBoardFile } from "../scripts/review-queue.mjs";
// Tests may cross into hud/ (scripts may not): every board built here must
// pass the HUD's own validator, not only this script's builtin check.
import { validateBoard } from "../../../hud/boards.mjs";

const built = [];
const build = (inputs) => {
  const board = buildBoard(inputs);
  built.push(board);
  return board;
};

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
      ["o/r#7", run({ repo: "o/r", pr: 7, phase: "posted", verdict: "APPROVE", head: H("7"), posted: { at: `${TODAY}T10:00:00Z`, url: "https://github.com/o/r/pull/7#pullrequestreview-7" } })],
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
  const handToday = build({ now: NOW, viewer: "me", runs, live: live([["o/r#1", pr(H("1"), [{ author: { login: "me" }, state: "APPROVED", submittedAt: `${TODAY}T12:00:00Z`, url: "https://github.com/o/r/pull/1#pullrequestreview-1", commit: { oid: H("1") } }])]]) });
  assert.equal(stageOf(handToday, "o/r/1"), "posted today");
  assert.match(handToday.rows[0].cells.verdict.value, /you posted approved/);
  assert.equal(handToday.rows[0].cells.verdict.url, "https://github.com/o/r/pull/1#pullrequestreview-1");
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

test("a closed or merged pull request leaves the board, and the empty board is valid in the HUD too", () => {
  const board = build({ now: NOW, viewer: "me", loopRows: [{ id: "o/r#1", loop: "reviews", status: "queued" }], live: live([["o/r#1", pr(H("1"), [], "MERGED")]]) });
  assert.equal(board.rows.length, 0);
  assert.deepEqual(checkBoard(board), []);
  assert.deepEqual(validateBoard(board).errors, [], "nothing waiting is a true state, not an invalid board");
});

test("generated must be a strict ISO-8601 instant, as the HUD requires", () => {
  const good = build({ now: NOW });
  for (const bad of ["2026-01-02 (/../../../../evil)", "1/2/2026"]) {
    assert.match(checkBoard({ ...good, generated: bad }).join("\n"), /generated must be an ISO-8601 time/, bad);
    assert.equal(validateBoard({ ...good, generated: bad }).ok, false, bad);
  }
});

test("a run's verdict url that is not http(s) is left off rather than making the board invalid", () => {
  const board = build({
    now: NOW,
    viewer: "me",
    runs: new Map([["o/r#1", run({ repo: "o/r", pr: 1, phase: "posted", verdict: "APPROVE", head: H("1"), posted: { at: `${TODAY}T10:00:00Z`, url: "not a url" } })]]),
    live: live([["o/r#1", pr(H("1"))]]),
    hudUrl: "http://127.0.0.1:4870",
  });
  assert.equal(board.rows[0].cells.verdict.url, "http://127.0.0.1:4870/n/projects/reviews/prs/PR-1/review", "falls through to the review page");
  assert.match(checkBoard({ ...board, rows: [{ ...board.rows[0], url: "javascript:alert(1)" }] }).join("\n"), /url must be an http\(s\) URL/);
});

test("when gh and hud fail, the board says what it could not read and never reads unknown as open", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rq-degraded-"));
  fs.mkdirSync(path.join(root, "projects", "reviews"), { recursive: true });
  fs.writeFileSync(path.join(root, "projects", "reviews", "asks.jsonl"), JSON.stringify({ pr: "o/r#9", who: "a", where: "chat" }) + "\n{not json\n");
  const runCmd = (cmd) => {
    throw new Error(`${cmd}: not available`);
  };
  const g = gather({ root, project: "reviews", loop: "reviews", runCmd });
  assert.deepEqual(g.degraded.map((d) => d.source).sort(), ["asks", "gh-live", "gh-viewer", "hud-loop"]);
  const board = build({ ...g, now: NOW });
  const row = board.rows.find((r) => r.id === "o/r/9");
  assert.equal(row.status, "queued (PR state unknown)", "a pull request GitHub did not answer for is not shown as plainly open");
  assert.equal(row.cells.stage.value, "queued", "it still groups under its stage");
  assert.match(row.sub, /GitHub was not read/);
  const loopSource = board.sources.find((s) => s.kind === "hud-loop");
  assert.equal(loopSource.at, undefined, "no fresh read is claimed for the loop");
  assert.match(loopSource.ref, /not read/);
  assert.match(board.sources.find((s) => s.kind === "gh").ref, /not read/);
  const incomplete = board.notes.find((n) => n.title === "Incomplete");
  assert.ok(incomplete, "a visible note says the board is incomplete");
  assert.equal(incomplete.items.length, 4);
  assert.match(incomplete.items.join("\n"), /merged or closed pull requests may still be listed/);
  assert.match(incomplete.items.join("\n"), /a review you posted by hand may show as still waiting/);
  assert.deepEqual(checkBoard(board), []);
  // With everything read, there is no such note.
  assert.equal(build({ now: NOW, viewer: "me", live: live([["o/r#9", pr(H("9"))]]), asks: [{ pr: "o/r#9", who: "a", where: "chat" }] }).notes.some((n) => n.title === "Incomplete"), false);
});

test("readJsonl counts the lines it could not parse instead of dropping them silently", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-jsonl-"));
  const p = path.join(dir, "a.jsonl");
  fs.writeFileSync(p, '{"a":1}\n{oops\n\n{"b":2}\n');
  assert.deepEqual(readJsonl(p), { lines: [{ a: 1 }, { b: 2 }], bad: 1 });
  assert.deepEqual(readJsonl(path.join(dir, "missing.jsonl")), { lines: [], bad: 0 }, "a missing ledger is empty, not bad");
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
  assert.deepEqual(g.degraded, [], "everything read: nothing degraded");
  build({ ...g, now: NOW });
});

test("the CLI needs a subcommand, so a bare run never writes into a real tree", () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: review-queue\.mjs write\|print/);
});

// Last, so it sees every board the tests above built.
test("every board built in this file passes the HUD's validateBoard", () => {
  assert.ok(built.length >= 8, `only ${built.length} boards built`);
  for (const [i, board] of built.entries()) assert.deepEqual(validateBoard(board).errors, [], `board ${i}`);
});

// ---- the reviews loop's PR snapshot, read as data (opt-in: --pr-snapshot / REVIEW_PR_SNAPSHOT)

const SNAP_AT = new Date("2026-03-04T14:58:00Z");
const snapEntry = (n, head, reviews = [], over = {}) => {
  const node = { number: n, state: "OPEN", updatedAt: "2026-03-04T10:00:00Z", headRefOid: head, repository: { nameWithOwner: "o/r" }, reviews: { nodes: reviews } };
  return { updatedAt: node.updatedAt, state: "OPEN", head, member: true, node, ...over };
};
function snapTree(snap) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rq-snap-"));
  fs.mkdirSync(path.join(root, "projects", "reviews"), { recursive: true });
  fs.writeFileSync(path.join(root, "projects", "reviews", "asks.jsonl"), ["o/r#1", "o/r#2", "o/r#3", "o/r#4"].map((pr) => JSON.stringify({ pr, who: "a", where: "chat" })).join("\n") + "\n");
  const file = path.join(root, "prs-snapshot.json");
  fs.writeFileSync(file, typeof snap === "string" ? snap : JSON.stringify(snap));
  return { root, file };
}
const mineAt = (head) => ({ author: { login: "octo-cat" }, state: "APPROVED", submittedAt: "2026-03-04T09:00:00Z", url: "https://github.com/o/r/pull/2#pullrequestreview-1", commit: { oid: head } });
const SNAP = {
  schema: "hud.prs-snapshot/1",
  viewer: "octo-cat",
  at: SNAP_AT.toISOString(),
  prs: {
    "o/r#1": snapEntry(1, H("1")),
    "o/r#2": snapEntry(2, H("2"), [mineAt(H("2"))]),
    // Watched, and moved since its node was read: not current, so asked of GitHub.
    "o/r#4": snapEntry(4, H("4"), [], { updatedAt: "2026-03-04T14:00:00Z", member: false }),
  },
  closed: { "o/r#3": { state: "MERGED", head: H("3") } },
};

test("with a fresh PR snapshot, gather reads PR state from it and asks GitHub only for what it does not hold", () => {
  const { root, file } = snapTree(SNAP);
  const asked = [];
  const runCmd = (cmd, args) => {
    if (cmd === "hud") return "[]";
    asked.push(args.join(" "));
    if (args[1] === "user") return "someone-else\n";
    return JSON.stringify({ data: { p0: { pullRequest: pr(H("4")) } } });
  };
  const g = gather({ root, project: "reviews", loop: "reviews", runCmd, snapshot: file, now: NOW });
  assert.equal(asked.length, 1, "one live read, for #4 alone; the viewer came from the snapshot");
  assert.match(asked[0], /number: 4/);
  assert.doesNotMatch(asked[0], /number: [123]\b/);
  assert.equal(g.viewer, "octo-cat");
  assert.equal(g.live.get("o/r#3").state, "MERGED");
  assert.equal(g.live.get("o/r#2").reviews.nodes[0].url, mineAt(H("2")).url);
  assert.deepEqual(g.degraded, []);

  // The same PR state read live builds the same board.
  const liveMap = live([["o/r#1", pr(H("1"))], ["o/r#2", pr(H("2"), [mineAt(H("2"))])], ["o/r#3", pr(H("3"), [], "MERGED")], ["o/r#4", pr(H("4"))]]);
  const fromSnap = build({ ...g, now: NOW });
  const fromLive = build({ ...g, live: liveMap, now: NOW });
  assert.deepEqual(fromSnap, fromLive);
});

test("a stale, broken or absent PR snapshot changes nothing: every PR is read live, as before", () => {
  for (const snap of [{ ...SNAP, at: "2026-03-04T14:00:00Z" }, "{broken", { ...SNAP, schema: "other" }]) {
    const { root, file } = snapTree(snap);
    const asked = [];
    const runCmd = (cmd, args) => {
      if (cmd === "hud") return "[]";
      asked.push(args.join(" "));
      if (args[1] === "user") return "me\n";
      return JSON.stringify({ data: {} });
    };
    const g = gather({ root, project: "reviews", loop: "reviews", runCmd, snapshot: file, now: NOW });
    assert.equal(g.viewer, "me");
    assert.match(asked.find((a) => a.startsWith("api graphql")), /number: 1\b.*number: 2\b.*number: 3\b.*number: 4\b/s);
  }
  const g = gather({ root: snapTree(SNAP).root, project: "reviews", loop: "reviews", runCmd: (cmd, args) => (cmd === "hud" ? "[]" : args[1] === "user" ? "me\n" : "{}"), now: NOW });
  assert.equal(g.viewer, "me", "no snapshot named: nothing changes");
});

test("the CLI takes the snapshot from --pr-snapshot or REVIEW_PR_SNAPSHOT, and a max age in minutes", async () => {
  const { snapshotOptions, SNAPSHOT_MAX_AGE_MIN } = await import("../scripts/review-queue.mjs");
  assert.equal(SNAPSHOT_MAX_AGE_MIN, 10);
  assert.deepEqual(snapshotOptions([], {}), { snapshot: null, snapshotMaxAgeMs: 10 * 60_000 });
  assert.deepEqual(snapshotOptions(["--pr-snapshot", "/x.json", "--pr-snapshot-max-age", "15"], {}), { snapshot: "/x.json", snapshotMaxAgeMs: 15 * 60_000 });
  assert.deepEqual(snapshotOptions([], { REVIEW_PR_SNAPSHOT: "/y.json", REVIEW_PR_SNAPSHOT_MAX_AGE: "20" }), { snapshot: "/y.json", snapshotMaxAgeMs: 20 * 60_000 });
  assert.throws(() => snapshotOptions(["--pr-snapshot-max-age", "soon"], {}), /minutes/);
});
