// Self-limiting spend: the act ledger and stats, the daily dollar budget,
// requests that respect another reviewer's decision at the head, and triage.
// Temp trees only; no model and no GitHub: triage and discover are injected
// or are local `node -e` commands.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { addRequest, configWarnings, emptyState, localDay, main, maxBudgetOf, parseTriage, pending, plan, projectedCost, readActs, readRequests, reap, requestEnv, spendLine, stats, statsText, tick, triageFor, validateDef } from "../loop.mjs";
import { parseArgs, toItem } from "../loops/github-prs.mjs";
import { sourcesFor } from "../review-sources.mjs";
import { hasLine } from "./wait.mjs";

const RAW = {
  schema: "hud.loop/1",
  title: "example",
  every: "20m",
  caps: { per_day: 20, concurrent: 5, attempts: 2 },
  discover: ["true"],
  act: { cmd: ["node", "-e", "0", "{id}"], timeout: "5m" },
  done: { file: "out/{number}.json", equals: { gen: "{generation}" } },
};
const item = (id, extra = {}) => ({ id, generation: "g1", ...extra });
const DAY = 24 * 60 * 60_000;

function loopTree(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-spend-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "loops"));
  fs.writeFileSync(path.join(root, "loops/example.json"), JSON.stringify({ ...RAW, ...over }));
  return root;
}
const readState = (root) => JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
const writeState = (root, s) => {
  fs.mkdirSync(path.join(root, "loops/example"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops/example/state.json"), JSON.stringify(s));
};
const ledger = (root, rows) => {
  fs.mkdirSync(path.join(root, "loops/example"), { recursive: true });
  fs.appendFileSync(path.join(root, "loops/example/acts.jsonl"), rows.map((r) => JSON.stringify(r) + "\n").join(""));
};
const events = (root) =>
  fs.readFileSync(path.join(root, "loops/example/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/** One tick that waits for every act it started to settle. */
async function tickAndSettle(root, found, opts = {}) {
  let left;
  let done;
  const settled = new Promise((r) => (done = r));
  const p = await tick(root, "example", {
    discover: async () => found,
    onSettled: () => {
      if (--left === 0) done();
    },
    ...opts,
  });
  left = p.dispatch.length;
  if (left) await settled;
  return p;
}

/** An act that leaves its mark (with the mode it ran in) and prints a cost line. */
const ACT = (cost) => {
  const write =
    "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/'+process.argv[1]+'.json',JSON.stringify({gen:process.argv[2],mode:process.argv[3]||null,env:process.env.HUD_REVIEW_MODE||null,phase:'rendered',verdict:'APPROVE'}))";
  const tail = cost === undefined ? "" : `;console.log(JSON.stringify({type:'result',total_cost_usd:${cost}}))`;
  return { cmd: ["node", "-e", write + tail, "{number}", "{generation}"], timeout: "1m", cost_field: "total_cost_usd" };
};
const MODE_ACT = (cost) => ({ ...ACT(cost), cmd: [...ACT(cost).cmd, "{mode}"] });

/** Waits for a line in `file`, which lands a moment after the file itself. */
async function waitForFile(file, ms = 2000) {
  for (let i = 0; i < ms / 20 && !hasLine(file); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
}

// ------------------------------------------------------------- cost and stats

test("a settled act's reported cost lands in the ledger, and stats sums it over 24h and 7d", async (t) => {
  const root = loopTree(t, { act: ACT(0.4) });
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  // History: two days ago (in 7d only) and ten days ago (in neither).
  ledger(root, [
    { id: "o/r#7", generation: "g0", started: iso(2 * DAY + 600_000), settled: iso(2 * DAY), outcome: "done", cost_usd: 1.0 },
    { id: "o/r#8", generation: "g0", started: iso(10 * DAY + 60_000), settled: iso(10 * DAY), outcome: "done", cost_usd: 5.0 },
    { id: "o/r#9", generation: "g0", started: iso(3 * DAY), settled: iso(3 * DAY), outcome: "failed", cost_usd: null },
  ]);
  await tickAndSettle(root, [item("o/r#1", { number: 1 }), item("o/r#2", { number: 2 })]);
  const acts = readActs(root, "example").filter((a) => a.id === "o/r#1" || a.id === "o/r#2");
  assert.deepEqual(acts.map((a) => [a.outcome, a.cost_usd]), [["done", 0.4], ["done", 0.4]]);
  assert.ok(acts.every((a) => a.mark && a.started && a.settled), "each line names its mark and times");

  const doc = stats(root, "example");
  const day = doc.windows["24h"];
  assert.equal(day.started, 2);
  assert.equal(day.done, 2);
  assert.equal(day.spend.usd, 0.8);
  assert.equal(day.spend.reported, 2);
  assert.deepEqual(day.per_item, { "o/r#1": 0.4, "o/r#2": 0.4 });
  assert.equal(day.usd_per_item, 0.4);
  assert.deepEqual(day.verdicts, { APPROVE: 2 });
  assert.equal(day.posted, null, "no done.awaiting: posted is not tracked, not zero");
  const week = doc.windows["7d"];
  assert.equal(week.spend.usd, 1.8, "two days ago counts in 7d; ten days ago does not");
  assert.equal(week.done, 3);
  assert.equal(week.failed, 1);
  assert.equal(week.spend.unreported, 1, "the failed act reported nothing: counted, never as $0");
  assert.ok(week.median_minutes < 1, `the median over done acts is one of the two quick ones, not the 10-minute one (got ${week.median_minutes})`);
  assert.match(statsText(doc), /last 24h[\s\S]*spend \$0\.80 from 2 report\(s\)/);
});

test("stats counts a done act as posted once its mark no longer awaits the operator", async (t) => {
  const root = loopTree(t, { act: ACT(0.1), done: { file: "out/{number}.json", equals: { gen: "{generation}" }, awaiting: { equals: { phase: "rendered" } } } });
  await tickAndSettle(root, [item("o/r#1", { number: 1 }), item("o/r#2", { number: 2 })]);
  assert.equal(stats(root, "example").windows["24h"].posted, 0, "both rendered, neither posted");
  const mark = path.join(root, "out/1.json");
  fs.writeFileSync(mark, JSON.stringify({ ...JSON.parse(fs.readFileSync(mark, "utf8")), phase: "posted" }));
  assert.equal(stats(root, "example").windows["24h"].posted, 1);
});

test("hud loop stats --json prints the document; a loop that does not exist is an error", async (t) => {
  const root = loopTree(t);
  let out = "";
  const write = process.stdout.write;
  process.stdout.write = (s) => ((out += s), true);
  try {
    await main(["stats", "example", "--json"], root);
  } finally {
    process.stdout.write = write;
  }
  assert.equal(JSON.parse(out).schema, "hud.loop-stats/1");
  await assert.rejects(main(["stats", "nope"], root), /no loop nope/);
});

test("spend today reads $X of $Y with a budget, $X without, and not reported when nothing reported", () => {
  const def = (caps) => validateDef({ ...RAW, caps: { ...RAW.caps, ...caps }, act: { ...RAW.act, cost_field: "total_cost_usd" } }, "example").def;
  const today = localDay(new Date());
  const s = { ...emptyState("example"), spend: { day: today, usd: 1.5, reported: 3, unreported: 1 } };
  assert.equal(spendLine(s, def({ usd_per_day: 5 })), "spend today: $1.50 of $5.00, 1 act(s) not reported");
  assert.equal(spendLine(s, def({})), "spend today: $1.50, 1 act(s) not reported");
  assert.equal(spendLine(emptyState("example"), def({ usd_per_day: 5 })), "spend today: not reported (budget $5.00)");
  assert.equal(spendLine(emptyState("example"), validateDef(RAW, "example").def), null, "no cost field and no budget: nothing to say");
});

// ------------------------------------------------------------- the budget

test("a budget with no act.cost_field is a warning in status, list and stats: nothing it could hold", async (t) => {
  const root = loopTree(t, { caps: { ...RAW.caps, usd_per_day: 150 } });
  const [w] = configWarnings(root, "example");
  assert.match(w, /caps\.usd_per_day is \$150 but act\.cost_field is not set/);
  assert.match(w, /"cost_field": "total_cost_usd"/);
  assert.deepEqual(stats(root, "example").warnings, [w]);
  assert.match(statsText(stats(root, "example")), /warning: caps\.usd_per_day is \$150/);
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (c) => (out.push(String(c)), true);
  try {
    await main(["status", "example"], root);
  } finally {
    process.stdout.write = write;
  }
  assert.match(out.join(""), /warning: caps\.usd_per_day is \$150 but act\.cost_field is not set/);
});

test("a cost_field the last 3 acts all failed to report is a warning; one report clears it", (t) => {
  const root = loopTree(t, { caps: { ...RAW.caps, usd_per_day: 150 }, act: { ...RAW.act, cost_field: "total_cost_usd" } });
  const at = new Date().toISOString();
  ledger(root, [1, 2].map((n) => ({ id: `i${n}`, started: at, settled: at, outcome: "done", cost_usd: null })));
  assert.deepEqual(configWarnings(root, "example"), [], "two is not yet a pattern");
  ledger(root, [{ id: "i3", started: at, settled: at, outcome: "done", cost_usd: null }]);
  assert.match(configWarnings(root, "example")[0], /last 3 acts reported no cost at act\.cost_field "total_cost_usd", so the budget is not counting them/);
  ledger(root, [{ id: "i4", started: at, settled: at, outcome: "done", cost_usd: 0.4 }]);
  assert.deepEqual(configWarnings(root, "example"), []);
});

test("caps.usd_per_day is optional and must be a positive number", () => {
  assert.equal(validateDef(RAW, "example").def.caps.usd_per_day, undefined);
  assert.deepEqual(validateDef({ ...RAW, caps: { ...RAW.caps, usd_per_day: 12.5 } }, "example").errors, []);
  for (const bad of [0, -1, "5", null]) {
    assert.ok(validateDef({ ...RAW, caps: { ...RAW.caps, usd_per_day: bad } }, "example").errors.some((e) => e.includes("caps.usd_per_day")), String(bad));
  }
});

test("the projection is the median of recent reported acts, capped by the act's --max-budget-usd", (t) => {
  const root = loopTree(t);
  const d = validateDef(RAW, "example").def;
  assert.equal(projectedCost(root, d), 0, "no history: no evidence, so nothing is projected");
  ledger(root, [0.2, 0.6, 0.4, null].map((c, i) => ({ id: `o/r#${i}`, outcome: "done", cost_usd: c })));
  assert.equal(projectedCost(root, d), 0.4);
  const capped = validateDef({ ...RAW, act: { cmd: ["claude", "-p", "x", "--max-budget-usd", "0.25"] } }, "example").def;
  assert.equal(maxBudgetOf(capped), 0.25);
  assert.equal(projectedCost(root, capped), 0.25);
  assert.equal(maxBudgetOf(validateDef({ ...RAW, act: { cmd: ["c", "--max-budget-usd={b}"] }, vars: { b: "3" } }, "example").def), 3, "filled from the loop's vars");
});

test("plan: an act that would take the day past the budget is held as budget; in-flight acts count at the projection", () => {
  const d = validateDef({ ...RAW, caps: { ...RAW.caps, usd_per_day: 1 } }, "example").def;
  const now = new Date();
  const prev = { ...emptyState("example"), spend: { day: localDay(now), usd: 0.5, reported: 1, unreported: 0 } };
  const p = plan(d, prev, [item("a"), item("b"), item("c")], now, { budget: { projected: 0.3 } });
  assert.deepEqual(p.dispatch.map((x) => x.item.id), ["a"], "0.5 + 0.3 fits, a second 0.3 does not");
  const held = p.skipped.filter((s) => s.reason.startsWith("held: budget reached"));
  assert.deepEqual(held.map((s) => s.id).sort(), ["b", "c"]);
  assert.match(held[0].reason, /budget reached: \$0\.50\/\$1\.00, resumes tomorrow or with `hud loop request example . --over-budget`/);
  assert.equal(p.state.items.b.hold_kind, "budget");
  assert.deepEqual(p.notices.filter((n) => n.kind === "budget").length, 1, "said once");
  p.state.items.a.status = "running"; // as dispatch leaves it
  const again = plan(d, p.state, [item("b"), item("c")], now, { budget: { projected: 0.3 } });
  assert.equal(again.notices.filter((n) => n.kind === "budget").length, 0, "not twice in one day");
  assert.equal(again.dispatch.length, 0, "a is running at the projection: 0.5 + 0.3 + 0.3 is over");
  const over = plan(d, p.state, [item("b", { requested: true, over_budget: true })], now, { budget: { projected: 0.3 } });
  assert.deepEqual(over.dispatch.map((x) => x.item.id), ["b"], "--over-budget goes past it");
});

test("tick: budget reached holds the items, notify fires once a day, pending lists them, and an --over-budget request is dispatched", async (t) => {
  const out = path.join(os.tmpdir(), `hud-budget-notify-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(out, { force: true }));
  const root = loopTree(t, {
    caps: { ...RAW.caps, usd_per_day: 1 },
    act: ACT(0.3),
    request: ["echo", "{ref}"],
    notify: { cmd: ["sh", "-c", 'printf "%s|%s\\n" "$0" "$1" >> ' + out, "{kind}", "{text}"], hold_kinds: ["you"] },
  });
  writeState(root, { ...emptyState("example"), spend: { day: localDay(new Date()), usd: 1.2, reported: 4, unreported: 0 } });
  const found = [item("o/r#1", { number: 1 }), item("o/r#2", { number: 2 })];
  let p = await tick(root, "example", { discover: async () => found });
  assert.equal(p.dispatch.length, 0);
  let s = readState(root);
  assert.equal(s.items["o/r#1"].status, "held");
  assert.equal(s.items["o/r#1"].hold_kind, "budget");
  await waitForFile(out);
  p = await tick(root, "example", { discover: async () => found });
  await new Promise((r) => setTimeout(r, 200));
  const lines = fs.readFileSync(out, "utf8").trim().split("\n");
  assert.equal(lines.length, 1, "one notify for the day, not one per pass or per item");
  assert.match(lines[0], /^budget\|example: daily budget reached \(\$1\.20 of \$1\.00 spent/);
  assert.equal(events(root).filter((e) => e.event === "budget").length, 1);

  const doc = await pending(root, { listStores: () => [], check: false });
  assert.deepEqual(doc.items.filter((r) => r.hold_kind === "budget").map((r) => r.id).sort(), ["o/r#1", "o/r#2"]);
  assert.equal((await pending(root, { listStores: () => [], check: false, kinds: ["you"] })).items.length, 0, "an explicit --kind lists budget holds only when it names them");

  // A plain request still counts against the budget...
  addRequest(root, "example", "o/r#1");
  p = await tick(root, "example", { dryRun: true, discover: async () => found, discoverOne: async () => [found[0]] });
  assert.equal(p.dispatch.length, 0, "a request is held by the budget too");
  // ...unless it says --over-budget, which applies to that request only.
  await main(["request", "example", "o/r#1", "--over-budget"], root);
  assert.equal(readRequests(root, "example").find((r) => r.ref === "o/r#1").over_budget, true);
  p = await tickAndSettle(root, found, { discoverOne: async () => [found[0]] });
  assert.deepEqual(p.dispatch.map((d) => d.item.id), ["o/r#1"]);
  s = readState(root);
  assert.equal(s.items["o/r#1"].status, "done");
  assert.equal(s.items["o/r#2"].hold_kind, "budget", "the other item is still held");
});

// ------------------------------------------------------------- an act that reports nothing

/**
 * An act that leaves its mark and prints nothing, as a long `claude -p` did
 * when it lost its final line: exit `code`, or kill itself with `signal`. Its
 * command carries `--max-budget-usd {budget}`, so the budget it was given is
 * known.
 */
const SILENT_ACT = ({ code = 0, signal = null, mark = true } = {}) => {
  const write = mark ? "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/'+process.argv[1]+'.json',JSON.stringify({gen:process.argv[2]}));" : "";
  const end = signal ? `process.kill(process.pid,'${signal}')` : `process.exit(${code})`;
  return { cmd: ["node", "-e", write + end, "{number}", "{generation}", "--max-budget-usd", "{budget}"], timeout: "1m", cost_field: "total_cost_usd" };
};
const SILENT_LOOP = (act, over = {}) => ({
  caps: { ...RAW.caps, concurrent: 1, usd_per_day: 1 },
  vars: { budget: "5" },
  lanes: [{ name: "small", match: { repos: ["o/r"] }, vars: { budget: "1" } }],
  act,
  ...over,
});

test("with a budget, an act that ends with an empty log is charged its own --max-budget-usd, and the cap then stops dispatch", async (t) => {
  const root = loopTree(t, SILENT_LOOP(SILENT_ACT()));
  const found = [item("o/r#1", { number: 1, repo: "o/r" }), item("o/r#2", { number: 2, repo: "o/r" })];
  let p = await tickAndSettle(root, found);
  assert.deepEqual(p.dispatch.map((d) => d.item.id), ["o/r#1"], "one at a time");
  assert.equal(fs.statSync(path.join(root, readState(root).items["o/r#1"].log)).size, 0, "the log is empty, as the long acts' were");
  let s = readState(root);
  assert.equal(s.spend.usd, 1, "charged the lane's budget of $1, not the loop's $5 and not $0");
  assert.equal(s.spend.estimated, 1);
  assert.equal(s.spend.unreported, 0, "charged, so not counted as unreported");
  const rec = s.items["o/r#1"];
  assert.deepEqual([rec.cost_usd, rec.cost_charged_usd, rec.cost_source], [undefined, 1, "budget"]);
  const [act] = readActs(root, "example");
  assert.deepEqual([act.cost_usd, act.cost_charged_usd, act.cost_source], [null, 1, "budget"], "the ledger says it was estimated");
  const settledEvent = events(root).find((e) => e.event === "done");
  assert.deepEqual([settledEvent.cost, settledEvent.cost_charged_usd], ["not reported", 1]);

  p = await tick(root, "example", { discover: async () => found });
  assert.equal(p.dispatch.length, 0, "the day's spend reached the cap");
  s = readState(root);
  assert.equal(s.items["o/r#2"].hold_kind, "budget");
  assert.match(s.items["o/r#2"].reason, /^budget reached: \$1\.00\/\$1\.00/);
  assert.equal(projectedCost(root, validateDef({ ...RAW, ...SILENT_LOOP(SILENT_ACT()) }, "example").def), 0, "an estimate never feeds the projection: it is not a reported cost");
});

test("without a budget, or with no --max-budget-usd to charge, an act that reports nothing still counts as not reported", async (t) => {
  const noCap = loopTree(t, SILENT_LOOP(SILENT_ACT(), { caps: { ...RAW.caps, concurrent: 1 } }));
  await tickAndSettle(noCap, [item("o/r#1", { number: 1, repo: "o/r" })]);
  let s = readState(noCap);
  assert.deepEqual([s.spend.usd, s.spend.unreported, s.spend.estimated ?? 0], [0, 1, 0], "no cap: nothing to fail closed for");
  assert.equal(readActs(noCap, "example")[0].cost_charged_usd, undefined);

  const act = { ...SILENT_ACT(), cmd: SILENT_ACT().cmd.slice(0, -2) };
  const noBudget = loopTree(t, SILENT_LOOP(act));
  await tickAndSettle(noBudget, [item("o/r#1", { number: 1, repo: "o/r" })]);
  s = readState(noBudget);
  assert.deepEqual([s.spend.usd, s.spend.unreported, s.spend.estimated ?? 0], [0, 1, 0], "no budget known: today's behaviour");
});

test("how an act ended is on its record and in the ledger: exit code, or the signal that killed it", async (t) => {
  const root = loopTree(t, SILENT_LOOP(SILENT_ACT({ code: 3, mark: false }), { caps: { ...RAW.caps, concurrent: 2, attempts: 5 } }));
  await tickAndSettle(root, [item("o/r#1", { number: 1, repo: "o/r" })]);
  let [act] = readActs(root, "example");
  assert.deepEqual([act.outcome, act.exit, act.signal], ["failed", 3, null]);
  assert.deepEqual([readState(root).items["o/r#1"].exit, readState(root).items["o/r#1"].signal], [3, null]);

  const killed = loopTree(t, SILENT_LOOP(SILENT_ACT({ signal: "SIGTERM" })));
  await tickAndSettle(killed, [item("o/r#1", { number: 1, repo: "o/r" })]);
  [act] = readActs(killed, "example");
  assert.deepEqual([act.outcome, act.exit, act.signal], ["done", null, "SIGTERM"], "the work finished, then the process was killed: visible now");
  assert.equal(readState(killed).spend.usd, 1, "and still charged its budget");
});

test("reap charges an orphaned act the budget on its record, says its exit is unknown, and stats keeps the charge apart", (t) => {
  const root = loopTree(t, SILENT_LOOP(SILENT_ACT()));
  const d = validateDef({ ...RAW, ...SILENT_LOOP(SILENT_ACT()) }, "example").def;
  const started = new Date().toISOString();
  const state = { ...emptyState("example"), items: { "o/r#1": { status: "running", generation: "g1", session: "s1", pid: 11, machine: "m1", started, log: "gone.log", budget_usd: 1 } } };
  reap(root, d, state, { machine: "m1", isAlive: () => false });
  const rec = state.items["o/r#1"];
  assert.deepEqual([rec.exit, rec.signal, rec.cost_charged_usd], [null, null, 1], "the spawner died: how the act ended cannot be known");
  assert.equal(state.spend.usd, 1);
  const old = { ...emptyState("example"), items: { "o/r#2": { status: "running", generation: "g1", session: "s2", pid: 12, machine: "m1", started, log: "gone.log" } } };
  reap(root, d, old, { machine: "m1", isAlive: () => false });
  assert.equal(old.items["o/r#2"].cost_charged_usd, 5, "a record from before budget_usd falls back to the loop's own --max-budget-usd");
  const w = stats(root, "example").windows["24h"].spend;
  assert.deepEqual([w.usd, w.reported, w.unreported, w.charged, w.charged_usd], [null, 0, 0, 2, 6]);
  assert.match(statsText(stats(root, "example")), /spend not reported, 2 act\(s\) charged \$6\.00 at their budget \(no cost reported\)/);
});

test("the no-cost warning is in hud loop status, and says the budget charges such acts at their --max-budget-usd", async (t) => {
  const root = loopTree(t, SILENT_LOOP(SILENT_ACT(), { caps: { ...RAW.caps, concurrent: 1, usd_per_day: 100 } }));
  for (const n of [1, 2, 3]) await tickAndSettle(root, [item(`o/r#${n}`, { number: n, repo: "o/r" })]);
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (c) => (out.push(String(c)), true);
  try {
    await main(["status", "example"], root);
  } finally {
    process.stdout.write = write;
  }
  const text = out.join("");
  assert.match(text, /warning: the last 3 acts reported no cost at act\.cost_field "total_cost_usd", so the budget charges each its --max-budget-usd/);
  assert.match(text, /spend today: \$3\.00 of \$100\.00, 3 act\(s\) charged at their budget \(no cost reported\)/);
});

// ------------------------------------------------------------- asks and heads

const pr = (over = {}) => ({
  url: "https://github.com/o/r/pull/9",
  number: 9,
  title: "fix: a thing",
  body: "why it changes",
  isDraft: false,
  createdAt: "2026-06-01T00:00:00Z",
  additions: 30,
  deletions: 12,
  headRefOid: "h2",
  headRefName: "a-branch",
  author: { login: "pat", __typename: "User" },
  repository: { nameWithOwner: "o/r" },
  files: { nodes: [{ path: "svc/a/x.go" }] },
  reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }] },
  reviews: { nodes: [] },
  comments: { nodes: [] },
  reviewThreads: { nodes: [] },
  ...over,
});
const review = (login, state, oid, at = "2026-06-02T00:00:00Z") => ({ author: { login, __typename: "User" }, state, submittedAt: at, commit: { oid } });
/** What the loop's request command makes of a pull request, given the request row: requestEnv into the real argument parser. */
const asked = (row, p) => {
  const { opts } = parseArgs(["--pr", "o/r#9"], requestEnv(row));
  return toItem(p, "me", 0, opts);
};
const SLACK = { ref: "o/r#9", slack: { channel: "C0000000000", ts: "1765300000.000100" } };
const HAND = { ref: "o/r#9" };

test("requestEnv says where a request came from and what it waived, one variable each", () => {
  assert.deepEqual(requestEnv(HAND), { HUD_LOOP_REQUEST: "1", HUD_LOOP_REQUEST_SOURCE: "hand" });
  assert.deepEqual(requestEnv(SLACK), { HUD_LOOP_REQUEST: "1", HUD_LOOP_REQUEST_SOURCE: "slack" });
  assert.equal(requestEnv({ ...HAND, despite_changes_requested: true }).HUD_LOOP_DESPITE_CHANGES_REQUESTED, "1");
  const o = parseArgs(["--pr", "o/r#9", "--requested", "--request-source", "slack", "--despite-changes-requested"], {}).opts;
  assert.equal(o.requestSource, "slack");
  assert.equal(o.despiteChangesRequested, true);
  assert.throws(() => parseArgs(["--pr", "o/r#9", "--request-source", "bot"], {}), /slack or hand/);
});

test("an ask, from Slack or by hand, goes past another person's approval at this head, and says so", () => {
  const approved = pr({ reviews: { nodes: [review("sam", "APPROVED", "h2")] } });
  for (const row of [SLACK, HAND]) {
    const it = asked(row, approved);
    assert.equal(it.hold, undefined, "an approval does not hold an ask");
    assert.equal(it.skip, undefined);
    assert.equal(it.attention, "asked: sam's approval at this head does not hold an ask");
  }
  const unasked = toItem(approved, "me", 0, parseArgs(["--pr", "o/r#9"], {}).opts);
  assert.equal(unasked.hold, "sam approved at this head; still waiting on you", "a pull request nobody asked about is held, as before");
  const moved = asked(SLACK, pr({ reviews: { nodes: [review("sam", "APPROVED", "h1")] } }));
  assert.equal(moved.attention, undefined, "approved at an older head: nothing to say");
  const mine = asked(SLACK, pr({ reviews: { nodes: [review("sam", "APPROVED", "h2"), review("me", "COMMENTED", "h2")] } }));
  assert.equal(mine.skip, "you reviewed this head", "an ask you already answered at this head is skipped, as before");
});

test("a hand request over another person's changes-requested at this head is held unless --despite-changes-requested; at an older head it is not", () => {
  const blocked = pr({ reviews: { nodes: [review("sam", "CHANGES_REQUESTED", "h2")] } });
  const h = asked(HAND, blocked);
  assert.match(h.hold, /^sam requested changes at this head; waiting on new commits, or request again with --despite-changes-requested$/);
  assert.equal(h.hold_kind, "you");
  assert.equal(asked({ ...HAND, despite_changes_requested: true }, blocked).hold, undefined);
  assert.equal(asked(SLACK, blocked).hold, h.hold, "a Slack ask is held the same way");
  assert.equal(asked({ ...SLACK, despite_changes_requested: true }, blocked).hold, undefined);
  const both = pr({ reviews: { nodes: [review("sam", "CHANGES_REQUESTED", "h2"), review("kim", "APPROVED", "h2")] } });
  assert.match(asked(SLACK, both).hold, /^sam requested changes/, "another approval does not lift a block");
  const older = pr({ reviews: { nodes: [review("sam", "CHANGES_REQUESTED", "h1")] } });
  assert.equal(asked(HAND, older).hold, undefined, "the review checks whether an older block was addressed");
  assert.equal(asked(SLACK, older).hold, undefined);
  const dismissed = pr({ reviews: { nodes: [review("sam", "CHANGES_REQUESTED", "h2"), review("sam", "DISMISSED", "h2", "2026-06-03T00:00:00Z")] } });
  assert.equal(asked(HAND, dismissed).hold, undefined, "a dismissed block no longer stands");
  const bot = pr({ reviews: { nodes: [{ ...review("ci-bot[bot]", "CHANGES_REQUESTED", "h2"), author: { login: "ci-bot[bot]", __typename: "Bot" } }] } });
  assert.equal(asked(HAND, bot).hold, undefined, "a bot is not a person");
  const author = pr({ reviews: { nodes: [review("pat", "CHANGES_REQUESTED", "h2")] } });
  assert.equal(asked(SLACK, author).hold, undefined, "nor is the author");
});

test("a pull request item carries its diff size, a bounded body excerpt and a reviews summary", () => {
  const it = toItem(pr({ body: "x".repeat(5000), reviews: { nodes: [review("sam", "APPROVED", "h2")] } }), "me", 0, {});
  assert.equal(it.additions, 30);
  assert.equal(it.deletions, 12);
  assert.equal(it.changed_lines, 42);
  assert.equal(it.body_excerpt.length, 600);
  assert.deepEqual(it.reviews_summary, [{ by: "sam", state: "APPROVED", at_head: true }]);
});

test("tick: a Slack ask on an approved head dispatches; one on a blocked head is held until a push re-arms it", async (t) => {
  const root = loopTree(t, { act: ACT(0.1), request: ["node", "x.mjs", "--pr", "{ref}"] });
  await main(["request", "example", "o/r#9", "--slack-channel", "C0000000000", "--slack-ts", "1765300000.000100"], root);
  assert.equal(sourcesFor([root], "o/r#9").length, 1, "the source is recorded on the request path");
  assert.deepEqual(readRequests(root, "example")[0].slack, { channel: "C0000000000", ts: "1765300000.000100" });
  let head = pr({ reviews: { nodes: [review("sam", "APPROVED", "h2")] } });
  const discoverOne = async (ref, row) => [asked(row, head)];
  const dry = await tick(root, "example", { dryRun: true, discover: async () => [], discoverOne });
  assert.deepEqual(dry.dispatch.map((d) => d.item.id), ["o/r#9"], "another approval does not hold the ask");

  head = pr({ reviews: { nodes: [review("sam", "CHANGES_REQUESTED", "h2")] } });
  let p = await tick(root, "example", { discover: async () => [], discoverOne });
  assert.equal(p.dispatch.length, 0, "not dispatched");
  assert.equal(readState(root).items["o/r#9"].status, "held");
  assert.equal(readRequests(root, "example").length, 1, "the request stands, keyed on the head");
  head = pr({ headRefOid: "h3", reviews: head.reviews });
  p = await tickAndSettle(root, [], { discoverOne });
  assert.deepEqual(p.dispatch.map((d) => d.item.id), ["o/r#9"], "a push re-arms it");
});

test("the request command runs with the request's source and waivers in its environment", async (t) => {
  const cmd = ["sh", "-c", 'printf \'{"id":"%s","generation":"g","src":"%s","cr":"%s"}\\n\' "$0" "$HUD_LOOP_REQUEST_SOURCE" "$HUD_LOOP_DESPITE_CHANGES_REQUESTED"', "{ref}"];
  const root = loopTree(t, { request: cmd });
  addRequest(root, "example", "o/r#1", new Date(), { slack: { channel: "C0000000000", ts: "1.2" } });
  addRequest(root, "example", "o/r#2", new Date(), { despite_changes_requested: true });
  const p = await tick(root, "example", { dryRun: true, discover: async () => [] });
  const by = Object.fromEntries(p.dispatch.map((d) => [d.item.id, d.item]));
  assert.equal(by["o/r#1"].src, "slack");
  assert.equal(by["o/r#1"].request_source, "slack");
  assert.equal(by["o/r#2"].src, "hand");
  assert.equal(by["o/r#2"].cr, "1");
});

// ------------------------------------------------------------- triage

const TRIAGE = (over = {}) => ({ cmd: ["triage-stub"], small_lines: 150, small_mode: "fast", ...over });
const stub = (answer, calls = []) => async (argv, input) => {
  calls.push({ argv, input });
  return typeof answer === "function" ? answer(input) : answer;
};
const said = (mode, why = "because") => ({ code: 0, stdout: `${JSON.stringify({ mode, why })}\n`, stderr: "" });

test("act.triage is checked: cmd a command, small_lines a whole number, small_mode a mode", () => {
  assert.deepEqual(validateDef({ ...RAW, act: { ...RAW.act, triage: TRIAGE() } }, "example").errors, []);
  const d = validateDef({ ...RAW, act: { ...RAW.act, triage: {} } }, "example").def;
  assert.deepEqual(d.act.triage, { cmd: null, small_lines: 150, small_mode: "fast", timeout: 120_000 });
  const bad = validateDef({ ...RAW, act: { ...RAW.act, triage: { cmd: "x", small_lines: -1, small_mode: "deep" } } }, "example").errors;
  for (const k of ["triage.cmd", "small_lines", "small_mode"]) assert.ok(bad.some((e) => e.includes(k)), k);
});

test("triage fast and full fill {mode} and HUD_REVIEW_MODE; the decision is on the record and in the ledger", async (t) => {
  const root = loopTree(t, { act: { ...MODE_ACT(0.2), triage: TRIAGE() } });
  const calls = [];
  const runTriage = stub((input) => said(input.id === "o/r#1" ? "fast" : "full", `looked at ${input.id}`), calls);
  const p = await tickAndSettle(root, [item("o/r#1", { number: 1, title: "small", additions: 400, deletions: 1 }), item("o/r#2", { number: 2 })], { runTriage });
  assert.deepEqual(p.dispatch.map((d) => [d.item.id, d.mode]), [["o/r#1", "fast"], ["o/r#2", "full"]]);
  const m1 = JSON.parse(fs.readFileSync(path.join(root, "out/1.json"), "utf8"));
  assert.deepEqual([m1.mode, m1.env], ["fast", "fast"], "{mode} and HUD_REVIEW_MODE");
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "out/2.json"), "utf8")).mode, "full");
  assert.deepEqual(calls[0].input.diffstat, { additions: 400, deletions: 1, changed_lines: 401, files: 0 });
  assert.equal(calls[0].input.title, "small");
  const s = readState(root);
  assert.deepEqual([s.items["o/r#1"].triage.mode, s.items["o/r#1"].triage.by, s.items["o/r#1"].triage.why], ["fast", "cmd", "looked at o/r#1"]);
  const acts = readActs(root, "example");
  assert.deepEqual(acts.map((a) => [a.id, a.mode, a.triage?.by]).sort(), [["o/r#1", "fast", "cmd"], ["o/r#2", "full", "cmd"]]);
});

test("triage skip dispatches nothing, settles the item for this head with its why, and re-arms on a new head", async (t) => {
  const root = loopTree(t, { caps: { ...RAW.caps, per_day: 5 }, act: { ...MODE_ACT(0.2), triage: TRIAGE() } });
  const calls = [];
  let answer = said("skip", "a version bump");
  const runTriage = stub(() => answer, calls);
  let p = await tick(root, "example", { discover: async () => [item("o/r#1", { number: 1 })], runTriage });
  assert.equal(p.dispatch.length, 0);
  let s = readState(root);
  assert.equal(s.items["o/r#1"].status, "skipped");
  assert.equal(s.items["o/r#1"].reason, "skipped by triage: a version bump");
  assert.equal(s.dispatched_today, 0, "the slot the plan counted is given back");
  assert.equal(readActs(root, "example")[0].outcome, "triage-skip");
  const doc = await pending(root, { listStores: () => [], check: false });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind]), [["o/r#1", "triage"]], "visible in pending");
  p = await tick(root, "example", { discover: async () => [item("o/r#1", { number: 1 })], runTriage });
  assert.equal(calls.length, 1, "the same head is not triaged again");
  assert.match(p.skipped[0].reason, /skipped by triage/);
  answer = said("full");
  p = await tickAndSettle(root, [item("o/r#1", { number: 1, generation: "g2" })], { runTriage });
  assert.deepEqual(p.dispatch.map((d) => [d.item.id, d.mode]), [["o/r#1", "full"]], "a new head is triaged again");
});

test("a triage that fails runs the act in full and records triage_fallback in the tree's fallbacks.jsonl", async (t) => {
  const root = loopTree(t, { act: { ...MODE_ACT(0.1), triage: TRIAGE() } });
  const runTriage = stub({ code: 1, stdout: "", stderr: "triage: HTTP 529 overloaded\n" });
  const p = await tickAndSettle(root, [item("o/r#1", { number: 1, vars: { head: "h1" } })], { runTriage });
  assert.deepEqual(p.dispatch.map((d) => d.mode), ["full"]);
  const recs = fs.readFileSync(path.join(root, "fallbacks.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(recs.map((r) => [r.source, r.kind, r.pr, r.from, r.to, r.changed_outcome]), [["loop:example", "triage_fallback", "o/r#1", "triage", "full mode", false]]);
  assert.match(recs[0].reason, /HTTP 529 overloaded/);
  // a triage that answers writes nothing more
  await tickAndSettle(root, [item("o/r#2", { number: 2 })], { runTriage: stub(said("fast")) });
  assert.equal(fs.readFileSync(path.join(root, "fallbacks.jsonl"), "utf8").trim().split("\n").length, 1);
});

test("a small Slack ask takes small_mode without running the triage command; a hand request does not", async (t) => {
  const root = loopTree(t, { act: { ...MODE_ACT(0.1), triage: TRIAGE() }, request: ["echo", "{ref}"] });
  const never = async () => {
    throw new Error("the triage command must not run for a small Slack ask");
  };
  const d = validateDef({ ...RAW, act: { ...RAW.act, triage: TRIAGE() } }, "example").def;
  assert.deepEqual(await triageFor(root, d, item("o/r#1", { requested: true, request_source: "slack", changed_lines: 40 }), { runTriage: never }), { mode: "fast", why: "a Slack ask of 40 changed lines, under 150", by: "small" });
  const calls = [];
  await triageFor(root, d, item("o/r#1", { requested: true, request_source: "hand", changed_lines: 40 }), { runTriage: stub(said("full"), calls) });
  assert.equal(calls.length, 1, "a hand request runs the command");
  await triageFor(root, d, item("o/r#1", { requested: true, request_source: "slack", changed_lines: 400 }), { runTriage: stub(said("full"), calls) });
  assert.equal(calls.length, 2, "a large Slack ask runs the command");

  addRequest(root, "example", "o/r#1", new Date(), { slack: { channel: "C0000000000", ts: "1.2" } });
  const small = item("o/r#1", { number: 1, additions: 10, deletions: 5 });
  const p = await tickAndSettle(root, [], { discoverOne: async () => [small], runTriage: never });
  assert.deepEqual(p.dispatch.map((x) => [x.item.id, x.mode]), [["o/r#1", "fast"]]);
  assert.equal(readState(root).items["o/r#1"].triage.by, "small");
});

test("a failed, silent or timed-out triage runs the act in full, and says why; a request is never skipped", async (t) => {
  const root = loopTree(t);
  const d = validateDef({ ...RAW, act: { ...RAW.act, triage: TRIAGE() } }, "example").def;
  const failed = await triageFor(root, d, item("a"), { runTriage: stub({ code: 1, stdout: "", stderr: "boom\n" }) });
  assert.deepEqual(failed, { mode: "full", why: "triage failed: boom", by: "fallback" });
  const silent = await triageFor(root, d, item("a"), { runTriage: stub({ code: 0, stdout: "I think it is fine\n", stderr: "" }) });
  assert.equal(silent.mode, "full");
  assert.match(silent.why, /printed no \{mode, why\} line/);
  const timedOut = await triageFor(root, d, item("a"), { runTriage: stub({ code: null, stdout: "", stderr: "timed out after 120s" }) });
  assert.deepEqual([timedOut.mode, timedOut.by], ["full", "fallback"]);
  const req = await triageFor(root, d, item("a", { requested: true, request_source: "hand" }), { runTriage: stub(said("skip", "trivial")) });
  assert.equal(req.mode, "fast", "a person asked: skip becomes fast");
  assert.match(req.why, /triage said skip \(trivial\); requested, so fast/);
  assert.deepEqual(await triageFor(root, validateDef({ ...RAW, act: { ...RAW.act, triage: { small_lines: 10 } } }, "example").def, item("a")), { mode: "full", why: "no triage command", by: "default" });
});

test("a real triage command reads the item on stdin and its one JSON line decides; claude's result wrapper is read too", async (t) => {
  const script = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const i=JSON.parse(s);console.log('thinking');console.log(JSON.stringify({mode:i.diffstat.changed_lines>100?'full':'fast',why:'lines '+i.diffstat.changed_lines}))})";
  const root = loopTree(t);
  const d = validateDef({ ...RAW, act: { ...RAW.act, triage: { cmd: ["node", "-e", script] } } }, "example").def;
  assert.deepEqual(await triageFor(root, d, item("a", { additions: 5, deletions: 5 })), { mode: "fast", why: "lines 10", by: "cmd" });
  assert.equal((await triageFor(root, d, item("a", { additions: 500 }))).mode, "full");
  const wrapped = JSON.stringify({ type: "result", result: '```json\n{"mode":"skip","why":"docs only"}\n```', total_cost_usd: 0.01 });
  assert.deepEqual([parseTriage(wrapped).mode, parseTriage(wrapped).why], ["skip", "docs only"]);
  assert.equal(parseTriage('{"mode":"deep"}'), null, "not a mode");
});

test("every act the loop starts runs with HUD_MAIL=off, so the user's mail hooks leave a headless act alone", async (t) => {
  const act = { cmd: ["node", "-e", "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/env.txt', String(process.env.HUD_MAIL))", "{id}"], timeout: "5m" };
  const root = loopTree(t, { act });
  await tickAndSettle(root, [item("o/r#1", { number: 1 })]);
  assert.equal(fs.readFileSync(path.join(root, "out/env.txt"), "utf8"), "off");
});
