// Loop defaults (loops/_defaults.json) and `hud loop pending`: one feed every
// loop shares, and one list of what waits on the operator, checked now.
// Every tree here is a temp dir; nothing reads ~/hud or reaches GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS_FILE, HANDLED, applyDefaults, listLoops, loadDef, loadDefaults, pending, pendingText, tick } from "../loop.mjs";
import { hasLine } from "./wait.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HEAD = "a".repeat(40);
const MARK = "projects/*/prs/PR-{number}/raw/state.json";

const LOOP = {
  schema: "hud.loop/1",
  every: "5m",
  discover: ["true"],
  act: { cmd: ["true"] },
  done: { file: MARK, equals: { head: "{head}", phase: ["rendered", "posted"] }, stores: true },
};
const AWAITING = { equals: { phase: "rendered" }, reason: "rendered {verdict} at {head}, not posted" };

function tree(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-pending-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}

/** A review run's state.json, where the loop's done test finds it. */
const mark = (n, over = {}) => ({ [`projects/p/prs/PR-${n}/raw/state.json`]: { head: HEAD, phase: "rendered", verdict: "APPROVE", ...over } });
const rec = (n, over = {}) => ({
  status: "held",
  hold_kind: "you",
  awaiting: `rendered APPROVE at ${HEAD}, not posted`,
  reason: `rendered APPROVE at ${HEAD}, not posted`,
  url: `https://example.test/owner/repo/pull/${n}`,
  title: `change ${n}`,
  vars: { id: `owner/repo#${n}`, number: n, head: HEAD },
  ...over,
});
const state = (items, at = "2026-12-01T00:00:00.000Z") => ({ schema: "hud.loop-state/1", items, last_tick: { at } });

// ------------------------------------------------------------ defaults

test("a loop with no notify or done.awaiting inherits both from _defaults.json, and says so", (t) => {
  const notify = { cmd: ["true"], hold_kinds: ["you"], outcomes: ["deadletter"] };
  const root = tree(t, { [`loops/${DEFAULTS_FILE}`]: { notify, done: { awaiting: AWAITING } }, "loops/backlog.json": LOOP });
  const { def, errors, warnings } = loadDef(root, "backlog");
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(def.inherited, ["notify", "done.awaiting"]);
  assert.deepEqual(def.notify.hold_kinds, ["you"]);
  assert.equal(def.done.awaiting.reason, AWAITING.reason);
  assert.deepEqual(listLoops(root), ["backlog"], "the defaults file is not a loop");
});

test("a loop's own block wins whole, and null opts out of a default", (t) => {
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { notify: { cmd: ["default"], hold_kinds: ["you"] }, done: { awaiting: AWAITING } },
    "loops/own.json": { ...LOOP, notify: { cmd: ["mine"], outcomes: ["failed"] } },
    "loops/quiet.json": { ...LOOP, notify: null, done: { ...LOOP.done, awaiting: null } },
  });
  const own = loadDef(root, "own").def;
  assert.deepEqual(own.notify.cmd, ["mine"]);
  assert.deepEqual(own.notify.hold_kinds, [], "nothing merged into the loop's own block");
  assert.deepEqual(own.inherited, ["done.awaiting"]);
  const quiet = loadDef(root, "quiet");
  assert.deepEqual(quiet.errors, []);
  assert.equal(quiet.def.notify, null);
  assert.equal(quiet.def.done.awaiting, null);
  assert.deepEqual(quiet.def.inherited, []);
});

test("defaults are held to the loop validator's own rules; a bad file is applied to nothing and every loop warns", (t) => {
  const root = tree(t, { [`loops/${DEFAULTS_FILE}`]: { notify: { cmd: ["x"], outcomes: ["exploded"] }, every: "1m" }, "loops/a.json": LOOP });
  const d = loadDefaults(root);
  assert.equal(d.value, null);
  assert.ok(d.errors.some((e) => /every is not inherited/.test(e)));
  assert.ok(d.errors.some((e) => /notify\.outcomes/.test(e)));
  const { def, errors, warnings } = loadDef(root, "a");
  assert.deepEqual(errors, [], "the loop itself still runs");
  assert.equal(def.notify, null);
  assert.ok(warnings.length > 0);
  assert.equal(loadDefaults(tree(t)).errors.length, 0, "no defaults file is fine");
});

test("applyDefaults leaves a loop with no done block alone, for the validator to refuse", () => {
  const { merged, inherited } = applyDefaults({ schema: "hud.loop/1" }, { done: { awaiting: AWAITING } });
  assert.equal(merged.done, undefined);
  assert.deepEqual(inherited, []);
});

test("done.awaiting.check must be a command", (t) => {
  const root = tree(t, { "loops/a.json": { ...LOOP, done: { ...LOOP.done, awaiting: { ...AWAITING, check: "still-waiting" } } } });
  assert.ok(loadDef(root, "a").errors.some((e) => /check\?: command/.test(e)));
});

test("a second loop gets the same feed: its rendered result is held for you and reaches the shared notify command", async (t) => {
  const log = path.join(os.tmpdir(), `hud-pending-notify-${process.pid}-${Date.now()}.log`);
  t.after(() => fs.rmSync(log, { force: true }));
  const item = { id: "owner/repo#7", generation: HEAD, number: 7, head: HEAD, title: "change 7" };
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { notify: { cmd: ["sh", "-c", 'printf "%s %s\\n" "$0" "$1" >> "$2"', "{id}", "{text}", log], hold_kinds: ["you"] }, done: { awaiting: AWAITING } },
    "loops/backlog.json": { ...LOOP, discover: ["node", "-e", `console.log(JSON.stringify(${JSON.stringify(item)}))`] },
    ...mark(7),
  });
  const p = await tick(root, "backlog");
  assert.equal(p.dispatch.length, 0, "a rendered result is never re-run");
  assert.equal(p.state.items["owner/repo#7"].status, "held");
  for (let i = 0; i < 50 && !hasLine(log); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(fs.readFileSync(log, "utf8"), /^owner\/repo#7 rendered APPROVE at a{40}, not posted$/m);
});

// ------------------------------------------------------------ pending

const withCheck = { ...LOOP, done: { ...LOOP.done, awaiting: { ...AWAITING, check: ["checker", "{run}", "{number}"] } } };

test("pending lists a result awaiting you, with its verdict, head and the check's say", async (t) => {
  const root = tree(t, { "loops/reviews.json": withCheck, "loops/reviews/state.json": state({ "owner/repo#1": rec(1) }), ...mark(1) });
  const calls = [];
  const doc = await pending(root, { listStores: () => [], runCheck: async (argv) => (calls.push(argv), { code: 0, out: "waiting" }) });
  assert.equal(doc.schema, "hud.loop-pending/1");
  assert.equal(doc.items.length, 1);
  const [r] = doc.items;
  assert.equal(r.kind, "awaiting");
  assert.equal(r.id, "owner/repo#1");
  assert.equal(r.verdict, "APPROVE");
  assert.equal(r.head, HEAD);
  assert.equal(r.checked, true);
  assert.deepEqual(r.loops, ["reviews"]);
  assert.ok(r.since, "when the result was rendered: the mark's time");
  assert.deepEqual(calls, [["checker", path.join(root, "projects/p/prs/PR-1/raw"), "1"]], "the check is filled with the run directory and the item's vars");
  assert.deepEqual(doc.summary, { total: 1, by_kind: { awaiting: 1 }, by_verdict: { APPROVE: 1 }, closed: 0 });
});

test("a result handled since the last tick drops off on the next call: posted by hand (the check), or posted through the tools (the mark)", async (t) => {
  const root = tree(t, {
    "loops/reviews.json": withCheck,
    "loops/reviews/state.json": state({ "owner/repo#1": rec(1), "owner/repo#2": rec(2) }),
    ...mark(1),
    ...mark(2, { phase: "posted" }),
  });
  const doc = await pending(root, { listStores: () => [], runCheck: async () => ({ code: HANDLED, out: "posted APPROVED at aaaaaaaa" }) });
  assert.deepEqual(doc.items, [], "the last tick still says held for both");
});

test("a check that cannot tell keeps the item, marked unverified; --no-check skips it", async (t) => {
  const root = tree(t, { "loops/reviews.json": withCheck, "loops/reviews/state.json": state({ "owner/repo#1": rec(1) }), ...mark(1) });
  const doc = await pending(root, { listStores: () => [], runCheck: async () => ({ code: 1, out: "could not read the pull request: HTTP 502" }) });
  assert.equal(doc.items[0].unverified, "could not read the pull request: HTTP 502");
  let ran = false;
  const quiet = await pending(root, { check: false, listStores: () => [], runCheck: async () => ((ran = true), { code: 0 }) });
  assert.equal(ran, false);
  assert.equal(quiet.items[0].checked, null);
  assert.match(pendingText(doc), /unverified: could not read/);
});

test("deadlettered items and discover's holds for you and your team are listed; other hold kinds, done and skipped items are not", async (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": state({
      "owner/repo#3": { status: "deadletter", reason: "the act ended without its done mark", vars: { number: 3 } },
      "owner/repo#4": { status: "held", hold_kind: "you", hold: "someone approved at this head; still waiting on you", reason: "other: outside this loop's lanes", vars: { number: 4 } },
      "owner/repo#5": { status: "held", hold_kind: "team", reason: "waiting on a team" },
      "owner/repo#6": { status: "done" },
      "owner/repo#7": { status: "skipped", awaiting: "stale", reason: "merged" },
    }),
  });
  const doc = await pending(root, { listStores: () => [] });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind]), [["owner/repo#3", "deadletter"], ["owner/repo#4", "held"], ["owner/repo#5", "held"]]);
  assert.equal(doc.items[1].reason, "someone approved at this head; still waiting on you", "discover's words for the hold");
  const you = await pending(root, { listStores: () => [], kinds: ["you"] });
  assert.deepEqual(you.items.map((r) => r.id), ["owner/repo#3", "owner/repo#4"]);
  const team = await pending(root, { listStores: () => [], kinds: ["team"] });
  assert.deepEqual(team.items.map((r) => r.id), ["owner/repo#3", "owner/repo#5"]);
});

test("a loop that runs on another machine is read from its store, and one item held by two loops is one row naming both", async (t) => {
  const here = tree(t);
  const other = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: AWAITING } },
    "loops/reviews.json": LOOP,
    "loops/backlog.json": LOOP,
    "loops/reviews/state.json": state({ "owner/repo#1": { status: "held", hold_kind: "you", hold: "waiting on you", vars: { number: 1, head: HEAD } } }),
    "loops/backlog/state.json": state({ "owner/repo#1": rec(1), "owner/repo#2": rec(2) }),
    ...mark(1),
    ...mark(2, { verdict: "REQUEST_CHANGES" }),
  });
  const doc = await pending(here, { listStores: () => [{ name: "workstation", path: other }] });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind, r.verdict]), [["owner/repo#1", "awaiting", "APPROVE"], ["owner/repo#2", "awaiting", "REQUEST_CHANGES"]]);
  assert.deepEqual(doc.items[0].loops, ["backlog on workstation", "reviews on workstation"]);
  assert.deepEqual(doc.summary.by_verdict, { APPROVE: 1, REQUEST_CHANGES: 1 });
});

test("where two trees carry one loop's state, the one that ticked last is read", async (t) => {
  const stale = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": state({ "owner/repo#9": { status: "deadletter" } }, "2026-11-01T00:00:00.000Z") });
  const live = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": state({}, "2026-12-01T00:00:00.000Z") });
  const doc = await pending(stale, { listStores: () => [{ name: "workstation", path: live }] });
  assert.deepEqual(doc.items, []);
});

test("hud loop pending --json reads the tree HUD_ROOT names and writes nothing to it", (t) => {
  const root = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": state({ "owner/repo#3": { status: "deadletter", reason: "gave up" } }) });
  const before = fs.readFileSync(path.join(root, "loops/reviews/state.json"), "utf8");
  const r = spawnSync(process.execPath, [path.join(HERE, "..", "loop.mjs"), "pending", "--json", "--no-check"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual(doc.items.map((x) => x.id), ["owner/repo#3"]);
  assert.equal(fs.readFileSync(path.join(root, "loops/reviews/state.json"), "utf8"), before);
  const empty = spawnSync(process.execPath, [path.join(HERE, "..", "loop.mjs"), "pending"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: tree(t) } });
  assert.equal(empty.stdout.trim(), "nothing waits on you");
});

// ------------------------------------------------------------ holds from a loop that is off

/** A job's heartbeat, where `hud job run` keeps it (.generated/jobs/<name>.json). */
const heartbeat = (name, over) => ({ [`.generated/jobs/${name}.json`]: { schema: "hud.job-heartbeat/1", name, kind: "loop", ...over } });

test("a hold from a loop whose job is stopped is marked stale, with since when; one from a running loop is unchanged", async (t) => {
  const team = (n) => ({ status: "held", hold_kind: "team", hold: `pat approved at this head; still waiting on o/team-${n}`, hold_by: "pat", hold_review: "approved", hold_for: `o/team-${n}`, vars: { number: n } });
  const root = tree(t, {
    "loops/backlog.json": LOOP,
    "loops/reviews.json": LOOP,
    "loops/backlog/state.json": state({ "owner/repo#1": team(1) }, "2026-12-17T19:55:00.000Z"),
    "loops/reviews/state.json": state({ "owner/repo#2": team(2) }, "2026-12-18T17:00:00.000Z"),
    ...heartbeat("backlog", { state: "stopped", stopped: "2026-12-17T20:00:00.000Z" }),
    ...heartbeat("reviews", { state: "running", started: "2026-12-18T08:00:00.000Z" }),
  });
  const doc = await pending(root, { listStores: () => [], now: new Date("2026-12-18T17:20:00Z") });
  const byId = Object.fromEntries(doc.items.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(byId).sort(), ["owner/repo#1", "owner/repo#2"], "marked, not hidden: the PR may still wait on the team");
  assert.deepEqual(byId["owner/repo#1"].stale, { since: "2026-12-17T20:00:00.000Z" });
  assert.equal(byId["owner/repo#2"].stale ?? null, null);
  const text = pendingText(doc);
  assert.match(text, /owner\/repo#1 {2}held \(team\), stale \(loop off since 2026-12-17T20:00:00.000Z\) {2}\[backlog\]/);
  assert.match(text, /owner\/repo#2 {2}held \(team\) {2}\[reviews\]/);
  assert.doesNotMatch(text.split("\n").find((l) => l.includes("owner/repo#2")), /stale/);
});

test("a stopped heartbeat older than the loop's last pass (a pass run by hand since) does not mark its holds stale", async (t) => {
  const root = tree(t, {
    "loops/backlog.json": LOOP,
    "loops/backlog/state.json": state({ "owner/repo#1": { status: "held", hold_kind: "you", hold: "waiting on you", vars: { number: 1 } } }, "2026-12-18T10:00:00.000Z"),
    ...heartbeat("backlog", { state: "stopped", stopped: "2026-12-17T20:00:00.000Z" }),
  });
  const doc = await pending(root, { listStores: () => [] });
  assert.equal(doc.items[0].stale ?? null, null);
});
