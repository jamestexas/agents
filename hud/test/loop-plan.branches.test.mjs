// plan()'s decision branches and lane ranking, one behaviour per test. Each
// asserts the plan's output (dispatch, skipped, notices, state), never how it
// got there. The broad scenarios live in loop.test.mjs; these fill in the
// branches those leave unexercised.

import { test } from "node:test";
import assert from "node:assert/strict";

import { laneVarsFor, lanesMatching, localDay, plan, validateDef } from "../loop.mjs";

// A Wednesday, 10:00 local.
const NOW = new Date(2026, 5, 17, 10, 0, 0);
const DAY = localDay(NOW);

const RAW = {
  schema: "hud.loop/1",
  title: "example",
  every: "20m",
  hours: { days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00" },
  caps: { per_day: 3, concurrent: 2, attempts: 2 },
  lanes: [
    { name: "first", match: { paths: ["svc/a/"], tickets: ["ABC-*"] } },
    { name: "second", match: { repos: ["o/second"] } },
  ],
  discover: ["true"],
  act: { cmd: ["node", "-e", "0", "{id}"], timeout: "5m" },
  done: { file: "out/{number}.json", equals: { gen: "{generation}" } },
};
const def = (over = {}) => {
  const { def: d, errors } = validateDef({ ...RAW, ...over }, "example");
  assert.deepEqual(errors, []);
  return d;
};
const item = (id, extra = {}) => ({ id, generation: "g1", ...extra });
const ids = (p) => p.dispatch.map((d) => d.item.id);
const reasonOf = (p, id) => p.skipped.find((s) => s.id === id)?.reason;
const stateWith = (items, extra = {}) => ({ name: "example", day: DAY, dispatched_today: 0, items, ...extra });

// ------------------------------------------------------------ eligibility

test("plan: an item with no id is ignored", () => {
  const p = plan(def(), null, [{ generation: "g1" }, item("a")], NOW);
  assert.deepEqual(Object.keys(p.state.items), ["a"]);
});

test("plan: an item discovered twice in one pass is planned once", () => {
  const p = plan(def(), null, [item("a"), item("a", { generation: "g2" })], NOW);
  assert.deepEqual(ids(p), ["a"]);
});

test("plan: a result awaiting the operator with no hold kind is held on you", () => {
  const d = def({ done: { ...RAW.done, awaiting: { equals: { posted: false } } } });
  const p = plan(d, null, [item("a")], NOW, { doneAlready: () => ({ awaiting: "verdict rendered, not posted" }) });
  assert.equal(p.state.items.a.hold_kind, "you");
});

test("plan: a triage skip with no reason says so on the next pass", () => {
  const prev = stateWith({ a: { generation: "g1", status: "skipped", attempts: 0, triage: { mode: "skip", why: "", generation: "g1" } } });
  assert.equal(reasonOf(plan(def(), prev, [item("a")], NOW), "a"), "skipped by triage: no reason given");
});

test("plan: a deadletter recorded without a reason reads as failed", () => {
  const prev = stateWith({ a: { generation: "g1", status: "deadletter", attempts: 2 } });
  assert.equal(reasonOf(plan(def(), prev, [item("a")], NOW), "a"), "deadlettered: failed");
});

// ------------------------------------------------------------------ quiet

test("plan: quiet without the item's changed_at waits from when the loop first saw it", () => {
  const p = plan(def({ quiet: "15m" }), null, [item("a")], NOW);
  assert.equal(reasonOf(p, "a"), "settling: changed 0m ago, acts after 15m quiet");
});

test("plan: quiet with no record of when the generation was seen counts from now", () => {
  const prev = stateWith({ a: { generation: "g1", status: "new", attempts: 0 } });
  assert.equal(reasonOf(plan(def({ quiet: "15m" }), prev, [item("a")], NOW), "a"), "settling: changed 0m ago, acts after 15m quiet");
});

// --------------------------------------------------------------- forgetting

test("plan: an undiscovered record with no time at all is forgotten", () => {
  const prev = stateWith({ gone: { generation: "g1", status: "done", attempts: 0 } });
  assert.equal(plan(def(), prev, [], NOW).state.items.gone, undefined);
});

// ------------------------------------------------------------ oldest slots

const OLD = { per_day: 1, min_age: "7d", holds: ["team"] };

test("plan: two equally old items take the oldest slot in id order", () => {
  const found = [item("b", { created_at: "2026-04-01T00:00:00Z" }), item("a", { created_at: "2026-04-01T00:00:00Z" })];
  const p = plan(def({ oldest: OLD }), null, found, NOW);
  assert.deepEqual(p.dispatch.filter((d) => d.oldest).map((d) => d.item.id), ["a"]);
});

test("plan: an oldest pick through a hold that cannot start is held as discover said", () => {
  const evening = new Date(2026, 5, 17, 20, 0, 0);
  const found = [item("a", { created_at: "2026-04-01T00:00:00Z", hold: "sam approved; waiting on org/owners", hold_kind: "team" })];
  const p = plan(def({ oldest: OLD }), null, found, evening);
  assert.equal(reasonOf(p, "a"), "held: sam approved; waiting on org/owners");
});

test("plan: an oldest pick through a hold that cannot start is recorded held", () => {
  const evening = new Date(2026, 5, 17, 20, 0, 0);
  const found = [item("a", { created_at: "2026-04-01T00:00:00Z", hold: "sam approved; waiting on org/owners", hold_kind: "team" })];
  assert.equal(plan(def({ oldest: OLD }), null, found, evening).state.items.a.status, "held");
});

// ------------------------------------------------------------ caps, budget

test("plan: a day's spend recorded without dollars counts as nothing spent", () => {
  const d = def({ caps: { ...RAW.caps, usd_per_day: 5 } });
  const prev = stateWith({}, { spend: { day: DAY } });
  assert.deepEqual(ids(plan(d, prev, [item("a")], NOW, { budget: { projected: 1 } })), ["a"]);
});

test("plan: a start recorded today without a count does not hit the per-item cap", () => {
  const d = def({ caps: { ...RAW.caps, per_item_per_day: 1 } });
  const prev = stateWith({ a: { generation: "g0", status: "done", attempts: 0, started_day: DAY } });
  assert.deepEqual(ids(plan(d, prev, [item("a")], NOW)), ["a"]);
});

test("plan: a start recorded today without a count is counted as the first", () => {
  const d = def({ caps: { ...RAW.caps, per_item_per_day: 2 } });
  const prev = stateWith({ a: { generation: "g0", status: "done", attempts: 0, started_day: DAY } });
  assert.equal(plan(d, prev, [item("a")], NOW).state.items.a.started_today, 1);
});

// ------------------------------------------------------------------- lanes

test("lanesMatching: a ticket pattern without * matches only the same ticket", () => {
  const lanes = def({ lanes: [{ name: "t", match: { tickets: ["ABC-1"] } }] }).lanes;
  assert.deepEqual([lanesMatching({ tickets: ["ABC-12"] }, lanes), lanesMatching({ tickets: ["ABC-1"] }, lanes)], [[], ["t"]]);
});

test("lanesMatching: a lane written without modes never matches on mode", () => {
  const lanes = [{ name: "raw", match: { repos: [], paths: [], tickets: [], authors: [], groups: [] } }];
  assert.deepEqual(lanesMatching({ mode: "followup" }, lanes), []);
});

test("laneVarsFor: an item in no lane gets no lane vars", () => {
  assert.deepEqual(laneVarsFor({ repo: "o/elsewhere" }, "other", def().lanes), {});
});

test("laneVarsFor: a matched lane written without vars contributes none", () => {
  const lanes = [
    { name: "owner", match: { repos: ["o/r"], paths: [], tickets: [], authors: [], groups: [] }, vars: { depth: "1" } },
    { name: "bare", match: { repos: ["o/r"], paths: [], tickets: [], authors: [], groups: [] } },
  ];
  assert.deepEqual(laneVarsFor({ repo: "o/r" }, "owner", lanes), { depth: "1" });
});

test("plan: lane order outranks weight", () => {
  const found = [item("heavy", { repo: "o/second", weight: 9 }), item("light", { paths: ["svc/a/x"], weight: 0 })];
  assert.deepEqual(ids(plan(def(), null, found, NOW)), ["light", "heavy"]);
});

