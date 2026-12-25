// hud loop: the decisions are code, so they are tested as code. plan() is
// pure; tick() is driven with a fake discover and a real act (a node one-liner
// that leaves the done mark, or does not).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BACKOFF_BASE, awaitingFor, lastJsonObject, stillRunning, addRequest, readRequests, emptyState, machineId, reap, treesFor, fill, globFiles, inHours, isDone, laneOf, laneVarsFor, lanesMatching, localDay, parseDuration, parseItems, plan, rows, tick, validateDef, wallClock } from "../loop.mjs";
import { MAX_RESULTS, ciHold, holdForCi, merge, parseArgs, searchAll, toItem } from "../loops/github-prs.mjs";
import * as shape from "../cards/normalize/loop.mjs";
import { hasLine } from "./wait.mjs";

// A Wednesday, 10:00 local.
const NOW = new Date(2026, 5, 17, 10, 0, 0);
const MIN = 60_000;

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

test("a definition is checked before it can run, and defaults are filled in", () => {
  assert.deepEqual(validateDef(RAW, "example").errors, []);
  const bad = validateDef({ schema: "nope", every: "soon", caps: { per_day: 0 }, lanes: [{}], discover: [], act: {}, hours: { from: "9am" } }, "Bad Name");
  for (const want of ["schema", "name", "every", "caps.per_day", "lanes[0]", "discover", "act.cmd", "done.file", "hours.from"]) {
    assert.ok(bad.errors.some((e) => e.includes(want)), `refuses ${want}: ${bad.errors.join("; ")}`);
  }
  const { def: d } = validateDef({ ...RAW, caps: undefined, hours: undefined, every: undefined }, "example");
  assert.deepEqual(d.caps, { per_day: 20, per_item_per_day: null, concurrent: 2, attempts: 2 });
  assert.equal(d.quiet, 0, "no quiet period unless asked for");
  assert.equal(d.hours, null, "no hours means always");
  assert.equal(d.every, 20 * MIN);
  assert.equal(parseDuration("0m"), null);
  assert.equal(parseDuration("2h"), 2 * 60 * MIN);
});

test("hours are local weekdays and a half-open window", () => {
  const d = def();
  assert.ok(inHours(d, NOW));
  assert.ok(!inHours(d, new Date(2026, 5, 17, 17, 0)), "17:00 is closed");
  assert.ok(inHours(d, new Date(2026, 5, 17, 9, 0)), "09:00 is open");
  assert.ok(!inHours(d, new Date(2026, 5, 20, 10, 0)), "Saturday");
});

test("hours can be kept in a named time zone, whatever the machine's clock", () => {
  const d = def({ hours: { days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00", tz: "America/Denver" } });
  // 15:30 UTC on a Wednesday in June is 09:30 in Denver (UTC-6 in summer).
  assert.ok(inHours(d, new Date(Date.UTC(2026, 5, 17, 15, 30))));
  assert.ok(!inHours(d, new Date(Date.UTC(2026, 5, 17, 14, 30))), "08:30 in Denver");
  // 03:00 UTC Thursday is still Wednesday evening in Denver.
  assert.deepEqual(wallClock(new Date(Date.UTC(2026, 5, 18, 3, 0)), "America/Denver"), { day: 3, minutes: 21 * 60, date: "2026-06-17" });
  assert.equal(localDay(new Date(Date.UTC(2026, 5, 18, 3, 0)), "America/Denver"), "2026-06-17", "the daily cap counts the zone's day");
  assert.ok(validateDef({ ...RAW, hours: { ...RAW.hours, tz: "Mars/Olympus" } }, "example").errors.some((e) => e.includes("hours.tz")));
});

test("an item already done some other way is recorded done and not dispatched", () => {
  const p = plan(def(), null, [item("a"), item("b")], NOW, { doneAlready: (it) => it.id === "a" });
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["b"]);
  assert.equal(p.state.items.a.status, "done");
  assert.equal(p.skipped.find((x) => x.id === "a").reason, "done at this generation");
});

test("an item's lane is the first lane it matches: repo, path prefix, ticket; else unsorted", () => {
  const { lanes } = def();
  assert.equal(laneOf({ repo: "o/second", paths: ["svc/a/x.go"] }, lanes), "first", "lane order wins over match kind");
  assert.equal(laneOf({ repo: "o/second" }, lanes), "second");
  assert.equal(laneOf({ paths: ["svc/a"] }, lanes), "first", "the prefix itself matches");
  assert.equal(laneOf({ paths: ["svc/ab/x.go"] }, lanes), "other", "a prefix matches whole segments");
  assert.equal(laneOf({ tickets: ["ABC-12"] }, lanes), "first");
  assert.equal(laneOf({ tickets: ["XYZ-1"] }, lanes), "other");
  assert.equal(laneOf({ lane: "second", paths: ["svc/a/x"] }, lanes), "second", "an item may name its lane");
  assert.equal(laneOf({ lane: "nope" }, lanes), "other", "but only one the loop has");
});

test("lanes can match an item's author or one of its groups; \"other\" is reserved", () => {
  const { def: d } = validateDef({ ...RAW, lanes: [{ name: "mine", match: { authors: ["pat"] } }, { name: "team", match: { groups: ["org/owners"] } }] }, "example");
  assert.equal(laneOf({ author: "pat", groups: ["org/owners"] }, d.lanes), "mine", "lane order first");
  assert.equal(laneOf({ author: "sam", groups: ["org/owners"] }, d.lanes), "team");
  assert.equal(laneOf({ author: "sam", groups: ["org/else"] }, d.lanes), "other");
  assert.ok(validateDef({ ...RAW, lanes: [{ name: "other" }] }, "example").errors.some((e) => e.includes('cannot be named "other"')));
});

test("with other: hold, items matching no lane are listed as held, quietly, and acted on again with other: act", () => {
  const d = def({ other: "hold" });
  const p = plan(d, null, [item("o1"), item("f1", { paths: ["svc/a/x"] })], NOW);
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["f1"]);
  assert.equal(p.state.items.o1.status, "held");
  assert.equal(p.skipped.find((x) => x.id === "o1").reason, "held: other is not acted on");
  assert.deepEqual(p.notices, [], "no announcement per held other");
  const back = plan(def({ other: "act" }), p.state, [item("o1")], NOW);
  assert.deepEqual(back.dispatch.map((x) => x.item.id), ["o1"], "switching to act releases them");
  assert.ok(validateDef({ ...RAW, other: "maybe" }, "example").errors.some((e) => e.includes("other must be")));
  assert.equal(def().other, "act", "act by default");
});

test("a pass dispatches by lane, then weight, then longest waiting, within the caps", () => {
  const found = [
    item("u1", { waiting_since: "2026-01-01" }),
    item("s1", { repo: "o/second" }),
    item("f-light", { paths: ["svc/a/x"], weight: 0, waiting_since: "2026-01-01" }),
    item("f-heavy", { paths: ["svc/a/y"], weight: 2, waiting_since: "2026-06-01" }),
  ];
  const p = plan(def(), null, found, NOW);
  assert.deepEqual(p.dispatch.map((d) => d.item.id), ["f-heavy", "f-light"], "two at once");
  assert.deepEqual(p.skipped.map((s) => [s.id, s.reason]), [["s1", "no free slot (2 at once)"], ["u1", "no free slot (2 at once)"]]);
  assert.equal(p.state.dispatched_today, 2);
});

test("the daily cap counts across passes and resets on a new day", () => {
  const d = def({ caps: { per_day: 3, concurrent: 5, attempts: 2 } });
  const found = ["a", "b", "c", "d"].map((id) => item(id));
  let p = plan(d, null, found.slice(0, 2), NOW);
  assert.equal(p.dispatch.length, 2);
  // Both acts finished; two more appear.
  for (const id of ["a", "b"]) p.state.items[id].status = "done";
  p = plan(d, p.state, found, NOW);
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["c"]);
  assert.match(p.skipped.find((s) => s.id === "d").reason, /daily cap of 3/);
  const tomorrow = new Date(NOW.getTime() + 24 * 60 * MIN);
  p.state.items.c.status = "done";
  assert.deepEqual(plan(d, p.state, found, tomorrow).dispatch.map((x) => x.item.id), ["d"]);
});

test("done is remembered per generation: same generation waits, a new one is new work", () => {
  const d = def();
  let p = plan(d, null, [item("a")], NOW);
  p.state.items.a.status = "done";
  p = plan(d, p.state, [item("a")], NOW);
  assert.deepEqual(p.dispatch, []);
  assert.equal(p.skipped[0].reason, "done at this generation");
  p = plan(d, p.state, [item("a", { generation: "g2" })], NOW);
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["a"]);
});

test("running, deadlettered and backing-off items wait; a new generation clears a deadletter", () => {
  const d = def();
  const state = emptyState("example");
  state.items.run = { generation: "g1", status: "running" };
  state.items.dead = { generation: "g1", status: "deadletter", reason: "exited 1", attempts: 2 };
  state.items.back = { generation: "g1", status: "failed", attempts: 1, next_at: new Date(NOW.getTime() + MIN).toISOString() };
  const p = plan(d, state, [item("run"), item("dead"), item("back")], NOW);
  assert.deepEqual(p.dispatch, []);
  assert.deepEqual(Object.fromEntries(p.skipped.map((s) => [s.id, s.reason.split(":")[0].split(" until")[0]])), { run: "running", dead: "deadlettered", back: "backing off" });
  const later = plan(d, p.state, [item("dead", { generation: "g2" })], NOW);
  assert.deepEqual(later.dispatch.map((x) => x.item.id), ["dead"]);
});

test("discover's own skip is recorded with its reason; outside hours nothing is dispatched", () => {
  const p = plan(def(), null, [item("a", { skip: "draft" }), item("b")], new Date(2026, 5, 17, 20, 0));
  assert.deepEqual(p.dispatch, []);
  assert.deepEqual(p.skipped.map((s) => [s.id, s.reason]), [["a", "draft"], ["b", "outside hours"]]);
  assert.equal(p.state.items.a.status, "skipped");
});

test("an item no longer discovered is forgotten, except a recent done generation", () => {
  const d = def();
  const state = emptyState("example");
  state.items.gone = { generation: "g1", status: "failed", seen_at: NOW.toISOString() };
  state.items.recent = { generation: "g1", status: "done", finished: NOW.toISOString() };
  state.items.old = { generation: "g1", status: "done", finished: "2026-01-01T00:00:00Z" };
  const p = plan(d, state, [], NOW);
  assert.deepEqual(Object.keys(p.state.items), ["recent"]);
});

test("attention is announced once when it changes, and dispatches nothing by itself", () => {
  const d = def();
  let p = plan(d, null, [item("a", { attention: "1 reply" })], NOW);
  assert.deepEqual(p.notices.map((n) => [n.id, n.text]), [["a", "1 reply"]]);
  p.state.items.a.status = "done";
  p = plan(d, p.state, [item("a", { attention: "1 reply" })], NOW);
  assert.deepEqual(p.notices, [], "the same news is not announced twice");
  assert.deepEqual(p.dispatch, [], "and it is not work");
  p = plan(d, p.state, [item("a", { attention: "2 replies" })], NOW);
  assert.deepEqual(p.notices.map((n) => n.text), ["2 replies"]);
  assert.deepEqual(p.dispatch, []);
});

test("a hold is announced on its own, with its kind, even when the item also has attention", () => {
  const d = def();
  let p = plan(d, null, [item("a", { attention: "3 replies", hold: "sam approved; still waiting on you", hold_kind: "you" })], NOW);
  assert.deepEqual(p.notices.map((n) => [n.kind, n.text, n.hold_kind ?? null]), [["attention", "3 replies", null], ["hold", "sam approved; still waiting on you", "you"]], "replies no longer mask the hold");
  p = plan(d, p.state, [item("a", { attention: "4 replies", hold: "sam approved; still waiting on you", hold_kind: "you" })], NOW);
  assert.deepEqual(p.notices.map((n) => n.kind), ["attention"], "an unchanged hold is not announced again");
  p = plan(d, p.state, [item("a", { attention: "4 replies" })], NOW);
  assert.deepEqual(p.notices, [], "a hold lifting is not news");
  p = plan(d, p.state, [item("a", { attention: "4 replies", hold: "sam approved; still waiting on you", hold_kind: "you" })], NOW);
  assert.deepEqual(p.notices.map((n) => n.kind), ["hold"], "a hold that comes back is");
});

test("notify runs once per new hold of a kind it names, with the item's vars", async (t) => {
  const out = path.join(os.tmpdir(), `hud-notify-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(out, { force: true }));
  const root = loopTree(t, { notify: { cmd: ["sh", "-c", 'printf "%s|%s|%s\\n" "$0" "$1" "$2" >> ' + out, "{id}", "{hold_kind}", "{text}"], hold_kinds: ["you"] } });
  const found = [
    item("o/r#1", { hold: "sam approved; still waiting on you", hold_kind: "you" }),
    item("o/r#2", { hold: "2 checks still running", hold_kind: "ci" }),
  ];
  await tick(root, "example", { discover: async () => found });
  await tick(root, "example", { discover: async () => found });
  for (let i = 0; i < 50 && !hasLine(out); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(out, "utf8"), "o/r#1|you|sam approved; still waiting on you\n", "only the kind it names, and only once");
});

test("notify fires for a hold on the operator's team as well as on the operator, when both kinds are named", async (t) => {
  const out = path.join(os.tmpdir(), `hud-notify-team-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(out, { force: true }));
  const root = loopTree(t, { notify: { cmd: ["sh", "-c", 'printf "%s|%s\\n" "$0" "$1" >> ' + out, "{id}", "{hold_kind}"], hold_kinds: ["you", "team"] } });
  const found = [
    item("o/r#1", { hold: "sam approved at this head; still waiting on you", hold_kind: "you" }),
    item("o/r#2", { hold: "sam approved at this head; still waiting on org/owners", hold_kind: "team" }),
    item("o/r#3", { hold: "2 checks still running", hold_kind: "ci" }),
  ];
  await tick(root, "example", { discover: async () => found });
  for (let i = 0; i < 50 && (!fs.existsSync(out) || fs.readFileSync(out, "utf8").split("\n").length < 3); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fs.readFileSync(out, "utf8").trim().split("\n").sort(), ["o/r#1|you", "o/r#2|team"]);
});

test("notify must name a command and the hold kinds it is for", () => {
  assert.ok(validateDef({ ...RAW, notify: { cmd: [] } }, "example").errors.some((e) => e.startsWith("notify")));
  assert.ok(validateDef({ ...RAW, notify: { cmd: ["x"], hold_kinds: "you" } }, "example").errors.some((e) => e.startsWith("notify")));
  assert.deepEqual(validateDef({ ...RAW, notify: { cmd: ["x", "{id}"], hold_kinds: ["you"] } }, "example").errors, []);
});

// ---- oldest: a daily budget for the oldest eligible items

const aged = (id, created, extra = {}) => item(id, { created_at: created, ...extra });
const OLDEST = { per_day: 2, min_age: "7d" };

test("oldest is checked: per_day a whole number, min_age a duration, holds a list of hold kinds; durations take days", () => {
  assert.equal(parseDuration("7d"), 7 * 24 * 60 * MIN);
  assert.deepEqual(def({ oldest: { per_day: 2, min_age: "7d", holds: ["team"] } }).oldest, { per_day: 2, min_age: 7 * 24 * 60 * MIN, holds: ["team"], only: false });
  assert.deepEqual(def({ oldest: { per_day: 1 } }).oldest, { per_day: 1, min_age: 0, holds: [], only: false }, "no min_age is any age; no holds goes through none");
  const errs = validateDef({ ...RAW, oldest: { per_day: 0, min_age: "soon", holds: "team" } }, "example").errors;
  for (const k of ["oldest.per_day", "oldest.min_age", "oldest.holds"]) assert.ok(errs.some((e) => e.includes(k)), k);
  assert.equal(def().oldest, null, "absent by default");
});

test("oldest slots go to the oldest items past min_age, first after requests, and are marked", () => {
  const d = def({ caps: { per_day: 10, concurrent: 3, attempts: 2 }, oldest: OLDEST });
  const found = [
    item("f-new", { paths: ["svc/a/x"], created_at: "2026-06-16" }),
    aged("o3", "2026-05-01"),
    aged("o1", "2026-01-01"),
    aged("young", "2026-06-14"),
    aged("o2", "2026-03-01"),
  ];
  const p = plan(d, null, found, NOW);
  assert.deepEqual(p.dispatch.map((x) => [x.item.id, x.oldest === true]), [["o1", true], ["o2", true], ["f-new", false]]);
  assert.equal(p.state.items.o1.picked, "oldest");
  assert.equal(p.state.items["f-new"].picked ?? null, null);
  assert.equal(p.state.oldest_today, 2);
  const withRequest = plan(d, null, [...found, item("r", { requested: true })], NOW);
  assert.deepEqual(withRequest.dispatch.map((x) => x.item.id), ["r", "o1", "o2"], "a request still goes first");
});

test("oldest respects its own daily budget, the loop's caps and concurrency, and resets on a new day", () => {
  const found = [aged("o1", "2026-01-01"), aged("o2", "2026-02-01"), aged("o3", "2026-03-01"), item("f", { paths: ["svc/a/x"] })];
  const one = plan(def({ caps: { per_day: 10, concurrent: 1, attempts: 2 }, oldest: OLDEST }), null, found, NOW);
  assert.deepEqual(one.dispatch.map((x) => x.item.id), ["o1"], "one at once");
  assert.match(one.skipped.find((s) => s.id === "o2").reason, /no free slot/);
  const d = def({ caps: { per_day: 10, concurrent: 5, attempts: 2 }, oldest: OLDEST });
  let p = plan(d, null, found, NOW);
  assert.deepEqual(p.dispatch.filter((x) => x.oldest).map((x) => x.item.id), ["o1", "o2"]);
  for (const id of ["o1", "o2", "f"]) p.state.items[id].status = "done";
  p = plan(d, p.state, found, NOW);
  assert.deepEqual(p.dispatch.map((x) => [x.item.id, x.oldest === true]), [["o3", false]], "budget spent today: o3 goes by the ordinary rules");
  const capped = plan(def({ caps: { per_day: 1, concurrent: 5, attempts: 2 }, oldest: OLDEST }), null, found, NOW);
  assert.deepEqual(capped.dispatch.map((x) => x.item.id), ["o1"], "oldest slots count toward per_day");
  const tomorrow = new Date(NOW.getTime() + 24 * 60 * MIN);
  p.state.items.o3.status = "done";
  const next = plan(d, p.state, [...found, aged("o4", "2026-04-01")], tomorrow);
  assert.deepEqual(next.dispatch.map((x) => [x.item.id, x.oldest === true]), [["o4", true]]);
  const late = plan(d, null, found, new Date(2026, 5, 17, 20, 0, 0));
  assert.deepEqual(late.dispatch, [], "outside hours like anything not requested");
});

test("oldest never takes a CI hold, a skip or a done item; it goes through only the hold kinds it names", () => {
  const found = [
    aged("ci", "2026-01-01", { hold: "checks failing", hold_kind: "ci" }),
    aged("skip", "2026-01-02", { skip: "draft" }),
    aged("done", "2026-01-03"),
    aged("team", "2026-01-04", { hold: "sam approved at this head; still waiting on org/team", hold_kind: "team" }),
    aged("you", "2026-01-05", { hold: "sam approved at this head; still waiting on you", hold_kind: "you" }),
  ];
  const prev = emptyState("example");
  prev.items.done = { generation: "g1", status: "done", attempts: 0 };
  const strict = plan(def({ caps: { per_day: 10, concurrent: 5, attempts: 2 }, oldest: OLDEST }), prev, found, NOW);
  assert.deepEqual(strict.dispatch, [], "no holds named: every hold stands");
  const d = def({ caps: { per_day: 10, concurrent: 5, attempts: 2 }, oldest: { ...OLDEST, per_day: 1, holds: ["you", "team"] } });
  const p = plan(d, prev, found, NOW);
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["team"], "oldest of the ones it may take");
  assert.equal(p.state.items.ci.status, "held");
  assert.equal(p.state.items.skip.status, "skipped");
  assert.equal(p.state.items.done.status, "done");
  assert.equal(p.state.items.you.status, "held", "past the budget, a hold it could go through still stands");
  assert.match(p.skipped.find((s) => s.id === "you").reason, /^held: /);
  assert.deepEqual(p.notices.map((n) => n.id).sort(), ["ci", "team", "you"], "holds are announced as before");
});

test("oldest.only is checked and defaults off", () => {
  assert.equal(def({ oldest: { per_day: 1 } }).oldest.only, false);
  assert.equal(def({ oldest: { per_day: 1, only: true } }).oldest.only, true);
  assert.ok(validateDef({ ...RAW, oldest: { per_day: 1, only: "yes" } }, "example").errors.some((e) => e.includes("oldest.only")));
});

test("with oldest.only, a loop acts on its oldest picks (and requests) and leaves everything else to other loops", () => {
  const d = def({ caps: { per_day: 10, concurrent: 5, attempts: 2 }, oldest: { per_day: 2, min_age: "7d", holds: ["team"], only: true } });
  const found = [
    item("fresh", { paths: ["svc/a/x"], created_at: "2026-06-16" }),
    aged("o1", "2026-01-01", { hold: "sam approved at this head; still waiting on org/team", hold_kind: "team" }),
    aged("o2", "2026-02-01"),
    aged("o3", "2026-03-01"),
    item("r", { requested: true }),
  ];
  const p = plan(d, null, found, NOW);
  assert.deepEqual(p.dispatch.map((x) => [x.item.id, x.oldest === true]), [["r", false], ["o1", true], ["o2", true]]);
  assert.equal(p.state.items.fresh.status, "skipped", "not old: another loop's work");
  assert.match(p.skipped.find((s) => s.id === "fresh").reason, /oldest only/);
  assert.equal(p.state.items.o3.status, "skipped", "old but past today's budget: not taken by the ordinary rules either");
  for (const id of ["o1", "o2", "r"]) p.state.items[id].status = "done";
  const again = plan(d, p.state, found, NOW);
  assert.deepEqual(again.dispatch, [], "budget spent: nothing else goes");
});

test("an item another loop is running is not started here", () => {
  const busy = new Map([["a", "other"]]);
  const p = plan(def(), null, [item("a"), item("b")], NOW, { busy });
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["b"]);
  assert.match(p.skipped.find((s) => s.id === "a").reason, /running in loop other/);
  assert.notEqual(p.state.items.a.status, "running");
});

test("tick reads the other loops' running items from their state", async (t) => {
  const root = loopTree(t);
  fs.writeFileSync(path.join(root, "loops/other.json"), JSON.stringify({ ...RAW, hours: undefined }));
  fs.mkdirSync(path.join(root, "loops/other"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops/other/state.json"), JSON.stringify({ ...emptyState("other"), items: { "o/r#1": { generation: "g1", status: "running", attempts: 1 } } }));
  const p = await tick(root, "example", { dryRun: true, discover: async () => [item("o/r#1"), item("o/r#2")], now: NOW });
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["o/r#2"]);
});

test("without oldest, planning is unchanged: no marks, no budget", () => {
  const found = [aged("o1", "2026-01-01"), item("f", { paths: ["svc/a/x"] }), aged("o2", "2026-02-01", { hold: "x", hold_kind: "team" })];
  const p = plan(def(), null, found, NOW);
  assert.deepEqual(p.dispatch.map((x) => [x.item.id, x.oldest === true]), [["f", false], ["o1", false]]);
  assert.equal(p.state.oldest_today, undefined);
  assert.equal(p.state.items.o2.status, "held");
});

test("an optional per_item_per_day caps how many generations one item starts a day; a retry is not a start", () => {
  const d = def({ caps: { per_day: 20, per_item_per_day: 1, concurrent: 5, attempts: 3 } });
  let p = plan(d, null, [item("a")], NOW);
  assert.equal(p.dispatch.length, 1);
  p.state.items.a.status = "done";
  p = plan(d, p.state, [item("a", { generation: "g2" })], NOW);
  assert.deepEqual(p.dispatch, [], "a second push the same day waits");
  assert.match(p.skipped[0].reason, /already started 1 time\(s\) today/);
  // A failed first attempt retries the same day.
  const s2 = plan(d, null, [item("b")], NOW).state;
  Object.assign(s2.items.b, { status: "failed", attempts: 1, next_at: null });
  assert.deepEqual(plan(d, s2, [item("b")], NOW).dispatch.map((x) => x.item.id), ["b"]);
  const tomorrow = new Date(NOW.getTime() + 24 * 60 * MIN);
  assert.deepEqual(plan(d, p.state, [item("a", { generation: "g2" })], tomorrow).dispatch.map((x) => x.item.id), ["a"]);
});

test("with quiet, a change acts once it stops moving: a burst is one act, an old change acts at once", () => {
  const d = def({ quiet: "15m" });
  const ago = (m) => new Date(NOW.getTime() - m * MIN).toISOString();
  let p = plan(d, null, [item("fresh", { changed_at: ago(5) }), item("old", { changed_at: ago(600) })], NOW);
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["old"]);
  assert.match(p.skipped.find((x) => x.id === "fresh").reason, /^settling: changed 5m ago, acts after 15m quiet/);
  assert.equal(p.state.items.fresh.status, "settling");
  // Another push: the clock starts again from it.
  const later = new Date(NOW.getTime() + 12 * MIN);
  p = plan(d, p.state, [item("fresh", { generation: "g2", changed_at: new Date(later.getTime() - 2 * MIN).toISOString() })], later);
  assert.deepEqual(p.dispatch, []);
  // Quiet for 15m: one act, on the last generation.
  const quiet = new Date(later.getTime() + 15 * MIN);
  p = plan(d, p.state, [item("fresh", { generation: "g2", changed_at: new Date(later.getTime() - 2 * MIN).toISOString() })], quiet);
  assert.deepEqual(p.dispatch.map((x) => [x.item.id, x.item.generation]), [["fresh", "g2"]]);
  // No changed_at: the quiet period counts from when the loop first saw the generation.
  const q = plan(d, null, [item("x")], NOW);
  assert.deepEqual(q.dispatch, []);
  assert.deepEqual(plan(d, q.state, [item("x")], new Date(NOW.getTime() + 15 * MIN)).dispatch.map((x) => x.item.id), ["x"]);
});

test("fill refuses a placeholder with no value", () => {
  assert.equal(fill("/review {id} --x {n}", { id: "o/r#1", n: 2 }), "/review o/r#1 --x 2");
  assert.throws(() => fill("{missing}", {}), /no value for \{missing\}/);
});

test("done is a file the act leaves, matched by glob and by field", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-loop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "projects/p/prs/PR-7/raw"), { recursive: true });
  fs.writeFileSync(path.join(root, "projects/p/prs/PR-7/raw/state.json"), JSON.stringify({ phase: "rendered", head: "abc" }));
  const d = { done: { file: "projects/*/prs/PR-{number}/raw/state.json", equals: { phase: "rendered", head: "{head}" } } };
  assert.deepEqual(globFiles(root, "projects/*/prs/PR-7/raw/state.json").length, 1);
  assert.ok(isDone(root, d, { number: 7, head: "abc" }));
  assert.ok(!isDone(root, d, { number: 7, head: "def" }), "a mark for another generation is not done");
  assert.ok(!isDone(root, d, { number: 8, head: "abc" }));
});

test("done.not refuses a mark that looks finished but is not the work", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-loop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "runs"), { recursive: true });
  const d = { done: { file: "runs/{number}.json", equals: { head: "{head}", phase: "rendered" }, not: { verdict: "PRELIMINARY" } } };
  fs.writeFileSync(path.join(root, "runs/1.json"), JSON.stringify({ head: "h", phase: "rendered", verdict: "PRELIMINARY" }));
  fs.writeFileSync(path.join(root, "runs/2.json"), JSON.stringify({ head: "h", phase: "rendered", verdict: "APPROVE" }));
  assert.ok(!isDone(root, d, { number: 1, head: "h" }), "a preliminary pass is not done");
  assert.ok(isDone(root, d, { number: 2, head: "h" }));
  assert.ok(validateDef({ ...RAW, done: { file: "x", not: "PRELIMINARY" } }, "example").errors.some((e) => e.includes("done.not")));
});

test("done.equals takes a list: a mark that moves on after the act stays done", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-loop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "runs"), { recursive: true });
  const d = { done: { file: "runs/{number}.json", equals: { head: "{head}", phase: ["rendered", "posted"] } } };
  fs.writeFileSync(path.join(root, "runs/1.json"), JSON.stringify({ head: "h", phase: "rendered" }));
  fs.writeFileSync(path.join(root, "runs/2.json"), JSON.stringify({ head: "h", phase: "posted" }));
  fs.writeFileSync(path.join(root, "runs/3.json"), JSON.stringify({ head: "h", phase: "drafting" }));
  assert.ok(isDone(root, d, { number: 1, head: "h" }));
  assert.ok(isDone(root, d, { number: 2, head: "h" }), "posted by hand before the loop settled is still done");
  assert.ok(!isDone(root, d, { number: 3, head: "h" }), "a value outside the list is not done");
  assert.ok(!isDone(root, { done: { ...d.done, equals: { head: ["{head}"], phase: "posted" } } }, { number: 2, head: "x" }), "list values are filled too");
  assert.ok(isDone(root, { done: { ...d.done, equals: { head: ["{head}"], phase: "posted" } } }, { number: 2, head: "h" }));
  assert.ok(validateDef({ ...RAW, done: { file: "x", equals: { phase: [] } } }, "example").errors.some((e) => e.includes("done.equals")), "an empty list matches nothing");
});

test("done.awaiting: a mark that is done but waits on the operator is held, not done, and not dispatched again", () => {
  const d = def({ done: { file: "out/{number}.json", equals: { gen: "{generation}" }, awaiting: { equals: { phase: "rendered" }, reason: "rendered {verdict} at {generation}, not posted" } } });
  assert.deepEqual(d.done.awaiting, { equals: { phase: "rendered" }, reason: "rendered {verdict} at {generation}, not posted", hold_kind: "you", check: null });
  const awaiting = () => ({ awaiting: "rendered APPROVE at g1, not posted", hold_kind: "you" });
  const p = plan(d, null, [item("a")], NOW, { doneAlready: awaiting });
  assert.equal(p.dispatch.length, 0, "an awaiting mark is never re-run");
  assert.equal(p.state.items.a.status, "held");
  assert.equal(p.state.items.a.reason, "rendered APPROVE at g1, not posted");
  assert.equal(p.state.items.a.hold_kind, "you");
  assert.deepEqual(p.notices.map((n) => [n.kind, n.hold_kind, n.text]), [["hold", "you", "rendered APPROVE at g1, not posted"]]);
  // The next pass, still awaiting: no second announcement.
  const again = plan(d, p.state, [item("a")], NOW, { doneAlready: awaiting });
  assert.equal(again.dispatch.length, 0);
  assert.deepEqual(again.notices, []);
  // Posted: the mark now matches equals and not awaiting, so the item is done.
  const posted = plan(d, again.state, [item("a")], NOW, { doneAlready: () => true });
  assert.equal(posted.state.items.a.status, "done");
  assert.equal(posted.state.items.a.awaiting ?? null, null);
});

test("done.awaiting re-checks an item recorded done, so a run that only rendered resurfaces; a done item whose mark is gone stays done", () => {
  const d = def({ done: { file: "out/{number}.json", equals: { gen: "{generation}" }, awaiting: { equals: { phase: "rendered" } } } });
  const prev = plan(d, null, [item("a"), item("b")], NOW, { doneAlready: () => true }).state;
  assert.equal(prev.items.a.status, "done");
  const p = plan(d, prev, [item("a"), item("b")], NOW, { doneAlready: (it) => (it.id === "a" ? { awaiting: "the act finished; its result waits on you", hold_kind: "you" } : false) });
  assert.equal(p.state.items.a.status, "held");
  assert.equal(p.state.items.b.status, "done", "a mark that cannot be read is not new work");
  assert.equal(p.dispatch.length, 0);
});

test("done.awaiting is checked: equals must be a non-empty object, reason and hold_kind strings", () => {
  const bad = (awaiting) => validateDef({ ...RAW, done: { file: "x", awaiting } }, "example").errors.some((e) => e.includes("done.awaiting"));
  assert.ok(bad({}));
  assert.ok(bad({ equals: {} }));
  assert.ok(bad({ equals: { phase: "rendered" }, reason: 3 }));
  assert.ok(bad({ equals: { phase: "rendered" }, hold_kind: "" }));
  assert.ok(!bad({ equals: { phase: ["rendered"] }, reason: "r", hold_kind: "you" }));
  assert.equal(def().done.awaiting, null, "off unless named");
});

test("awaitingFor fills the reason from the mark and the item; a mark outside awaiting.equals is plain done", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-loop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "runs"), { recursive: true });
  const d = { done: { file: "runs/{number}.json", equals: { head: "{head}", phase: ["rendered", "posted"] }, not: {}, awaiting: { equals: { phase: "rendered" }, reason: "rendered {verdict} at {head}, not posted", hold_kind: "you" } } };
  fs.writeFileSync(path.join(root, "runs/1.json"), JSON.stringify({ head: "h", phase: "rendered", verdict: "APPROVE" }));
  fs.writeFileSync(path.join(root, "runs/2.json"), JSON.stringify({ head: "h", phase: "posted", verdict: "APPROVE" }));
  assert.deepEqual(awaitingFor(root, d, { number: 1, head: "h" }), { awaiting: "rendered APPROVE at h, not posted", hold_kind: "you" });
  assert.equal(awaitingFor(root, d, { number: 2, head: "h" }), null);
  assert.equal(awaitingFor(root, d, { number: 3, head: "h" }), null, "no mark, nothing awaits");
  const plain = { done: { ...d.done, awaiting: { equals: { phase: "rendered" }, reason: null, hold_kind: "you" } } };
  assert.match(awaitingFor(root, plain, { number: 1, head: "h" }).awaiting, /waits on you/);
});

test("a request for an item whose result awaits the operator is not settled until it is posted", async (t) => {
  const root = loopTree(t, {
    request: ["node", "-e", "0", "{ref}"],
    done: { file: "out/{number}.json", equals: { gen: "{generation}", phase: ["rendered", "posted"] }, awaiting: { equals: { phase: "rendered" } } },
  });
  fs.mkdirSync(path.join(root, "out"), { recursive: true });
  fs.writeFileSync(path.join(root, "out/5.json"), JSON.stringify({ gen: "g1", phase: "rendered" }));
  addRequest(root, "example", "o/r#5");
  const one = async () => [item("o/r#5", { number: 5 })];
  await tick(root, "example", { discover: one, discoverOne: one });
  let s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.items["o/r#5"].status, "held");
  assert.equal(readRequests(root, "example").length, 1, "the request stands while the result waits");
  fs.writeFileSync(path.join(root, "out/5.json"), JSON.stringify({ gen: "g1", phase: "posted" }));
  await tick(root, "example", { discover: one, discoverOne: one });
  s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.items["o/r#5"].status, "done");
  assert.equal(readRequests(root, "example").length, 0, "settled once posted");
});

test("discover output is one JSON array or one object per line", () => {
  assert.deepEqual(parseItems('[{"id":"a"}]'), [{ id: "a" }]);
  assert.deepEqual(parseItems('{"id":"a"}\n{"id":"b"}\n'), [{ id: "a" }, { id: "b" }]);
  assert.deepEqual(parseItems(""), []);
});

function loopTree(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-loop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "loops"));
  fs.writeFileSync(path.join(root, "loops/example.json"), JSON.stringify({ ...RAW, hours: undefined, ...over }));
  return root;
}

/** Runs one tick and waits until every act it started has settled. */
async function tickAndSettle(root, found) {
  let left;
  let done;
  const settled = new Promise((r) => (done = r));
  const p = await tick(root, "example", {
    discover: async () => found,
    onSettled: () => {
      if (--left === 0) done();
    },
  });
  left = p.dispatch.length;
  if (left) await settled;
  return p;
}

const events = (root) =>
  fs
    .readFileSync(path.join(root, "loops/example/events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

test("a tick runs the act, and an act that leaves its mark is done", async (t) => {
  const write = "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/'+process.argv[1]+'.json',JSON.stringify({gen:process.argv[2]}))";
  const root = loopTree(t, { act: { cmd: ["node", "-e", write, "{number}", "{generation}"], timeout: "1m" } });
  await tickAndSettle(root, [item("o/r#5", { number: 5 })]);
  const s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.items["o/r#5"].status, "done");
  assert.match(s.items["o/r#5"].session, /^[0-9a-f-]{36}$/, "every act gets its own session id");
  assert.deepEqual(events(root).map((e) => e.event), ["dispatch", "tick", "done"]);
  // The next pass, same generation: nothing to do.
  const again = await tick(root, "example", { discover: async () => [item("o/r#5", { number: 5 })] });
  assert.equal(again.dispatch.length, 0);
});

test("a leading ~/ in act.env is the home directory, so a loop file needs no absolute home path", async (t) => {
  const write = "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/'+process.argv[1]+'.json',JSON.stringify({tmp:process.env.GOTMPDIR,mid:process.env.MID,plain:process.env.PLAIN}))";
  const root = loopTree(t, { act: { cmd: ["node", "-e", write, "{number}"], timeout: "1m", env: { GOTMPDIR: "~/.cache/gotmp", MID: "a~/b", PLAIN: "x" } } });
  await tickAndSettle(root, [item("o/r#5", { number: 5 })]);
  const got = JSON.parse(fs.readFileSync(path.join(root, "out/5.json"), "utf8"));
  assert.equal(got.tmp, path.join(os.homedir(), ".cache/gotmp"));
  assert.equal(got.mid, "a~/b", "only a leading ~/ expands");
  assert.equal(got.plain, "x");
});

test("an act that leaves no mark fails, backs off, and is deadlettered after its attempts", async (t) => {
  const root = loopTree(t, { caps: { per_day: 10, concurrent: 2, attempts: 2 }, act: { cmd: ["node", "-e", "process.exit(3)"], timeout: "1m" } });
  await tickAndSettle(root, [item("a", { number: 1 })]);
  let s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.items.a.status, "failed");
  assert.equal(s.items.a.reason, "exited 3");
  const wait = Date.parse(s.items.a.next_at) - Date.now();
  assert.ok(wait > BACKOFF_BASE - MIN && wait <= BACKOFF_BASE, "the first retry waits the base backoff");
  // Pretend the backoff passed.
  s.items.a.next_at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(root, "loops/example/state.json"), JSON.stringify(s));
  await tickAndSettle(root, [item("a", { number: 1 })]);
  s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.items.a.status, "deadletter");
  assert.deepEqual(events(root).filter((e) => e.event !== "tick").map((e) => e.event), ["dispatch", "failed", "dispatch", "deadletter"]);
});

test("notify.outcomes names act outcomes to notify on: a deadletter (and, if named, a failure) reaches the notify command", async (t) => {
  const out = path.join(os.tmpdir(), `hud-notify-dl-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(out, { force: true }));
  const root = loopTree(t, {
    caps: { per_day: 10, concurrent: 2, attempts: 1 },
    act: { cmd: ["node", "-e", "process.exit(3)"], timeout: "1m" },
    notify: { cmd: ["sh", "-c", 'printf "%s|%s|%s\\n" "$0" "$1" "$2" >> ' + out, "{id}", "{kind}", "{text}"], outcomes: ["deadletter"] },
  });
  await tickAndSettle(root, [item("o/r#1", { number: 1, title: "one" })]);
  for (let i = 0; i < 50 && !hasLine(out); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(out, "utf8"), "o/r#1|deadletter|gave up after 1 attempt(s): exited 3\n");
});

test("a failure notifies only when named, and outcomes alone is a valid notify", async (t) => {
  assert.deepEqual(validateDef({ ...RAW, notify: { cmd: ["x"], outcomes: ["deadletter", "failed"] } }, "example").errors, []);
  assert.ok(validateDef({ ...RAW, notify: { cmd: ["x"], outcomes: ["done"] } }, "example").errors.some((e) => e.includes("notify.outcomes")));
  const out = path.join(os.tmpdir(), `hud-notify-fail-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(out, { force: true }));
  const root = loopTree(t, {
    caps: { per_day: 10, concurrent: 2, attempts: 2 },
    act: { cmd: ["node", "-e", "process.exit(3)"], timeout: "1m" },
    notify: { cmd: ["sh", "-c", 'printf "%s|%s\\n" "$0" "$1" >> ' + out, "{id}", "{kind}"], outcomes: ["deadletter"] },
  });
  await tickAndSettle(root, [item("a", { number: 1 })]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fs.existsSync(out), false, "a first failure with a retry left is not news unless failed is named");
});

test("with done.stores, a done mark in another machine's synced tree counts, and says where", async (t) => {
  const root = loopTree(t, { done: { file: "out/{number}.json", equals: { gen: "{generation}" }, stores: true } });
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "hud-loop-other-"));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(other, "out"));
  fs.writeFileSync(path.join(other, "out/5.json"), JSON.stringify({ gen: "g1" }));
  fs.writeFileSync(path.join(root, "hud.toml"), `[read.laptop]\npath = "${other}"\n`);
  const p = await tick(root, "example", { dryRun: true, discover: async () => [item("o/r#5", { number: 5 }), item("o/r#6", { number: 6 })] });
  assert.deepEqual(p.dispatch.map((d) => d.item.id), ["o/r#6"]);
  assert.equal(p.skipped.find((x) => x.id === "o/r#5").reason, "done at this generation, on laptop");
  // Without done.stores, the other tree is not looked at.
  fs.writeFileSync(path.join(root, "loops/example.json"), JSON.stringify({ ...RAW, hours: undefined }));
  const q = await tick(root, "example", { dryRun: true, discover: async () => [item("o/r#5", { number: 5 })] });
  assert.deepEqual(q.dispatch.map((d) => d.item.id), ["o/r#5"]);
});

test("a pass saves what it settled before discovering, so a slow or failed discover loses nothing", async (t) => {
  const root = loopTree(t);
  fs.mkdirSync(path.join(root, "loops/example"), { recursive: true });
  const state = emptyState("example");
  state.items.gone = { generation: "g1", status: "running", pid: 2 ** 22 + 12345, attempts: 0 };
  fs.writeFileSync(path.join(root, "loops/example/state.json"), JSON.stringify(state));
  await assert.rejects(tick(root, "example", { discover: async () => { throw new Error("offline"); } }), /offline/);
  const s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.items.gone.status, "failed", "the dead act was settled and saved");
  assert.equal(s.items.gone.reason, "the act's process is gone");
});

test("reap trusts a pid only on the machine and boot that recorded it, and only within the act's timeout", (t) => {
  const root = loopTree(t);
  const { def } = validateDef({ ...RAW, act: { ...RAW.act, timeout: "60m" } }, "example");
  const now = Date.parse("2026-12-08T12:00:00Z");
  const started = (mins) => new Date(now - mins * 60_000).toISOString();
  const state = emptyState("example");
  state.items = {
    here: { generation: "g", status: "running", pid: 10, machine: "m1", started: started(5), attempts: 0 },
    restored: { generation: "g", status: "running", pid: 10, machine: "m0", started: started(5), attempts: 0 },
    overdue: { generation: "g", status: "running", pid: 10, machine: "m1", started: started(61), attempts: 0 },
    legacy: { generation: "g", status: "running", pid: 10, started: started(5), attempts: 0 },
    gone: { generation: "g", status: "running", pid: 11, machine: "m1", started: started(5), attempts: 0 },
  };
  // Every pid but 11 answers, as a reused pid would.
  reap(root, def, state, { now, machine: "m1", isAlive: (pid) => pid !== 11 });
  assert.equal(state.items.here.status, "running", "this machine's live act is waited on");
  assert.equal(state.items.legacy.status, "running", "a record from before machines were kept keeps the old rule");
  assert.equal(state.items.restored.status, "failed");
  assert.equal(state.items.restored.reason, "the act ran on another machine or before a reboot");
  assert.equal(state.items.restored.machine, undefined, "settling clears the machine with the pid");
  assert.equal(state.items.overdue.status, "failed");
  assert.equal(state.items.overdue.reason, "the act outlived its 60m timeout");
  assert.equal(state.items.gone.reason, "the act's process is gone");
  assert.ok(machineId().startsWith(os.hostname()));
});

test("the loop's vars fill the act, and a lane's vars override them for its items", async (t) => {
  const write = "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/'+process.argv[1]+'.json',JSON.stringify({gen:process.argv[2],mode:process.argv[3]}))";
  const root = loopTree(t, {
    vars: { mode: "--default" },
    lanes: [{ name: "deep", vars: { mode: "--deep" }, match: { repos: ["o/deep"] } }],
    caps: { per_day: 10, concurrent: 5, attempts: 2 },
    act: { cmd: ["node", "-e", write, "{number}", "{generation}", "{mode}"], timeout: "1m" },
  });
  await tickAndSettle(root, [item("o/deep#1", { number: 1, repo: "o/deep" }), item("o/r#2", { number: 2, repo: "o/r" })]);
  const mode = (n) => JSON.parse(fs.readFileSync(path.join(root, `out/${n}.json`), "utf8")).mode;
  assert.equal(mode(1), "--deep", "the lane's value");
  assert.equal(mode(2), "--default", "the loop's default");
  assert.ok(validateDef({ ...RAW, vars: { mode: 1 } }, "example").errors.some((e) => e.includes("vars must map")));
  assert.ok(validateDef({ ...RAW, lanes: [{ name: "x", vars: [] }] }, "example").errors.some((e) => e.includes("lanes[0].vars")));
});

test("--dry-run writes nothing and starts nothing", async (t) => {
  const root = loopTree(t);
  const p = await tick(root, "example", { dryRun: true, discover: async () => [item("a", { number: 1 })] });
  assert.equal(p.dispatch.length, 1);
  assert.ok(!fs.existsSync(path.join(root, "loops/example")), "no state, no events");
});

test("status rows carry what the card shows, and the card shape reads them", async (t) => {
  const root = loopTree(t, { act: { cmd: ["node", "-e", "0"], timeout: "1m" } });
  await tickAndSettle(root, [item("a", { number: 1, title: "A thing", url: "https://example.invalid/a" }), item("b", { skip: "draft" })]);
  const r = rows(root);
  assert.deepEqual(r.map((x) => [x.id, x.status]).sort(), [["a", "failed"], ["b", "skipped"]]);
  const items = r.map((x) => shape.normalize(x)).filter(Boolean).sort(shape.compare);
  assert.deepEqual(items.map((i) => i.id), ["a", "b"], "failures sort above skips");
  assert.deepEqual(items.filter((i) => shape.inScope(i, "open")).map((i) => i.id), ["a"]);
  assert.equal(shape.normalize({ id: "x" }), null, "a row with no loop is not a row");
  assert.deepEqual(shape.COLUMNS, ["lane", "status", "title", "why"]);
});

test("--stores reads loops from read-only stores too, each row naming its store", async (t) => {
  const here = loopTree(t, { act: { cmd: ["node", "-e", "0"], timeout: "1m" } });
  const other = loopTree(t, { act: { cmd: ["node", "-e", "0"], timeout: "1m" } });
  await tickAndSettle(other, [item("o/r#1", { number: 1, title: "elsewhere" })]);
  const listStores = () => [{ name: "workstation", path: other }];
  assert.deepEqual(rows(here), [], "this tree's loop has done nothing");
  const r = rows(here, undefined, { stores: true, listStores });
  assert.deepEqual(r.map((x) => [x.loop, x.store, x.id]), [["example", "workstation", "o/r#1"]]);
  assert.equal(shape.normalize(r[0]).loop, "example (workstation)", "the card says which machine");
  assert.deepEqual(treesFor(here).map((x) => x.store), [null], "without --stores, only this tree");
});

// ------------------------------------------------------------ github-prs

const pr = (over = {}) => ({
  url: "https://github.com/o/r/pull/9",
  number: 9,
  title: "fix(x): a thing (ABC-12)",
  body: "",
  isDraft: false,
  createdAt: "2026-06-01T00:00:00Z",
  additions: 10,
  deletions: 2,
  headRefOid: "h1",
  headRefName: "abc-13-branch",
  author: { login: "pat", __typename: "User" },
  repository: { nameWithOwner: "o/r" },
  files: { nodes: [{ path: "svc/a/x.go" }] },
  reviews: { nodes: [] },
  comments: { nodes: [] },
  reviewThreads: { nodes: [] },
  ...over,
});
const opts = { skipReviewedAtHead: true, botMaxLines: 100 };

test("a pull request becomes an item: id, head generation, paths, tickets from title and branch", () => {
  const it = toItem(pr(), "me", 2, opts);
  assert.equal(it.id, "o/r#9");
  assert.equal(it.generation, "h1", "the generation is the head alone");
  assert.equal(it.attention, undefined);
  assert.deepEqual(it.paths, ["svc/a/x.go"]);
  assert.deepEqual(it.tickets, ["ABC-12"], "a lowercase branch name is not a ticket");
  assert.equal(it.weight, 2);
  assert.equal(it.skip, undefined);
});

test("a pull request item carries when it was opened, for the oldest budget", () => {
  assert.equal(toItem(pr({ createdAt: "2026-01-02T03:04:05Z" }), "me", 0, opts).created_at, "2026-01-02T03:04:05Z");
});

test("replies from people since your last review are attention, never a new generation; bots and you do not count", () => {
  const reviews = { nodes: [{ author: { login: "me" }, state: "COMMENTED", submittedAt: "2026-06-02T00:00:00Z", commit: { oid: "h1" } }] };
  const reviewThreads = {
    nodes: [
      {
        comments: {
          nodes: [
            { author: { login: "pat" }, createdAt: "2026-06-03T00:00:00Z" },
            { author: { login: "me" }, createdAt: "2026-06-03T01:00:00Z" },
            { author: { login: "ci[bot]", __typename: "Bot" }, createdAt: "2026-06-03T02:00:00Z" },
            { author: { login: "pat" }, createdAt: "2026-06-01T00:00:00Z" },
          ],
        },
      },
    ],
  };
  const it = toItem(pr({ reviews, reviewThreads }), "me", 0, opts);
  assert.equal(it.generation, "h1");
  assert.equal(it.replies, 1);
  assert.equal(it.attention, "1 reply since your last review");
  assert.equal(toItem(pr({ reviews, reviewThreads }), "me", 0, opts).waiting_since, "2026-06-02T00:00:00Z");
});

test("drafts, your own, reviewed-at-head and large bot pull requests are skipped with a reason", () => {
  assert.equal(toItem(pr({ isDraft: true }), "me", 0, opts).skip, "draft");
  assert.equal(toItem(pr({ author: { login: "me" } }), "me", 0, opts).skip, "your own pull request");
  const approved = { nodes: [{ author: { login: "sam" }, state: "APPROVED", submittedAt: "2026-06-02T00:00:00Z", commit: { oid: "h1" } }] };
  assert.equal(toItem(pr({ reviews: approved }), "me", 0, opts).skip, "reviewed at this head by sam");
  const stale = { nodes: [{ ...approved.nodes[0], commit: { oid: "h0" } }] };
  assert.equal(toItem(pr({ reviews: stale }), "me", 0, opts).skip, undefined, "an approval of an older head does not count");
  assert.match(toItem(pr({ author: { login: "dep[bot]", __typename: "Bot" }, additions: 500 }), "me", 0, opts).skip, /bot's pull request over 100/);
});

test("a head you already reviewed waits for a push; a reply only raises attention", () => {
  const mine = { nodes: [{ author: { login: "me" }, state: "APPROVED", submittedAt: "2026-06-02T00:00:00Z", commit: { oid: "h1" } }] };
  assert.equal(toItem(pr({ reviews: mine }), "me", 0, opts).skip, "you reviewed this head");
  const reply = { nodes: [{ author: { login: "pat" }, createdAt: "2026-06-03T00:00:00Z" }] };
  const replied = toItem(pr({ reviews: mine, comments: reply }), "me", 0, opts);
  assert.equal(replied.skip, "you reviewed this head", "a reply is not new work");
  assert.equal(replied.attention, "1 reply since your last review");
  assert.equal(toItem(pr({ reviews: mine, headRefOid: "h2" }), "me", 0, opts).skip, undefined, "a push is new work");
});

test("reviewed at this head by someone else: held while it still waits on you or your team, else skipped", () => {
  const approved = { nodes: [{ author: { login: "sam" }, state: "APPROVED", submittedAt: "2026-06-02T00:00:00Z", commit: { oid: "h1" } }] };
  const team = { nodes: [{ requestedReviewer: { combinedSlug: "org/owners" } }] };
  const me = { nodes: [{ requestedReviewer: { login: "me" } }] };
  const t = { ...opts, teams: ["org/owners"] };
  assert.equal(toItem(pr({ reviews: approved, reviewRequests: team }), "me", 0, t).hold, "sam approved at this head; still waiting on org/owners");
  assert.equal(toItem(pr({ reviews: approved, reviewRequests: me }), "me", 0, t).hold, "sam approved at this head; still waiting on you");
  assert.equal(toItem(pr({ reviews: approved, reviewRequests: me }), "me", 0, t).hold_kind, "you");
  assert.equal(toItem(pr({ reviews: approved, reviewRequests: team }), "me", 0, t).hold_kind, "team");
  const other = toItem(pr({ reviews: approved, reviewRequests: { nodes: [{ requestedReviewer: { combinedSlug: "org/else" } }] } }), "me", 0, t);
  assert.equal(other.hold, undefined, "a team you did not name is not you");
  assert.equal(other.skip, "reviewed at this head by sam");
  assert.equal(toItem(pr({ reviewRequests: team }), "me", 0, t).hold, undefined, "nobody reviewed this head: a normal review");
  assert.deepEqual(parseArgs(["--query", "q", "--team", "Org/Owners"]).opts.teams, ["org/owners"]);
});

test("a requested pull request is not held or skipped because someone else reviewed its head", () => {
  const approved = { nodes: [{ author: { login: "sam" }, state: "APPROVED", submittedAt: "2026-06-02T00:00:00Z", commit: { oid: "h1" } }] };
  const me = { nodes: [{ requestedReviewer: { login: "me" } }] };
  const asked = { ...opts, requested: true, skipReviewedAtHead: true };
  const held = toItem(pr({ reviews: approved, reviewRequests: me }), "me", 0, asked);
  assert.equal(held.hold, undefined, "a request is the operator asking: no hold");
  assert.equal(held.skip, undefined);
  const team = { nodes: [{ requestedReviewer: { combinedSlug: "org/owners" } }] };
  const teamHeld = toItem(pr({ reviews: approved, reviewRequests: team }), "me", 0, { ...asked, teams: ["org/owners"] });
  assert.equal(teamHeld.hold, undefined, "nor when it waits on one of the operator's teams");
  assert.equal(teamHeld.skip, undefined);
  assert.equal(toItem(pr({ reviews: approved, reviewRequests: team }), "me", 0, { ...opts, teams: ["org/owners"] }).hold, "sam approved at this head; still waiting on org/owners", "unrequested, the team hold still applies");
  assert.equal(toItem(pr({ reviews: approved }), "me", 0, asked).skip, undefined, "and never a skip that would settle the request silently");
  assert.equal(toItem(pr({ isDraft: true }), "me", 0, asked).skip, "draft", "other skips still apply");
  assert.equal(parseArgs(["--pr", "o/r#1", "--requested"]).opts.requested, true);
  assert.equal(parseArgs(["--pr", "o/r#1"], { HUD_LOOP_REQUEST: "1" }).opts.requested, true, "the loop marks its request runs");
  assert.equal(parseArgs(["--pr", "o/r#1"], {}).opts.requested, false);
});

test("a held item is visible and announced, never dispatched, and released when the hold lifts", () => {
  const d = def();
  let p = plan(d, null, [item("a", { hold: "sam approved; still waiting on you" })], NOW);
  assert.deepEqual(p.dispatch, []);
  assert.equal(p.state.items.a.status, "held");
  assert.deepEqual(p.notices.map((n) => n.text), ["sam approved; still waiting on you"]);
  assert.equal(p.skipped[0].reason, "held: sam approved; still waiting on you");
  p = plan(d, p.state, [item("a")], NOW);
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["a"], "the hold lifted: back to work");
  assert.ok(shape.inScope(shape.normalize({ loop: "x", id: "a", status: "held" }), "open"), "held shows on the open card");
});

test("--group tags each item with the named teams its author is in", async () => {
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (x) => out.push(x);
  try {
    await (await import("../loops/github-prs.mjs")).main(["--query", "q", "--group", "Org/Owners"], {
      search: async () => ({ viewer: { login: "me" }, search: { nodes: [pr(), pr({ number: 10, url: "https://github.com/o/r/pull/10", author: { login: "sam" } })] } }),
      members: async (g) => (g === "org/owners" ? ["pat"] : []),
      quota: async () => null,
    });
  } finally {
    process.stdout.write = write;
  }
  const items = JSON.parse(out.join(""));
  assert.deepEqual(items.map((i) => [i.id, i.groups]), [["o/r#9", ["org/owners"]], ["o/r#10", []]]);
});

test("a pass that would start below the GraphQL reserve fails before any search, naming the reset; 0 turns the check off, and an unknown budget does not stop it", async () => {
  const prs = await import("../loops/github-prs.mjs");
  let searched = 0;
  const deps = (q) => ({ search: async () => (searched++, { viewer: { login: "me" }, search: { nodes: [] } }), members: async () => [], quota: async () => q });
  const low = { remaining: 120, limit: 5000, reset: Date.parse("2026-06-01T13:00:00Z") / 1000 };
  await assert.rejects(prs.main(["--query", "q"], deps(low)), /GraphQL budget low: 120 of 5000 left until 13:00 UTC.*--graphql-reserve 500/);
  assert.equal(searched, 0, "nothing spent");
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (x) => out.push(x);
  try {
    await prs.main(["--query", "q", "--graphql-reserve", "100"], deps(low));
    await prs.main(["--query", "q", "--graphql-reserve", "0"], deps({ remaining: 0, limit: 5000 }));
    await prs.main(["--query", "q"], { ...deps(null), quota: async () => { throw new Error("offline"); } });
  } finally {
    process.stdout.write = write;
  }
  assert.equal(searched, 3);
  assert.throws(() => prs.parseArgs(["--query", "q", "--graphql-reserve", "-1"]), /whole number/);
});

test("a search reads every page, not just the first 50, up to a ceiling", async () => {
  const pages = { null: { n: [1, 2], next: "c1" }, c1: { n: [3], next: "c2" }, c2: { n: [4], next: null } };
  const asked = [];
  const out = await searchAll("q", {
    page: async (after) => {
      asked.push(after);
      const p = pages[after];
      return { viewer: { login: "me" }, search: { nodes: p.n.map((number) => ({ number })), pageInfo: { hasNextPage: !!p.next, endCursor: p.next } } };
    },
  });
  assert.deepEqual(asked, [null, "c1", "c2"]);
  assert.deepEqual(out.search.nodes.map((x) => x.number), [1, 2, 3, 4]);
  assert.equal(out.viewer.login, "me");
  let calls = 0;
  const capped = await searchAll("q", {
    page: async () => {
      calls++;
      return { search: { nodes: Array.from({ length: 50 }, (_, i) => ({ number: i })), pageInfo: { hasNextPage: true, endCursor: "x" } } };
    },
  });
  assert.equal(capped.search.nodes.length, MAX_RESULTS, "stops at the ceiling");
  assert.equal(calls, MAX_RESULTS / 50, "the ceiling counts results, not pages");
});

test("results from several queries merge by id and keep the heaviest weight", () => {
  const data = (w) => ({ data: { viewer: { login: "me" }, search: { nodes: [pr()] } }, weight: w });
  const out = merge([data(1), data(3), data(2)], opts);
  assert.equal(out.length, 1);
  assert.equal(out[0].weight, 3);
  assert.deepEqual(parseArgs(["--query", "a", "--weight", "2", "--query", "b"]).queries, [{ q: "a", weight: 2 }, { q: "b", weight: 0 }]);
  assert.throws(() => parseArgs(["--weight", "1"]), /comes after/);
  assert.deepEqual(parseArgs(["--pr", "o/r#9", "--weight", "1"]).queries, [{ pr: "o/r#9", weight: 1 }]);
  assert.throws(() => parseArgs(["--pr", "o/r/9"]), /owner\/repo#N/);
});

// ---- github-prs --ci: a head that is not green waits, and the hold lifts once it is.

const run = (name, status, conclusion) => ({ __typename: "CheckRun", name, status, conclusion });
const ctx = (context, state) => ({ __typename: "StatusContext", context, state });

test("ciHold: failing checks first, then running ones; review-gated checks never count", () => {
  assert.equal(ciHold([run("go-test", "COMPLETED", "SUCCESS"), ctx("lint", "SUCCESS")]), null);
  assert.match(ciHold([run("go-test", "COMPLETED", "FAILURE"), run("e2e", "IN_PROGRESS", null)]), /^checks failing: go-test; reviewed once green$/);
  assert.equal(ciHold([run("go-test", "QUEUED", null), ctx("lint", "PENDING")]), "2 checks still running; reviewed once green");
  assert.equal(ciHold([run("codeowners-gate", "IN_PROGRESS", null), run("approved", "COMPLETED", "FAILURE"), run("go-test", "COMPLETED", "NEUTRAL")]), null, "they wait on the review itself");
  assert.match(ciHold([1, 2, 3, 4, 5].map((n) => run(`c${n}`, "COMPLETED", "FAILURE"))), /c1, c2, c3 and 2 more/);
  assert.equal(ciHold([run("custom-gate", "IN_PROGRESS", null)], /custom-gate/), null, "--review-gated sets the names");
});

test("holdForCi: only actionable items that are not green are asked about, and only with --ci", async () => {
  const asked = [];
  const checks = async (item) => {
    asked.push(item.id);
    return item.id === "red" ? [run("go-test", "COMPLETED", "FAILURE")] : [run("codeowners-gate", "IN_PROGRESS", null)];
  };
  const items = () => [
    { id: "green", checks: "SUCCESS" },
    { id: "none", checks: null },
    { id: "red", checks: "FAILURE" },
    { id: "gated", checks: "PENDING" },
    { id: "skipped", checks: "FAILURE", skip: "draft" },
    { id: "held", checks: "FAILURE", hold: "waiting on you" },
  ];
  const out = await holdForCi(items(), { ci: true, reviewGated: /codeowners/ }, checks);
  assert.deepEqual(asked, ["red", "gated"]);
  assert.match(out.find((i) => i.id === "red").hold, /checks failing: go-test/);
  assert.equal(out.find((i) => i.id === "red").hold_kind, "ci");
  assert.equal(out.find((i) => i.id === "gated").hold, undefined, "only the review gate is pending");
  assert.equal(out.find((i) => i.id === "held").hold, "waiting on you", "an earlier hold keeps its reason");
  asked.length = 0;
  await holdForCi(items(), { ci: false }, checks);
  assert.deepEqual(asked, [], "without --ci nothing is asked");
});

test("github-prs: --ci and --review-gated parse; an item carries its rollup state", () => {
  const { opts } = parseArgs(["--query", "q", "--ci", "--review-gated", "gatekeeper"]);
  assert.equal(opts.ci, true);
  assert.ok(opts.reviewGated.test("GateKeeper"));
  assert.equal(parseArgs(["--query", "q"]).opts.ci, false);
  const pr = { url: "u", number: 1, repository: { nameWithOwner: "o/r" }, headRefOid: "h", commits: { nodes: [{ commit: { committedDate: "d", statusCheckRollup: { state: "FAILURE" } } }] } };
  assert.equal(toItem(pr, "me", 0, {}).checks, "FAILURE");
});

test("lane vars: every lane an item matches contributes; the owning lane wins, then the earlier lane", () => {
  const { def } = validateDef({
    ...RAW,
    lanes: [
      { name: "team", match: { authors: ["ann"] } },
      { name: "area", vars: { mode: "--deep", budget: "30" }, match: { paths: ["svc/core/"] } },
      { name: "slow", vars: { mode: "--light" }, match: { paths: ["svc/"] } },
    ],
  }, "example");
  const item = { id: "o/r#1", author: "ann", paths: ["svc/core/a.go"] };
  assert.deepEqual(lanesMatching(item, def.lanes), ["team", "area", "slow"]);
  assert.equal(laneOf(item, def.lanes), "team");
  assert.deepEqual(laneVarsFor(item, "team", def.lanes), { mode: "--deep", budget: "30" }, "the earlier matching lane beats a later one");
  assert.deepEqual(laneVarsFor(item, "slow", { ...def }.lanes), { mode: "--light", budget: "30" }, "the owning lane wins its own keys");
  assert.deepEqual(laneVarsFor({ id: "o/r#2", author: "ann", paths: ["docs/x.md"] }, "team", def.lanes), {}, "no other lane matched");
});

// ---- requests: an item asked for by hand goes through the loop's own path.

test("a request is found through the one-item command and planned first, even outside every lane and outside hours", async (t) => {
  const root = loopTree(t, { other: "hold", hours: { days: [6], from: "09:00", to: "10:00" }, request: ["echo", "{ref}"] });
  addRequest(root, "example", "o/r#9");
  const p = await tick(root, "example", {
    dryRun: true,
    now: new Date("2026-01-05T12:00:00Z"), // a Monday: outside the Saturday hours
    discover: async () => [item("o/first#1", { paths: ["svc/a/x"] })],
    discoverOne: async (ref) => (ref === "o/r#9" ? [item("o/r#9", { paths: ["elsewhere/x"] })] : []),
  });
  assert.deepEqual(p.dispatch.map((d) => d.item.id), ["o/r#9"], "the requested item, though it is in no lane and it is outside hours");
  assert.ok(p.skipped.some((s) => s.id === "o/first#1" && s.reason === "outside hours"), "the rest still keep hours");
});

test("a request does not wait out the quiet window: the person asking says the push is done", async (t) => {
  const root = loopTree(t, { quiet: "15m", request: ["echo", "{ref}"] });
  addRequest(root, "example", "o/r#9", new Date("2026-01-05T11:59:00Z"));
  const now = new Date("2026-01-05T12:00:00Z");
  const fresh = item("o/r#9", { changed_at: "2026-01-05T11:58:00Z" });
  const p = await tick(root, "example", { dryRun: true, now, discover: async () => [fresh], discoverOne: async () => [fresh] });
  assert.deepEqual(p.dispatch.map((d) => d.item.id), ["o/r#9"]);
  const q = await tick(root, "example", { dryRun: true, now, discover: async () => [{ ...fresh, id: "o/r#10" }] });
  assert.match(q.skipped.find((s) => s.id === "o/r#10").reason, /settling/, "an item nobody asked for still waits");
});

test("a request stays pending while its item runs and settles when it is done, so a push mid-run does not spend it", async (t) => {
  const root = loopTree(t, { request: ["echo", "{ref}"], done: { file: "out/{id}.json" } });
  const now = new Date("2026-01-05T12:00:00Z");
  addRequest(root, "example", "o/r#9", now);
  const asked = item("o/r#9");
  await tick(root, "example", { now, discover: async () => [], discoverOne: async () => [asked] });
  assert.deepEqual(readRequests(root, "example", now).map((r) => r.ref), ["o/r#9"], "dispatched is not done");
  const later = new Date(now.getTime() + 60_000);
  const pushed = item("o/r#9", { generation: "g2" });
  await tick(root, "example", { now: later, discover: async () => [], discoverOne: async () => [pushed] });
  assert.deepEqual(readRequests(root, "example", later).map((r) => r.ref), ["o/r#9"], "a new head keeps the request, so the new generation is still asked for");
});

test("a request is settled when its item is done or gone; a lapsed one is dropped", async (t) => {
  const root = loopTree(t, { request: ["echo", "{ref}"], done: { file: "out/{id}.json" } });
  const now = new Date("2026-01-05T12:00:00Z");
  addRequest(root, "example", "o/r#gone", now);
  addRequest(root, "example", "o/r#old", new Date("2026-01-03T12:00:00Z"));
  await tick(root, "example", { now, discover: async () => [], discoverOne: async () => [] });
  assert.deepEqual(readRequests(root, "example", now), [], "the closed item's request settled, the two-day-old one lapsed");
});

test("the request command runs with HUD_LOOP_REQUEST=1, so discover knows the item was asked for", async (t) => {
  const cmd = ["sh", "-c", 'printf \'{"id":"%s","generation":"g","asked":"%s"}\\n\' "$0" "$HUD_LOOP_REQUEST"', "{ref}"];
  const root = loopTree(t, { request: cmd });
  addRequest(root, "example", "o/r#9");
  const p = await tick(root, "example", { dryRun: true, discover: async () => [] });
  const asked = p.state.items?.["o/r#9"] ?? null;
  assert.ok(p.dispatch.some((d) => d.item.id === "o/r#9" && d.item.asked === "1"), JSON.stringify({ dispatch: p.dispatch, asked }));
});

test("request must be a one-item command naming {ref}; `hud loop request` needs one", () => {
  assert.ok(validateDef({ ...RAW, request: ["echo", "no-ref"] }, "example").errors.some((e) => e.includes("{ref}")));
  assert.deepEqual(validateDef({ ...RAW, request: ["node", "x.mjs", "--pr", "{ref}"] }, "example").errors, []);
});

// ---- your blocking review at an older head

test("your changes-requested review at an older head is its own state: dispatched, never held or skipped, and announced", () => {
  const blocked = { nodes: [
    { author: { login: "me" }, state: "CHANGES_REQUESTED", submittedAt: "2026-06-02T00:00:00Z", commit: { oid: "h0" } },
    { author: { login: "sam" }, state: "APPROVED", submittedAt: "2026-06-03T00:00:00Z", commit: { oid: "h1" } },
  ] };
  const team = { nodes: [{ requestedReviewer: { combinedSlug: "org/owners" } }] };
  const it = toItem(pr({ reviews: blocked, reviewRequests: team }), "me", 0, { ...opts, teams: ["org/owners"] });
  assert.equal(it.skip, undefined, "not 'reviewed at this head by sam': your block is what holds the merge");
  assert.equal(it.hold, undefined, "not held: a check of your blockers is the work");
  assert.equal(it.blocking_stale, true);
  assert.equal(it.attention_kind, "blocking");
  assert.match(it.attention, /^your changes-requested review stands at h0; the head is now h1/);
});

test("a later review of yours supersedes the block, and a block at this head is just a reviewed head", () => {
  const superseded = { nodes: [
    { author: { login: "me" }, state: "CHANGES_REQUESTED", submittedAt: "2026-06-02T00:00:00Z", commit: { oid: "h0" } },
    { author: { login: "me" }, state: "APPROVED", submittedAt: "2026-06-04T00:00:00Z", commit: { oid: "h0" } },
  ] };
  assert.equal(toItem(pr({ reviews: superseded }), "me", 0, opts).blocking_stale, undefined);
  const atHead = { nodes: [{ author: { login: "me" }, state: "CHANGES_REQUESTED", submittedAt: "2026-06-02T00:00:00Z", commit: { oid: "h1" } }] };
  const it = toItem(pr({ reviews: atHead }), "me", 0, opts);
  assert.equal(it.skip, "you reviewed this head");
  assert.equal(it.blocking_stale, undefined);
});

test("an attention notice carries its kind, and notify can name attention kinds", async (t) => {
  const d = def();
  const p = plan(d, null, [item("a", { attention: "your changes-requested review stands at h0", attention_kind: "blocking" })], NOW);
  assert.deepEqual(p.notices.map((n) => [n.kind, n.attention_kind]), [["attention", "blocking"]]);
  const out = path.join(os.tmpdir(), `hud-notify-att-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(out, { force: true }));
  const root = loopTree(t, { notify: { cmd: ["sh", "-c", 'printf "%s|%s\\n" "$0" "$1" >> ' + out, "{id}", "{kind}"], attention_kinds: ["blocking"] } });
  const found = [
    item("o/r#1", { attention: "your changes-requested review stands at h0", attention_kind: "blocking" }),
    item("o/r#2", { attention: "3 replies since your last review" }),
  ];
  await tick(root, "example", { discover: async () => found });
  for (let i = 0; i < 50 && !hasLine(out); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(out, "utf8"), "o/r#1|blocking\n", "only the attention kind it names");
});

test("notify needs a command and at least one of hold_kinds or attention_kinds", () => {
  assert.deepEqual(validateDef({ ...RAW, notify: { cmd: ["x"], attention_kinds: ["blocking"] } }, "example").errors, []);
  assert.ok(validateDef({ ...RAW, notify: { cmd: ["x"] } }, "example").errors.some((e) => e.startsWith("notify")));
  assert.ok(validateDef({ ...RAW, notify: { cmd: ["x"], attention_kinds: "blocking" } }, "example").errors.some((e) => e.startsWith("notify")));
});

// ------------------------------------------------------------------ spend

const COST_ACT = (cost) => {
  const write = "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/'+process.argv[1]+'.json',JSON.stringify({gen:process.argv[2]}))";
  const tail = cost === undefined ? "console.log('done, no cost line')" : `console.log('working'); console.log(JSON.stringify({type:'result', usage:{total_cost_usd:${cost}}}))`;
  return { cmd: ["node", "-e", `${write};${tail}`, "{number}", "{generation}"], timeout: "1m", cost_field: "usage.total_cost_usd" };
};

test("act.cost_field must name a field", () => {
  assert.ok(validateDef({ ...RAW, act: { ...RAW.act, cost_field: 3 } }, "example").errors.some((e) => e.includes("act.cost_field")));
  assert.equal(def().act.cost_field, null, "no cost field unless asked for");
  assert.equal(def({ act: { ...RAW.act, cost_field: "total_cost_usd" } }).act.cost_field, "total_cost_usd");
});

test("lastJsonObject reads the last JSON object in a log, skipping lines that are not one", () => {
  assert.deepEqual(lastJsonObject('a\n{"x":1}\n{"x":2}\ntrailing words\n'), { x: 2 });
  assert.deepEqual(lastJsonObject('{\n  "x": 3\n}\n'), { x: 3 }, "a pretty-printed object alone");
  assert.equal(lastJsonObject("no json here\n[1,2]\n"), null);
});

test("an act that reports its cost: settle records cost_usd on the event and sums it for the day", async (t) => {
  const root = loopTree(t, { caps: { per_day: 10, concurrent: 5, attempts: 2 }, act: COST_ACT(0.25) });
  await tickAndSettle(root, [item("o/r#1", { number: 1 }), item("o/r#2", { number: 2 })]);
  const done = events(root).filter((e) => e.event === "done");
  assert.deepEqual(done.map((e) => e.cost_usd), [0.25, 0.25]);
  const s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.spend.usd, 0.5);
  assert.equal(s.spend.reported, 2);
  assert.equal(s.spend.unreported, 0);
  assert.equal(s.spend.day, localDay(new Date()));
  assert.equal(s.items["o/r#1"].cost_usd, 0.25);
});

test("an act that reports nothing is 'not reported', never zero", async (t) => {
  const root = loopTree(t, { act: COST_ACT(undefined) });
  await tickAndSettle(root, [item("o/r#1", { number: 1 })]);
  const done = events(root).find((e) => e.event === "done");
  assert.equal("cost_usd" in done, false);
  assert.equal(done.cost, "not reported");
  const s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.spend.usd, 0, "the sum of what was reported");
  assert.equal(s.spend.reported, 0, "and nothing was, which the page shows as not reported");
  assert.equal(s.spend.unreported, 1);
  assert.equal(s.items["o/r#1"].cost_usd, undefined);
});

test("without cost_field, settle neither reads the log nor keeps spend", async (t) => {
  const root = loopTree(t, { act: { ...COST_ACT(0.25), cost_field: undefined } });
  await tickAndSettle(root, [item("o/r#1", { number: 1 })]);
  const s = JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
  assert.equal(s.spend, undefined);
  assert.equal("cost" in events(root).find((e) => e.event === "done"), false);
});

test("a settle done by reap after a restart reads the same log for its cost; the day's sum starts over on a new day", (t) => {
  const root = loopTree(t);
  const { def: d } = validateDef({ ...RAW, act: { ...RAW.act, cost_field: "total_cost_usd" } }, "example");
  fs.mkdirSync(path.join(root, ".generated/loops/example"), { recursive: true });
  fs.writeFileSync(path.join(root, ".generated/loops/example/a.log"), 'started\n{"total_cost_usd": 1.5}\n');
  const state = emptyState("example");
  state.spend = { day: "2000-01-01", usd: 9, reported: 3, unreported: 0 };
  state.items = { a: { generation: "g", status: "running", pid: 11, machine: "m1", started: new Date().toISOString(), attempts: 0, log: ".generated/loops/example/a.log" } };
  reap(root, d, state, { machine: "m1", isAlive: () => false });
  assert.equal(state.items.a.cost_usd, 1.5);
  assert.deepEqual(state.spend, { day: localDay(new Date()), usd: 1.5, reported: 1, unreported: 0 });
  const ev = events(root).find((e) => e.event === "failed");
  assert.equal(ev.cost_usd, 1.5, "a failed act still spent");
});

// --------------------------------------------- the cross-loop guard is not stale

test("stillRunning: another loop's running record counts only while reap would still wait on it", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  const ago = (m) => new Date(now - m * 60_000).toISOString();
  const hour = 60 * 60_000;
  const opts = { now, machine: "m1", isAlive: (pid) => pid === 10 };
  assert.equal(stillRunning({ status: "running", pid: 10, machine: "m1", started: ago(5) }, hour, opts), true, "this machine, live pid, in time");
  assert.equal(stillRunning({ status: "running", pid: 11, machine: "m1", started: ago(5) }, hour, opts), false, "this machine, dead pid");
  assert.equal(stillRunning({ status: "running", pid: 10, machine: "m1", started: ago(61) }, hour, opts), false, "past the act's timeout");
  assert.equal(stillRunning({ status: "running", pid: 99, machine: "m0", started: ago(5) }, hour, opts), true, "another machine, within the timeout: its pid cannot be checked here");
  assert.equal(stillRunning({ status: "running", pid: 99, machine: "m0", started: ago(60 * 24 * 365) }, hour, opts), false, "another machine, a year ago");
  assert.equal(stillRunning({ status: "done" }, hour, opts), false);
});

test("tick: a stale running record in another loop does not block the item here", async (t) => {
  const root = loopTree(t);
  fs.writeFileSync(path.join(root, "loops/other.json"), JSON.stringify({ ...RAW, hours: undefined }));
  fs.mkdirSync(path.join(root, "loops/other"), { recursive: true });
  const yearAgo = new Date(Date.now() - 365 * 24 * 60 * 60_000).toISOString();
  const deadHere = { generation: "g1", status: "running", attempts: 0, pid: 2 ** 22 + 12345, machine: machineId(), started: new Date().toISOString() };
  const otherMachineOld = { generation: "g1", status: "running", attempts: 0, pid: 1, machine: "elsewhere/boot", started: yearAgo };
  const otherMachineNow = { generation: "g1", status: "running", attempts: 0, pid: 1, machine: "elsewhere/boot", started: new Date().toISOString() };
  fs.writeFileSync(path.join(root, "loops/other/state.json"), JSON.stringify({ ...emptyState("other"), items: { "o/r#1": deadHere, "o/r#2": otherMachineOld, "o/r#3": otherMachineNow } }));
  const p = await tick(root, "example", { dryRun: true, discover: async () => [item("o/r#1"), item("o/r#2"), item("o/r#3")], now: NOW });
  assert.deepEqual(p.dispatch.map((x) => x.item.id).sort(), ["o/r#1", "o/r#2"]);
  assert.match(p.skipped.find((s) => s.id === "o/r#3").reason, /running in loop other/);
});
