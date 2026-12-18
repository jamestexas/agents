// The fallback ledger, $HUD_ROOT/fallbacks.jsonl: the discoverer records each
// fallback it takes (a full sweep forced by an unusable snapshot, a lower
// GraphQL reading stood on, a pass skipped for the reserve), the review skill
// appends its own, `hud loop status` counts today's, and `hud loop pending`
// lists the ones that changed what was posted until the operator has dealt
// with them. Every tree is a temp dir; nothing reaches GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { main } from "../loops/github-prs.mjs";
import { pending, pendingText, statusText } from "../loop.mjs";
import { FALLBACKS_FILE, appendFallback, readFallbacks } from "../loop/fallbacks.mjs";
import { SNAPSHOT_FILE, SNAPSHOT_SCHEMA } from "../loop/snapshot.mjs";

const MIN = 60_000;
const T0 = Date.parse("2026-06-01T12:00:00Z");
const HEAD = "a".repeat(40);

function tree(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-fallbacks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}
const ledger = (root) => readFallbacks(root);
const seed = (recs) => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";

// ------------------------------------------------------------ the discoverer

const pr = (n) => ({
  id: `PR_${n}`, url: `https://github.com/o/r/pull/${n}`, number: n, title: `change ${n}`, body: "", state: "OPEN", isDraft: false,
  createdAt: "2026-05-01T00:00:00Z", updatedAt: "2026-05-30T00:00:00Z", additions: 1, deletions: 1, headRefOid: `h${n}`, headRefName: `b${n}`,
  author: { login: "pat", __typename: "User" }, repository: { nameWithOwner: "o/r" }, files: { nodes: [] },
  commits: { nodes: [{ commit: { committedDate: "2026-05-30T00:00:00Z", statusCheckRollup: { state: "SUCCESS" } } }] },
  reviewRequests: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] }, reviewThreads: { nodes: [] },
});
const prs = [pr(1)];
const deps = (quota = async () => ({ remaining: 4000, limit: 5000, reset: Math.floor(T0 / 1000) + 3600 })) => ({
  search: async () => ({ viewer: { login: "me" }, search: { nodes: prs } }),
  probe: async (refs) => ({ viewer: { login: "me" }, prs: Object.fromEntries(refs.map((r) => [r, { state: "OPEN", updatedAt: prs[0].updatedAt, headRefOid: prs[0].headRefOid, rollup: "SUCCESS" }])) }),
  reread: async (refs) => Object.fromEntries(refs.map((r) => [r, prs[0]])),
  checksMany: async () => ({}),
  checks: async () => [],
  members: async () => [],
  quota,
});
async function pass(argv, d, at) {
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    return await main(argv, { ...d, now: () => at });
  } finally {
    process.stdout.write = write;
  }
}
const kinds = (root, kind) => ledger(root).filter((r) => r.kind === kind);

test("discover: a full sweep forced by a missing or broken snapshot is recorded; the scheduled hourly sweep and an incremental pass are not", async (t) => {
  const root = tree(t);
  const waitFile = path.join(root, "loops", "reviews", "discover-wait.json");
  await pass(["--query", "q"], { ...deps(), waitFile }, T0);
  assert.deepEqual(kinds(root, "snapshot_full_sweep").map((r) => r.reason), ["no snapshot yet (loops/reviews/prs-snapshot.json missing)"]);
  await pass(["--query", "q"], { ...deps(), waitFile }, T0 + 5 * MIN);
  await pass(["--query", "q"], { ...deps(), waitFile }, T0 + 61 * MIN);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "loops", "reviews", SNAPSHOT_FILE), "utf8")).last_pass.mode, "full", "the hourly sweep ran");
  assert.equal(kinds(root, "snapshot_full_sweep").length, 1, "the hourly sweep and the incremental pass recorded nothing");
  fs.writeFileSync(path.join(root, "loops", "reviews", SNAPSHOT_FILE), "{broken");
  await pass(["--query", "q"], { ...deps(), waitFile }, T0 + 66 * MIN);
  const recs = kinds(root, "snapshot_full_sweep");
  assert.equal(recs.length, 2);
  const [last] = recs.slice(-1);
  assert.equal(last.source, "loop:reviews");
  assert.equal(last.changed_outcome, false);
  assert.equal(last.from, "incremental");
  assert.equal(last.to, "full sweep");
  assert.match(last.reason, /unreadable/);
  assert.equal(last.at, new Date(T0 + 66 * MIN).toISOString());
});

test("discover: a snapshot from other queries, or from the future, forces a recorded full sweep", async (t) => {
  const root = tree(t);
  const waitFile = path.join(root, "loops", "reviews", "discover-wait.json");
  await pass(["--query", "q"], { ...deps(), waitFile }, T0);
  await pass(["--query", "other"], { ...deps(), waitFile }, T0 + 5 * MIN);
  assert.match(kinds(root, "snapshot_full_sweep").at(-1).reason, /other queries or flags/);
  await pass(["--query", "other"], { ...deps(), waitFile }, T0 + 1 * MIN);
  assert.match(kinds(root, "snapshot_full_sweep").at(-1).reason, /from the future/);
});

test("discover: lowestQuota standing on a kept reading lower than the one just read is recorded; the fresh one being lowest is not", async (t) => {
  const root = tree(t);
  const waitFile = path.join(root, "loops", "reviews", "discover-wait.json");
  const reset = Math.floor(T0 / 1000) + 1800;
  fs.mkdirSync(path.dirname(waitFile), { recursive: true });
  fs.writeFileSync(path.join(root, "loops", "reviews", "graphql-quota.json"), JSON.stringify([{ remaining: 900, limit: 5000, reset }]));
  await pass(["--query", "q"], { ...deps(), waitFile }, T0);
  const [rec, ...more] = kinds(root, "graphql_budget_lowest");
  assert.equal(more.length, 0);
  assert.equal(rec.source, "loop:reviews");
  assert.equal(rec.changed_outcome, false);
  assert.match(rec.from, /4000/);
  assert.match(rec.to, /900/);
  assert.match(rec.reason, /900 of 5000/);
  // a fresh reading lower than anything kept: the answer is the reading itself
  const other = tree(t);
  const wf = path.join(other, "loops", "reviews", "discover-wait.json");
  await pass(["--query", "q"], { ...deps(), waitFile: wf }, T0);
  assert.equal(kinds(other, "graphql_budget_lowest").length, 0);
});

test("discover: a pass skipped for the GraphQL reserve is recorded with the budget it saw", async (t) => {
  const root = tree(t);
  const waitFile = path.join(root, "loops", "reviews", "discover-wait.json");
  await assert.rejects(pass(["--query", "q"], { ...deps(async () => ({ remaining: 120, limit: 5000, reset: Math.floor(T0 / 1000) + 600 })), waitFile }, T0), /budget low/);
  const [rec] = kinds(root, "discovery_skipped_reserve");
  assert.ok(rec);
  assert.equal(rec.changed_outcome, false);
  assert.match(rec.reason, /120 of 5000 left/);
});

test("discover: a wait file outside <root>/loops/<name>/ records nothing (a test, a hand run)", async (t) => {
  const d = tree(t);
  await pass(["--query", "q"], { ...deps(), waitFile: path.join(d, "discover-wait.json") }, T0);
  assert.equal(fs.existsSync(path.join(d, FALLBACKS_FILE)), false);
  assert.equal(fs.existsSync(path.join(path.dirname(d), FALLBACKS_FILE)), false);
});

test("appendFallback never throws on a tree it cannot write", (t) => {
  const root = tree(t);
  fs.mkdirSync(path.join(root, FALLBACKS_FILE));
  assert.doesNotThrow(() => appendFallback(root, { source: "loop:x", kind: "snapshot_full_sweep", reason: "r", changed_outcome: false }, { warn: () => {} }));
});

// ------------------------------------------------------------ status

const NOW = new Date("2026-12-01T12:00:00Z");
const LOOP = { schema: "hud.loop/1", every: "5m", discover: ["true"], act: { cmd: ["true"] }, done: { file: "projects/*/prs/PR-{number}/raw/state.json", equals: { head: "{head}" } } };
const STATE = { schema: "hud.loop-state/1", items: { "o/r#123": { status: "held", hold_kind: "you", generation: HEAD } }, last_tick: { at: "2026-12-01T11:55:00.000Z" } };
const rec = (over) => ({ at: "2026-12-01T11:00:00.000Z", source: "review", kind: "gate_held", pr: "o/r#123", head: HEAD, from: "APPROVE", to: "held (nothing posted)", reason: "could not read check runs: gh: HTTP 503", changed_outcome: true, ...over });

test("status: today's fallbacks for this loop and its items, by kind, and the last one", (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": STATE,
    [FALLBACKS_FILE]: seed([
      rec({ at: "2026-12-01T10:00:00.000Z", source: "loop:reviews", kind: "snapshot_full_sweep", pr: null, head: null, from: "incremental", to: "full sweep", reason: "snapshot unreadable", changed_outcome: false }),
      rec({ at: "2026-12-01T10:30:00.000Z", source: "loop:reviews", kind: "snapshot_full_sweep", pr: null, head: null, from: "incremental", to: "full sweep", reason: "snapshot unreadable", changed_outcome: false }),
      rec({}),
      rec({ pr: "o/r#999" }), // not one of this loop's items
      rec({ source: "loop:other", kind: "snapshot_full_sweep" }), // another loop
      rec({ at: "2026-11-29T11:00:00.000Z", source: "loop:reviews", kind: "discovery_skipped_reserve" }), // not today
    ]) + "not json\n",
  });
  const text = statusText(root, "reviews", null, NOW);
  assert.match(text, /^fallbacks today: 3 \(gate_held 1, snapshot_full_sweep 2\), last: gate_held could not read check runs: gh: HTTP 503 at 2026-12-01T11:00:00.000Z$/m);
});

test("status: no fallbacks today, no line", (t) => {
  const root = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": STATE });
  assert.doesNotMatch(statusText(root, "reviews", null, NOW), /fallbacks/);
  fs.writeFileSync(path.join(root, FALLBACKS_FILE), seed([rec({ at: "2026-11-20T11:00:00.000Z" })]));
  assert.doesNotMatch(statusText(root, "reviews", null, NOW), /fallbacks/);
});

// ------------------------------------------------------------ pending

const posted = (at, head = HEAD) => ({ "projects/p/prs/PR-123/raw/state.json": { repo: "o/r", pr: 123, head, phase: "posted", verdict: "APPROVE", posted: { url: "https://example.test/r/9", state: "APPROVED", at } } });

test("pending: an outcome-changing fallback is a row until a post at that head; route-only ones and the intended downgrade are only counted", async (t) => {
  const files = {
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": { ...STATE, items: {} },
    [FALLBACKS_FILE]: seed([
      rec({}),
      rec({ pr: "o/r#124", kind: "rest_recheck", from: "GraphQL", to: "REST", reason: "rate limit", changed_outcome: false }),
      rec({ pr: "o/r#125", kind: "request_changes_downgrade", from: "REQUEST_CHANGES", to: "COMMENT", reason: "policy request_changes: comment" }),
      rec({ source: "loop:reviews", pr: null, kind: "snapshot_full_sweep", changed_outcome: false }),
    ]),
  };
  const root = tree(t, files);
  const doc = await pending(root, { listStores: () => [], now: NOW });
  const rows = doc.items.filter((r) => r.kind === "fallback");
  assert.deepEqual(rows.map((r) => [r.id, r.head, r.fallback.kind]), [["o/r#123", HEAD, "gate_held"]]);
  assert.match(rows[0].reason, /HTTP 503/);
  assert.equal(doc.summary.by_kind.fallback, 1);
  assert.match(pendingText(doc), /o\/r#123 {2}fallback gate_held at aaaaaaaa.*could not read check runs: gh: HTTP 503/);

  // a post at that head from before the fallback does not answer it
  const before = tree(t, { ...files, ...posted("2026-12-01T10:00:00.000Z") });
  assert.equal((await pending(before, { listStores: () => [], now: NOW })).items.filter((r) => r.kind === "fallback").length, 1);
  // one after it does
  const after = tree(t, { ...files, ...posted("2026-12-01T11:30:00.000Z") });
  assert.equal((await pending(after, { listStores: () => [], now: NOW })).items.filter((r) => r.kind === "fallback").length, 0);
  // at another head it does not
  const other = tree(t, { ...files, ...posted("2026-12-01T11:30:00.000Z", "b".repeat(40)) });
  assert.equal((await pending(other, { listStores: () => [], now: NOW })).items.filter((r) => r.kind === "fallback").length, 1);
});

test("pending: a fresh snapshot showing the PR merged, or the operator's review at that head after the fallback, drops the row", async (t) => {
  const snap = (prsOf, closed = {}) => ({ schema: SNAPSHOT_SCHEMA, key: "k", viewer: "octo-cat", at: "2026-12-01T11:58:00.000Z", full_at: "2026-12-01T11:30:00.000Z", queries: [], prs: prsOf, closed });
  const node = (reviews) => ({ number: 123, state: "OPEN", updatedAt: "2026-12-01T11:40:00Z", headRefOid: HEAD, repository: { nameWithOwner: "o/r" }, reviews: { nodes: reviews } });
  const entry = (reviews) => ({ updatedAt: "2026-12-01T11:40:00Z", state: "OPEN", head: HEAD, member: true, node: node(reviews) });
  const base = { "loops/reviews.json": LOOP, "loops/reviews/state.json": { ...STATE, items: {} }, [FALLBACKS_FILE]: seed([rec({})]) };
  const count = async (root) => (await pending(root, { listStores: () => [], now: NOW })).items.filter((r) => r.kind === "fallback").length;
  assert.equal(await count(tree(t, { ...base, [`loops/reviews/${SNAPSHOT_FILE}`]: snap({}, { "o/r#123": { state: "MERGED", head: HEAD } }) })), 0, "merged");
  const mine = (at) => ({ author: { login: "octo-cat" }, state: "APPROVED", submittedAt: at, commit: { oid: HEAD } });
  assert.equal(await count(tree(t, { ...base, [`loops/reviews/${SNAPSHOT_FILE}`]: snap({ "o/r#123": entry([mine("2026-12-01T11:30:00Z")]) }) })), 0, "approved by hand after the hold");
  assert.equal(await count(tree(t, { ...base, [`loops/reviews/${SNAPSHOT_FILE}`]: snap({ "o/r#123": entry([mine("2026-12-01T10:30:00Z")]) }) })), 1, "the review before it is not an answer");
  assert.equal(await count(tree(t, { ...base, [`loops/reviews/${SNAPSHOT_FILE}`]: snap({ "o/r#123": entry([]) }) })), 1, "open at the head, nothing posted since");
});

// ------------------------------------------------------------ graphql_budget_lowest is the designed path

test("status: graphql_budget_lowest is the designed path, not counted in fallbacks today; a gate_downgrade still is", (t) => {
  const lowest = (i) => rec({ at: new Date(Date.parse("2026-12-01T09:00:00.000Z") + i * MIN).toISOString(), source: "loop:reviews", kind: "graphql_budget_lowest", pr: null, head: null, from: "reading just taken: 4763", to: "a kept reading: 4575", reason: "a reading still in force is lower than the one just taken; the lower one stands", changed_outcome: false });
  const many = Array.from({ length: 60 }, (_, i) => lowest(i));
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": STATE,
    [FALLBACKS_FILE]: seed([...many, rec({ at: "2026-12-01T10:30:00.000Z", kind: "gate_downgrade", from: "APPROVE", to: "COMMENT", reason: "a required check failed" }), lowest(120)]),
  });
  const text = statusText(root, "reviews", null, NOW);
  assert.match(text, /^fallbacks today: 1 \(gate_downgrade 1\), last: gate_downgrade a required check failed at 2026-12-01T10:30:00.000Z$/m);
  assert.doesNotMatch(text, /graphql_budget_lowest/);
  // only the designed path today: no line at all
  const quiet = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": STATE, [FALLBACKS_FILE]: seed(many) });
  assert.doesNotMatch(statusText(quiet, "reviews", null, NOW), /fallbacks today/);
});

test("pending: a graphql_budget_lowest record is never a fallback row, whatever it says", async (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": { ...STATE, items: {} },
    [FALLBACKS_FILE]: seed([rec({ kind: "graphql_budget_lowest", changed_outcome: true }), rec({ pr: "o/r#124", kind: "gate_downgrade" })]),
  });
  const doc = await pending(root, { listStores: () => [], now: NOW });
  assert.deepEqual(doc.items.filter((r) => r.kind === "fallback").map((r) => [r.id, r.fallback.kind]), [["o/r#124", "gate_downgrade"]]);
});

test("discover: graphql_budget_lowest is recorded at most once per budget window, and again in the next one", async (t) => {
  const root = tree(t);
  const waitFile = path.join(root, "loops", "reviews", "discover-wait.json");
  const reset = Math.floor(T0 / 1000) + 1800;
  fs.mkdirSync(path.dirname(waitFile), { recursive: true });
  fs.writeFileSync(path.join(root, "loops", "reviews", "graphql-quota.json"), JSON.stringify([{ remaining: 900, limit: 5000, reset }]));
  for (let i = 0; i < 6; i++) await pass(["--query", "q"], { ...deps(), waitFile }, T0 + i * 5 * MIN);
  assert.equal(kinds(root, "graphql_budget_lowest").length, 1, "six passes standing on the same kept reading: one record");
  // the kept budget's window ends; a new low reading in a new window is recorded once more
  const next = Math.floor(T0 / 1000) + 5400;
  fs.writeFileSync(path.join(root, "loops", "reviews", "graphql-quota.json"), JSON.stringify([{ remaining: 700, limit: 5000, reset: next }]));
  for (let i = 0; i < 3; i++) await pass(["--query", "q"], { ...deps(async () => ({ remaining: 4000, limit: 5000, reset: next + 600 })), waitFile }, T0 + 40 * MIN + i * 5 * MIN);
  assert.equal(kinds(root, "graphql_budget_lowest").length, 2);
});
