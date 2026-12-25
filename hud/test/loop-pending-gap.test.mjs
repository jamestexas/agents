// `hud loop pending` as a list to trust when it is empty: every rendered,
// unposted result at the current head, on an open pull request, is listed,
// and `--audit` proves it against the review runs on disk. Every tree is a
// temp dir; `gh` is a stub (an injected function, or a script on PATH), so
// nothing reads ~/hud or reaches GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS_FILE, HANDLED, audit, auditText, keepSettled, nextWait, pending, pendingText, plan, readState, tick, tickNotes, validateDef } from "../loop.mjs";
import { hasLine } from "./wait.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOOP_CLI = path.join(HERE, "..", "loop.mjs");
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const MARK = "projects/*/prs/PR-{number}/raw/state.json";
const LOOP = {
  schema: "hud.loop/1",
  every: "5m",
  discover: ["true"],
  act: { cmd: ["true"] },
  done: { file: MARK, equals: { head: "{head}", phase: ["rendered", "posted"] }, stores: true },
};
const AWAITING = { equals: { phase: "rendered" }, reason: "rendered {verdict} at {head}, not posted" };
const CHECK = ["checker", "{run}"];

function tree(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-pending-gap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}

/** A review run's state.json, as the review skill leaves it. */
const run = (n, over = {}) => ({ [`projects/p/prs/PR-${n}/raw/state.json`]: { repo: "owner/repo", pr: n, head: HEAD, phase: "rendered", verdict: "APPROVE", ...over } });
const state = (items, at = "2026-12-01T00:00:00.000Z") => ({ schema: "hud.loop-state/1", items, last_tick: { at } });
const item = (n, over = {}) => ({ id: `owner/repo#${n}`, generation: HEAD, number: n, head: HEAD, repo: "owner/repo", title: `change ${n}`, ...over });
const discoverOf = (...items) => ["node", "-e", `console.log(JSON.stringify(${JSON.stringify(items)}))`];
const noStores = { listStores: () => [] };

// ------------------------------------------------------------ the act settles

// An act that writes the run the review skill would: rendered APPROVE at the head.
const WRITE_RUN = [
  "node",
  "-e",
  "const fs=require('fs'),path=require('path');const [f,h,n]=process.argv.slice(1);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify({repo:'owner/repo',pr:Number(n),head:h,phase:'rendered',verdict:'APPROVE'}))",
  "{root}/projects/p/prs/PR-{number}/raw/state.json",
  "{head}",
  "{number}",
];

test("an act that settles with a rendered APPROVE at the head is held at once, and pending lists it with no further tick", async (t) => {
  const log = path.join(os.tmpdir(), `hud-pending-gap-notify-${process.pid}-${Date.now()}.log`);
  t.after(() => fs.rmSync(log, { force: true }));
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { notify: { cmd: ["sh", "-c", 'printf "%s %s\\n" "$0" "$1" >> "$2"', "{id}", "{text}", log], hold_kinds: ["you"] }, done: { awaiting: AWAITING } },
    "loops/reviews.json": { ...LOOP, discover: discoverOf(item(1)), act: { cmd: WRITE_RUN } },
  });
  let settled;
  const ended = new Promise((r) => (settled = r));
  const p = await tick(root, "reviews", { onSettled: settled });
  assert.equal(p.dispatch.length, 1);
  await ended;
  const rec = readState(root, "reviews").items["owner/repo#1"];
  assert.equal(rec.status, "held", "the settle itself marks the hold, in the same write");
  assert.equal(rec.awaiting, `rendered APPROVE at ${HEAD}, not posted`);
  assert.equal(rec.hold_kind, "you");
  const doc = await pending(root, { ...noStores, check: false });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind, r.verdict, r.head]), [["owner/repo#1", "awaiting", "APPROVE", HEAD]]);
  const events = fs.readFileSync(path.join(root, "loops/reviews/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).event);
  assert.deepEqual(events.slice(-2), ["done", "hold"], "the act is done, and its result is announced as a hold");
  for (let i = 0; i < 50 && !hasLine(log); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(fs.readFileSync(log, "utf8"), /^owner\/repo#1 rendered APPROVE at a{40}, not posted$/m, "the shared notify hears it at settle");
  // The next pass agrees, and does not announce the same hold twice.
  const again = await tick(root, "reviews");
  assert.equal(again.dispatch.length, 0);
  assert.deepEqual(again.notices, []);
});

test("a state an older writer left at done is still listed: pending asks the mark itself", async (t) => {
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: { ...AWAITING, check: CHECK } } },
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": state({ "owner/repo#1": { status: "done", generation: HEAD, url: "https://example.test/owner/repo/pull/1", vars: { number: 1, head: HEAD } } }),
    ...run(1),
  });
  const before = fs.readFileSync(path.join(root, "loops/reviews/state.json"), "utf8");
  const calls = [];
  const doc = await pending(root, { ...noStores, runCheck: async (argv) => (calls.push(argv), { code: 0, out: "waiting" }) });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind, r.verdict, r.checked]), [["owner/repo#1", "awaiting", "APPROVE", true]]);
  assert.deepEqual(calls, [["checker", path.join(root, "projects/p/prs/PR-1/raw")]]);
  assert.equal(fs.readFileSync(path.join(root, "loops/reviews/state.json"), "utf8"), before, "pending stays read-only");
});

test("an item held because its mark was already on disk (never dispatched here) keeps its fields, so pending can fill its done test", async (t) => {
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: AWAITING } },
    "loops/backlog.json": { ...LOOP, discover: discoverOf(item(7)) },
    ...run(7),
  });
  const p = await tick(root, "backlog");
  assert.equal(p.dispatch.length, 0);
  const rec = readState(root, "backlog").items["owner/repo#7"];
  assert.equal(rec.status, "held");
  assert.equal(rec.vars.number, 7, "the item's own fields are on the record");
  const doc = await pending(root, { ...noStores, check: false });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind]), [["owner/repo#7", "awaiting"]]);
});

test("an item discover holds for another reason (a team hold, checks running) with a rendered result at its head is listed as awaiting", async (t) => {
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: AWAITING } },
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": state({
      "owner/repo#1": { status: "held", hold_kind: "ci", hold: "2 checks still running", generation: HEAD, vars: { number: 1, head: HEAD } },
      "owner/repo#2": { status: "running", generation: HEAD, session: "s", vars: { number: 2, head: HEAD } },
    }),
    ...run(1),
    ...run(2, { verdict: "COMMENT" }),
  });
  const doc = await pending(root, { ...noStores, check: false });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind, r.verdict]), [["owner/repo#1", "awaiting", "APPROVE"], ["owner/repo#2", "awaiting", "COMMENT"]], "a record still saying running, its process gone, does not hide the result");
});

test("a held result is remembered after its item leaves discovery, as a done one is", () => {
  const def = validateDef({ ...LOOP, done: { ...LOOP.done, awaiting: AWAITING } }, "reviews").def;
  const now = new Date("2026-12-02T00:00:00Z");
  const prev = state({
    "owner/repo#1": { status: "held", awaiting: "rendered APPROVE", generation: HEAD, finished: "2026-12-01T00:00:00Z" },
    "owner/repo#2": { status: "held", hold: "2 checks still running", generation: HEAD, seen_at: "2026-12-01T00:00:00Z" },
  });
  const p = plan(def, prev, [], now);
  assert.deepEqual(Object.keys(p.state.items), ["owner/repo#1"]);
});

// ------------------------------------------------------------ a loop's own awaiting

test("a loop with its own done.awaiting and no check is still listed, and hud loop list warns", async (t) => {
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: { ...AWAITING, check: CHECK } } },
    "loops/own.json": { ...LOOP, done: { ...LOOP.done, awaiting: AWAITING } },
    "loops/own/state.json": state({ "owner/repo#1": { status: "done", generation: HEAD, vars: { number: 1, head: HEAD } } }),
    ...run(1),
  });
  let ran = false;
  const doc = await pending(root, { ...noStores, runCheck: async () => ((ran = true), { code: HANDLED }) });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind, r.checked]), [["owner/repo#1", "awaiting", null]]);
  assert.equal(ran, false, "the loop has no check, so none runs");
  const r = spawnSync(process.execPath, [LOOP_CLI, "list"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /own .*\n {2}warning: its own done\.awaiting has no check, while _defaults\.json's has one/);
  const inherits = tree(t, { [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: { ...AWAITING, check: CHECK } } }, "loops/plain.json": LOOP });
  const quiet = spawnSync(process.execPath, [LOOP_CLI, "list"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: inherits } });
  assert.doesNotMatch(quiet.stdout, /warning/, "a loop that inherits the default is not warned about");
});

// ------------------------------------------------------------ team holds

test("a team hold is listed by default, labelled with who reviewed and the team; pending_kinds turns it off; --kind still filters", async (t) => {
  const def = validateDef(LOOP, "reviews").def;
  const p = plan(def, null, [item(5, { hold: "sam approved at this head; still waiting on org/owners", hold_kind: "team", hold_by: "sam", hold_review: "approved", hold_for: "org/owners" })], new Date("2026-12-01T00:00:00Z"));
  const rec = p.state.items["owner/repo#5"];
  assert.deepEqual([rec.status, rec.hold_by, rec.hold_review, rec.hold_for], ["held", "sam", "approved", "org/owners"], "discover's fields reach the record");
  const root = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": state(p.state.items) });
  const doc = await pending(root, noStores);
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind, r.hold_kind, r.label]), [["owner/repo#5", "held", "team", "sam approved; waits on your team org/owners"]]);
  assert.match(pendingText(doc), /owner\/repo#5 {2}held \(team\) {2}\[reviews\] {2}sam approved; waits on your team org\/owners/);
  fs.writeFileSync(path.join(root, "loops", DEFAULTS_FILE), JSON.stringify({ pending_kinds: ["you"] }));
  assert.deepEqual((await pending(root, noStores)).items, [], "opted out in _defaults.json");
  assert.deepEqual((await pending(root, { ...noStores, kinds: ["team"] })).items.map((r) => r.id), ["owner/repo#5"], "an explicit kind still shows it");
  const cli = spawnSync(process.execPath, [LOOP_CLI, "pending", "--json", "--no-check"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
  assert.deepEqual(JSON.parse(cli.stdout).kinds, ["you"]);
});

test("a hold that names no reviewer keeps discover's words", async (t) => {
  const root = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": state({ "owner/repo#5": { status: "held", hold_kind: "team", hold: "sam approved at this head; still waiting on org/owners" } }) });
  const [r] = (await pending(root, noStores)).items;
  assert.equal(r.label, "sam approved at this head; still waiting on org/owners");
});

// ------------------------------------------------------------ what is not listed

test("a posted run, a run at an old head, and a pull request since closed or merged are not listed", async (t) => {
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: { ...AWAITING, check: CHECK } } },
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": state({
      "owner/repo#1": { status: "done", generation: HEAD, vars: { number: 1, head: HEAD } },
      "owner/repo#2": { status: "new", generation: NEXT, vars: { number: 2, head: NEXT } },
      "owner/repo#3": { status: "done", generation: HEAD, vars: { number: 3, head: HEAD } },
      "owner/repo#4": { status: "held", awaiting: "rendered APPROVE", hold_kind: "you", generation: HEAD, vars: { number: 4, head: HEAD } },
    }),
    ...run(1, { phase: "posted" }),
    ...run(2),
    ...run(3),
    ...run(4),
  });
  const answers = { 3: { code: HANDLED, out: "the pull request is closed" }, 4: { code: HANDLED, out: "the pull request is merged" } };
  const doc = await pending(root, { ...noStores, runCheck: async (argv) => answers[/PR-(\d+)/.exec(argv[1])[1]] ?? { code: 0 } });
  assert.deepEqual(doc.items, []);
  // Without the checks, only what the marks prove: the closed and merged ones stay.
  const marks = await pending(root, { ...noStores, check: false });
  assert.deepEqual(marks.items.map((r) => r.id), ["owner/repo#3", "owner/repo#4"]);
});

// ------------------------------------------------------------ --audit

test("--audit names a rendered run at the open head that pending does not list, and passes one it does", async (t) => {
  const root = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: AWAITING } },
    "loops/reviews.json": { ...LOOP, done: { ...LOOP.done, not: { verdict: "PRELIMINARY" } } },
    "loops/reviews/state.json": state({ "owner/repo#1": { status: "done", generation: HEAD, vars: { number: 1, head: HEAD } } }),
    ...run(1),
    ...run(2, { verdict: "REQUEST_CHANGES" }),
    ...run(3),
    ...run(4),
    ...run(5, { verdict: "PRELIMINARY" }),
    ...run(6, { phase: "posted" }),
  });
  const asked = [];
  const live = { 2: { state: "OPEN", head: HEAD }, 3: { state: "MERGED", head: HEAD }, 4: { state: "OPEN", head: NEXT } };
  const doc = await audit(root, { ...noStores, prState: async (repo, pr) => (asked.push(`${repo}#${pr}`), live[pr]) });
  assert.equal(doc.candidates, 4, "rendered runs only, and not a preliminary pass");
  assert.deepEqual(doc.covered.map((c) => c.ref), ["owner/repo#1"]);
  assert.deepEqual(doc.hidden.map((c) => [c.ref, c.verdict, c.known]), [["owner/repo#2", "REQUEST_CHANGES", []]]);
  assert.deepEqual(doc.settled.map((c) => c.ref), ["owner/repo#3", "owner/repo#4"]);
  assert.deepEqual(asked, ["owner/repo#2", "owner/repo#3", "owner/repo#4"], "one gh call per candidate pending does not cover, none for a covered one");
  assert.match(auditText(doc), /hidden: owner\/repo#2 {2}REQUEST_CHANGES at aaaaaaaa.*\n.*\n {6}outside every loop: `hud loop request <loop> owner\/repo#2`/);
});

test("--audit names the loop that knows a hidden item, and counts a closed-out review as covered", async (t) => {
  const root = tree(t, {
    "loops/reviews.json": { ...LOOP, done: { ...LOOP.done, awaiting: null } },
    "loops/reviews/state.json": state({ "owner/repo#1": { status: "done", generation: HEAD, vars: { number: 1, head: HEAD } } }),
    "loops/_sources.jsonl": `${JSON.stringify({ type: "closeout", ref: "owner/repo#2", head: HEAD, closed_at: "2026-12-01T00:00:00Z", reacted: [], failed: [] })}\n`,
    ...run(1),
    ...run(2),
  });
  const doc = await audit(root, { ...noStores, prState: async () => ({ state: "OPEN", head: HEAD }) });
  assert.deepEqual(doc.hidden.map((h) => [h.ref, h.known]), [["owner/repo#1", ["reviews (done)"]]], "a loop that opted out of done.awaiting hides its results");
  assert.deepEqual(doc.covered.map((c) => [c.ref, c.by]), [["owner/repo#2", "closeout"]]);
});

test("hud loop pending --audit exits 1 naming a hidden run, 0 when every rendered run is listed; gh is asked once", (t) => {
  const bin = tree(t);
  const calls = path.join(bin, "calls");
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${calls}"\necho '{"state":"OPEN","headRefOid":"${HEAD}"}'\n`, { mode: 0o755 });
  const env = (root) => ({ ...process.env, HUD_ROOT: root, PATH: `${bin}:${process.env.PATH}` });
  const hiddenTree = tree(t, { "loops/reviews.json": LOOP, ...run(9) });
  const r = spawnSync(process.execPath, [LOOP_CLI, "pending", "--audit"], { encoding: "utf8", env: env(hiddenTree) });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /hidden: owner\/repo#9/);
  assert.equal(fs.readFileSync(calls, "utf8").trim(), "pr view 9 -R owner/repo --json state,headRefOid");
  fs.rmSync(calls);
  const listedTree = tree(t, {
    [`loops/${DEFAULTS_FILE}`]: { done: { awaiting: AWAITING } },
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": state({ "owner/repo#9": { status: "done", generation: HEAD, vars: { number: 9, head: HEAD } } }),
    ...run(9),
  });
  const ok = spawnSync(process.execPath, [LOOP_CLI, "pending", "--audit", "--json"], { encoding: "utf8", env: env(listedTree) });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout).hidden, []);
  assert.equal(fs.existsSync(calls), false, "a covered run costs no gh call");
  const empty = spawnSync(process.execPath, [LOOP_CLI, "pending", "--audit"], { encoding: "utf8", env: env(tree(t)) });
  assert.equal(empty.status, 0);
});

// ------------------------------------------------------------ passes and acts

test("an act that ends while a pass awaits discover keeps its outcome: the pass's write does not put running back", () => {
  const disk = { items: { a: { status: "held", awaiting: "rendered", session: "s1" }, b: { status: "done", session: "old" } }, spend: { day: "2026-12-01", usd: 1, reported: 1, unreported: 0 } };
  const copy = { items: { a: { status: "running", session: "s1" }, b: { status: "running", session: "new" }, c: { status: "new" } }, spend: { day: "2026-12-01", usd: 0, reported: 0, unreported: 0 } };
  keepSettled(disk, copy);
  assert.equal(copy.items.a.status, "held", "settled on disk for the same session: taken");
  assert.equal(copy.items.b.status, "running", "a different session is a different act: kept");
  assert.equal(copy.spend.usd, 1, "the settle's spend comes with it");
});

test("every counts from the start of one pass to the next; a pass longer than every is followed by a short rest", () => {
  const MIN = 60_000;
  assert.equal(nextWait(5 * MIN, 3 * MIN), 2 * MIN);
  assert.equal(nextWait(5 * MIN, 9 * MIN), 30_000);
  assert.equal(nextWait(10_000, 60_000), 10_000);
});

test("status says a pass is under way and how many acts run, rather than only an old time; and a loop that stopped", (t) => {
  const def = validateDef(LOOP, "reviews").def;
  const now = new Date("2026-12-01T00:12:00Z");
  const s = { name: "reviews", items: { a: { status: "running" }, b: { status: "running" }, c: { status: "done" } }, last_tick: { at: "2026-12-01T00:00:00Z", took_ms: 120_000 }, tick_in_progress: { at: "2026-12-01T00:07:00Z" } };
  assert.deepEqual(tickNotes(s, def, now), ["a pass is under way, started 2026-12-01T00:07:00Z (5m ago): its discover and requests are still running", "2 acts running; a pass never waits on them"]);
  const stopped = { ...s, items: {}, tick_in_progress: undefined };
  assert.match(tickNotes(stopped, def, new Date("2026-12-01T01:00:00Z")).join("\n"), /past its every of 5m, and none is under way: is the loop's job running/);
  const died = { ...s, items: {}, tick_in_progress: { at: "2026-12-01T00:07:00Z" } };
  assert.match(tickNotes(died, def, new Date("2026-12-01T02:00:00Z")).join("\n"), /never finished: the loop may have stopped/);
  const root = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": { ...s, tick_in_progress: { at: new Date().toISOString() } } });
  const r = spawnSync(process.execPath, [LOOP_CLI, "status", "reviews"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
  assert.match(r.stdout, /last tick 2026-12-01T00:00:00Z: .*took 120s/);
  assert.match(r.stdout, /a pass is under way/);
  assert.match(r.stdout, /2 acts running; a pass never waits on them/);
});

test("a finished pass clears its under-way mark and records how long it took", async (t) => {
  const root = tree(t, { "loops/reviews.json": LOOP });
  await tick(root, "reviews");
  const s = readState(root, "reviews");
  assert.equal(s.tick_in_progress, undefined);
  assert.equal(typeof s.last_tick.took_ms, "number");
});
