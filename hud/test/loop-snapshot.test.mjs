// Readers of discovery's PR snapshot (loops/<name>/prs-snapshot.json):
// `hud loop pending` stands on a fresh one instead of running each row's
// still-waiting check, merged or closed pull requests drop out of pending and
// of the loop's state, and `hud loop status` says how old it is. Every tree
// is a temp dir; nothing reaches GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { pending, statusText, tick } from "../loop.mjs";
import { SNAPSHOT_FILE, SNAPSHOT_SCHEMA, followupCutoff, isFresh, parseSnapshot, waitingFromSnapshot } from "../loop/snapshot.mjs";

const HEAD = "a".repeat(40);
const NOW = new Date("2026-12-01T00:05:00Z");
const MARK = "projects/*/prs/PR-{number}/raw/state.json";

const LOOP = {
  schema: "hud.loop/1",
  every: "5m",
  discover: ["true"],
  act: { cmd: ["true"] },
  done: { file: MARK, equals: { head: "{head}", phase: ["rendered", "posted"] }, awaiting: { equals: { phase: "rendered" }, reason: "rendered {verdict} at {head}, not posted", check: ["false"] } },
};

function tree(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-snapshot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}

const mark = (n) => ({ [`projects/p/prs/PR-${n}/raw/state.json`]: { head: HEAD, phase: "rendered", verdict: "APPROVE" } });
const rec = (n, over = {}) => ({
  status: "held",
  hold_kind: "you",
  awaiting: `rendered APPROVE at ${HEAD}, not posted`,
  reason: `rendered APPROVE at ${HEAD}, not posted`,
  url: `https://github.com/owner/repo/pull/${n}`,
  vars: { id: `owner/repo#${n}`, number: n, head: HEAD },
  ...over,
});
const state = (items) => ({ schema: "hud.loop-state/1", items, last_tick: { at: "2026-12-01T00:00:00.000Z" } });

const node = (n, over = {}) => ({ number: n, state: "OPEN", updatedAt: "2026-11-30T00:00:00Z", headRefOid: HEAD, repository: { nameWithOwner: "owner/repo" }, reviews: { nodes: [] }, ...over });
const entry = (n, over = {}) => {
  const nd = node(n, over.node);
  return { updatedAt: nd.updatedAt, state: nd.state, head: nd.headRefOid, member: true, seen_at: "2026-12-01T00:00:00.000Z", node: nd, ...over.entry };
};
const snapshot = (over = {}) => ({
  schema: SNAPSHOT_SCHEMA,
  key: "k",
  viewer: "octo-cat",
  at: "2026-12-01T00:03:00.000Z",
  full_at: "2026-12-01T00:00:00.000Z",
  full_every_ms: 3_600_000,
  queries: [],
  prs: {},
  closed: {},
  last_pass: { mode: "incremental", reread: 2, reused: 291, requests: 5, points: 9, at: "2026-12-01T00:03:00.000Z" },
  ...over,
});

const recordingCheck = () => {
  const ran = [];
  return { ran, runCheck: async (argv) => (ran.push(argv), { code: 0, out: "waiting" }) };
};

test("parseSnapshot: anything but a snapshot is null; freshness is twice the loop's every", () => {
  assert.equal(parseSnapshot("{oops"), null);
  assert.equal(parseSnapshot(JSON.stringify({ schema: SNAPSHOT_SCHEMA, at: "x", prs: {} })), null);
  assert.equal(parseSnapshot(JSON.stringify({ schema: SNAPSHOT_SCHEMA, at: NOW.toISOString(), prs: [] })), null);
  const s = parseSnapshot(JSON.stringify(snapshot()));
  assert.ok(s);
  assert.equal(isFresh(s, 5 * 60_000, NOW), true, "2m old, every 5m");
  assert.equal(isFresh(s, 60_000, NOW), false, "2m old, every 1m");
  assert.equal(isFresh(s, 5 * 60_000, new Date("2026-12-01T00:02:00Z")), false, "from the future");
});

test("waitingFromSnapshot: closed, moved and posted end the wait; open at the head with current reviews waits; anything else cannot tell", () => {
  const mine = { author: { login: "octo-cat" }, state: "APPROVED", commit: { oid: HEAD } };
  const s = snapshot({
    prs: {
      "owner/repo#1": entry(1),
      "owner/repo#2": entry(2, { node: { headRefOid: "b".repeat(40) } }),
      "owner/repo#3": entry(3, { node: { reviews: { nodes: [mine] } } }),
      "owner/repo#4": entry(4, { entry: { updatedAt: "2026-12-01T00:01:00Z", member: false } }),
    },
    closed: { "owner/repo#5": { state: "MERGED", at: "2026-12-01T00:01:00Z", head: HEAD } },
  });
  assert.deepEqual(waitingFromSnapshot(s, "owner/repo#1", HEAD), { waiting: true });
  assert.match(waitingFromSnapshot(s, "owner/repo#2", HEAD).why, /head moved to bbbbbbbb/);
  assert.match(waitingFromSnapshot(s, "owner/repo#3", HEAD).why, /posted APPROVED/);
  assert.equal(waitingFromSnapshot(s, "owner/repo#4", HEAD), null, "watched, its reviews not read since it moved");
  assert.match(waitingFromSnapshot(s, "Owner/Repo#5", HEAD).why, /merged/);
  assert.equal(waitingFromSnapshot(s, "owner/repo#9", HEAD), null);
});

test("pending stands on a fresh snapshot: no still-waiting check runs, and a merged PR's result and hold drop out", async (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": state({ "owner/repo#1": rec(1), "owner/repo#2": rec(2), "owner/repo#3": rec(3, { awaiting: undefined, hold: "sam approved at this head; still waiting on you" }) }),
    [`loops/reviews/${SNAPSHOT_FILE}`]: snapshot({ prs: { "owner/repo#1": entry(1) }, closed: { "owner/repo#2": { state: "MERGED", head: HEAD }, "owner/repo#3": { state: "CLOSED", head: HEAD } } }),
    ...mark(1),
    ...mark(2),
  });
  const { ran, runCheck } = recordingCheck();
  const doc = await pending(root, { runCheck, now: NOW, listStores: () => [] });
  assert.deepEqual(ran, [], "the snapshot answered");
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind, r.checked]), [["owner/repo#1", "awaiting", true]]);
});

test("a stale or missing snapshot changes nothing: each row's check runs as before", async (t) => {
  const files = { "loops/reviews.json": LOOP, "loops/reviews/state.json": state({ "owner/repo#1": rec(1) }), ...mark(1) };
  for (const snap of [null, snapshot({ at: "2026-11-30T00:00:00.000Z", closed: { "owner/repo#1": { state: "MERGED" } } }), "{broken"]) {
    const root = tree(t, { ...files, ...(snap ? { [`loops/reviews/${SNAPSHOT_FILE}`]: snap } : {}) });
    const { ran, runCheck } = recordingCheck();
    const doc = await pending(root, { runCheck, now: NOW, listStores: () => [] });
    assert.equal(ran.length, 1);
    assert.deepEqual(doc.items.map((r) => r.id), ["owner/repo#1"]);
  }
});

test("a pass forgets a held item whose PR the snapshot shows merged, rendered result or not", async (t) => {
  const root = tree(t, {
    "loops/reviews.json": { ...LOOP, discover: ["node", "-e", "console.log('[]')"] },
    "loops/reviews/state.json": state({ "owner/repo#1": rec(1, { finished: new Date().toISOString() }), "owner/repo#2": rec(2, { finished: new Date().toISOString() }) }),
    [`loops/reviews/${SNAPSHOT_FILE}`]: snapshot({ at: new Date().toISOString(), closed: { "owner/repo#1": { state: "MERGED", head: HEAD } } }),
  });
  const p = await tick(root, "reviews");
  assert.equal(p.state.items["owner/repo#1"], undefined, "merged: nothing waits");
  assert.equal(p.state.items["owner/repo#2"]?.status, "held", "open, or unknown: kept as before");
  assert.doesNotMatch(statusText(root, "reviews"), /owner\/repo#1/);
});

test("status shows the snapshot's age, what the last pass re-read and reused, and when the next full sweep is due", (t) => {
  const root = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": state({}), [`loops/reviews/${SNAPSHOT_FILE}`]: snapshot() });
  const text = statusText(root, "reviews", null, NOW);
  assert.match(text, /discovery snapshot: 2m old; last pass incremental: re-read 2, reused 291, 5 requests, 9 points; full sweep 5m ago, next due 01:00 UTC/);
  const none = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": state({}) });
  assert.doesNotMatch(statusText(none, "reviews", null, NOW), /discovery snapshot/);
});

// A follow-up drafts an answer at a head the operator already reviewed, so
// that original review is at the same head by construction: only a review
// submitted after the draft settles it (followup.mjs stillWaiting's rule).
const SINCE = "2026-11-30T10:00:00Z";
const STARTED = "2026-11-30T12:00:00.000Z";
const ENDED = "2026-11-30T12:05:00.000Z";
const FOLLOWUP_MARK = "projects/*/prs/PR-{number}/followup/state.json";
const FOLLOWUP_LOOP = {
  ...LOOP,
  done: {
    ...LOOP.done,
    modes: { followup: { file: FOLLOWUP_MARK, equals: { head: "{head}", phase: ["rendered", "posted"] }, awaiting: { equals: { phase: "rendered" }, reason: "follow-up drafted ({verdict}) at {head}, not posted", check: ["false"] } } },
  },
};
const followupMark = (n, over = {}) => ({ [`projects/p/prs/PR-${n}/followup/state.json`]: { schema: "review.followup-state/1", mode: "followup", head: HEAD, viewer: "octo-cat", phase: "rendered", verdict: "COMMENT", since: SINCE, started: STARTED, ended: ENDED, ...over } });
const followupRec = (n) => rec(n, { vars: { id: `owner/repo#${n}`, number: n, head: HEAD, mode: "followup" } });
const review = (at) => ({ author: { login: "octo-cat" }, state: "COMMENTED", commit: { oid: HEAD }, submittedAt: at });

test("waitingFromSnapshot with a follow-up's cutoff: only a review after it ends the wait; no usable cutoff cannot tell", () => {
  const s = snapshot({
    prs: {
      "owner/repo#1": entry(1, { node: { reviews: { nodes: [review(SINCE)] } } }),
      "owner/repo#2": entry(2, { node: { reviews: { nodes: [review(SINCE), review("2026-11-30T12:06:00Z")] } } }),
      "owner/repo#3": entry(3, { node: { reviews: { nodes: [review(SINCE), { ...review(null) }] } } }),
    },
    closed: { "owner/repo#5": { state: "MERGED", head: HEAD } },
  });
  assert.deepEqual(waitingFromSnapshot(s, "owner/repo#1", HEAD, { after: ENDED }), { waiting: true }, "the original review is before the draft");
  assert.match(waitingFromSnapshot(s, "owner/repo#2", HEAD, { after: ENDED }).why, /posted COMMENTED .* after the follow-up/);
  assert.equal(waitingFromSnapshot(s, "owner/repo#3", HEAD, { after: ENDED }), null, "a review at the head with no time cannot be placed");
  assert.equal(waitingFromSnapshot(s, "owner/repo#1", HEAD, { after: null }), null, "no cutoff: ask the check");
  assert.equal(waitingFromSnapshot(s, "owner/repo#1", HEAD, { after: "not a date" }), null);
  assert.match(waitingFromSnapshot(s, "owner/repo#5", HEAD, { after: null }).why, /merged/, "closed needs no date");
  // A review run keeps posted-at-head.mjs's rule: any operator review at the head.
  assert.match(waitingFromSnapshot(s, "owner/repo#1", HEAD).why, /posted COMMENTED/);
});

test("followupCutoff reads the follow-up's own done mark: ended, else started, else since", () => {
  assert.equal(followupCutoff({ ended: ENDED, started: STARTED, since: SINCE }), ENDED);
  assert.equal(followupCutoff({ ended: null, started: STARTED, since: SINCE }), STARTED);
  assert.equal(followupCutoff({ since: SINCE }), SINCE);
  assert.equal(followupCutoff({}), null);
  assert.equal(followupCutoff(null), null);
});

test("pending: a follow-up with only the original review at its head stays; a later review clears it; no dates falls through to the check", async (t) => {
  const files = (marks, reviews) => ({
    "loops/reviews.json": FOLLOWUP_LOOP,
    "loops/reviews/state.json": state({ "owner/repo#1": followupRec(1) }),
    [`loops/reviews/${SNAPSHOT_FILE}`]: snapshot({ prs: { "owner/repo#1": entry(1, { node: { reviews: { nodes: reviews } } }) } }),
    ...marks,
  });
  {
    const root = tree(t, files(followupMark(1), [review(SINCE)]));
    const { ran, runCheck } = recordingCheck();
    const doc = await pending(root, { runCheck, now: NOW, listStores: () => [] });
    assert.deepEqual(ran, [], "the snapshot answered: still waiting");
    assert.deepEqual(doc.items.map((r) => [r.id, r.kind, r.checked]), [["owner/repo#1", "awaiting", true]]);
  }
  {
    const root = tree(t, files(followupMark(1), [review(SINCE), review("2026-11-30T12:30:00Z")]));
    const { ran, runCheck } = recordingCheck();
    const doc = await pending(root, { runCheck, now: NOW, listStores: () => [] });
    assert.deepEqual(ran, []);
    assert.deepEqual(doc.items, [], "the operator answered after the draft");
  }
  {
    const root = tree(t, files(followupMark(1, { since: undefined, started: undefined, ended: undefined }), [review(SINCE)]));
    const { ran, runCheck } = recordingCheck();
    const doc = await pending(root, { runCheck, now: NOW, listStores: () => [] });
    assert.equal(ran.length, 1, "no cutoff: the configured check decides");
    assert.deepEqual(doc.items.map((r) => r.id), ["owner/repo#1"]);
  }
});
