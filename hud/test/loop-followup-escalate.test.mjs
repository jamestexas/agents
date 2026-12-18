// A follow-up that escalates to FULL REVIEW, and a request for a head the
// operator already reviewed: both are a full review at a head whose review
// mark is already on disk, so the loop's done test alone would call them done
// and run nothing. The loop runs the full review (within its caps and spend),
// once per generation, and says "needs a full review: request it" while it
// waits. Temp trees only; GitHub and the act are stubs.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { emptyState, pending, pendingText, plan, readActs, requestEnv, statusText, tick, validateDef } from "../loop.mjs";
import { FULL_REVIEW_MODE, NEEDS_FULL_REVIEW } from "../loop/config.mjs";
import { parseArgs, toItem } from "../loops/github-prs.mjs";

const HEAD = "h1";
const MINE_AT = "2026-06-02T00:00:00Z";
const review = (login, state, oid, at) => ({ author: { login, __typename: "User" }, state, submittedAt: at, commit: { oid } });
const pr = (over = {}) => ({
  url: "https://github.com/o/r/pull/9",
  number: 9,
  title: "fix(x): a thing",
  body: "",
  isDraft: false,
  createdAt: "2026-06-01T00:00:00Z",
  additions: 10,
  deletions: 2,
  headRefOid: HEAD,
  headRefName: "a-branch",
  author: { login: "octo-author", __typename: "User" },
  repository: { nameWithOwner: "o/r" },
  files: { nodes: [{ path: "svc/a/x.go" }] },
  reviewRequests: { nodes: [] },
  reviews: { nodes: [review("me", "APPROVED", HEAD, MINE_AT)] },
  comments: { nodes: [] },
  reviewThreads: { nodes: [] },
  timelineItems: { nodes: [] },
  ...over,
});
const reply = (login, at) => ({ author: { login, __typename: "User" }, createdAt: at });
const FOLLOW = { followup: true, botMaxLines: 100, skipReviewedAtHead: true, teams: [] };
const followupItem = () => toItem(pr({ comments: { nodes: [reply("octo-author", "2026-06-03T00:00:00Z")] } }), "me", 0, FOLLOW);

const RAW = {
  schema: "hud.loop/1",
  title: "example",
  every: "20m",
  caps: { per_day: 20, concurrent: 5, attempts: 2 },
  discover: ["true"],
  vars: { budget: "20" },
  lanes: [{ name: "followups", match: { modes: ["followup"] }, vars: { budget: "1" } }],
  done: {
    file: "out/{number}.json",
    equals: { head: "{head}", phase: ["rendered", "posted"] },
    awaiting: { equals: { phase: "rendered" }, reason: "rendered {verdict} at {head}, not posted" },
    modes: {
      followup: {
        file: "out/{number}.followup.json",
        equals: { followup: "{generation}", phase: ["rendered", "posted"] },
        awaiting: { equals: { phase: "rendered" }, reason: "follow-up drafted ({verdict}) at {head}, not posted" },
      },
    },
  },
};
/**
 * An act that writes the mark its mode leaves: a full review rewrites the
 * review's mark at the head; a follow-up writes the follow-up's. Each records
 * {mode}, HUD_REVIEW_MODE, the budget it was given and the review skill's
 * prompt as the real act fills it (`/review {url} {mode}`).
 */
const ACT = {
  cmd: [
    "node",
    "-e",
    "const fs=require('fs');const [n,mode,budget,prompt]=process.argv.slice(1);fs.mkdirSync('out',{recursive:true});" +
      "if(mode==='followup')fs.writeFileSync('out/'+n+'.followup.json',JSON.stringify({followup:process.env.HUD_LOOP_GENERATION,mode,phase:'rendered',verdict:'COMMENT'}));" +
      "else fs.writeFileSync('out/'+n+'.json',JSON.stringify({head:'h1',phase:'rendered',verdict:'COMMENT',mode,env:process.env.HUD_REVIEW_MODE,budget,prompt}));" +
      "console.log(JSON.stringify({total_cost_usd:3}))",
    "{number}",
    "{mode}",
    "{budget}",
    "/review {url} {mode}",
  ],
  timeout: "1m",
  cost_field: "total_cost_usd",
};

function loopTree(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-escalate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "loops"));
  fs.mkdirSync(path.join(root, "out"));
  // The operator's approval of this head is on disk, posted, and set a while back.
  const old = path.join(root, "out/9.json");
  fs.writeFileSync(old, JSON.stringify({ head: HEAD, phase: "posted", verdict: "APPROVE" }));
  const past = new Date(Date.now() - 3_600_000);
  fs.utimesSync(old, past, past);
  fs.writeFileSync(path.join(root, "loops/example.json"), JSON.stringify({ ...RAW, act: ACT, ...over }));
  return root;
}
/** The follow-up already ran for this generation and escalated. */
function escalated(root, item) {
  fs.writeFileSync(path.join(root, "out/9.followup.json"), JSON.stringify({ followup: item.generation, mode: "followup", head: HEAD, phase: "rendered", verdict: "FULL REVIEW", escalates: true }));
}
async function tickAndSettle(root, found, opts = {}) {
  let left;
  let done;
  const settled = new Promise((r) => (done = r));
  const p = await tick(root, "example", { discover: async () => found, onSettled: () => { if (--left === 0) done(); }, ...opts });
  left = p.dispatch.length;
  if (left) await settled;
  return p;
}
const readState = (root) => JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));
const mark = (root) => JSON.parse(fs.readFileSync(path.join(root, "out/9.json"), "utf8"));

// The act string a full review at an already-reviewed head dispatches. --engage
// alone is reused by /review at an unchanged head ("the PR head is still ...");
// --fresh is what makes it run.
const FULL_REVIEW_PROMPT = "/review https://github.com/o/r/pull/9 --engage --fresh";

test("a full review at an already-reviewed head runs in --engage --fresh, so /review does not reuse the last run", () => {
  assert.equal(FULL_REVIEW_MODE, "--engage --fresh");
});

// ------------------------------------------------------------ an escalated follow-up

test("a follow-up that escalated to FULL REVIEW is dispatched as a full review on the next tick, out of the follow-up lane", async (t) => {
  const root = loopTree(t);
  const item = followupItem();
  escalated(root, item);
  const p = await tickAndSettle(root, [item]);
  assert.deepEqual(p.dispatch.map((d) => [d.item.id, d.mode, d.lane]), [["o/r#9", FULL_REVIEW_MODE, "other"]]);
  const m = mark(root);
  assert.deepEqual([m.mode, m.env, m.budget], [FULL_REVIEW_MODE, FULL_REVIEW_MODE, "20"], "{mode} and HUD_REVIEW_MODE name the full review; the follow-up lane's small budget does not apply");
  assert.equal(m.prompt, FULL_REVIEW_PROMPT, "the escalated dispatch asks /review for a fresh run at the unchanged head");
  const rec = readState(root).items["o/r#9"];
  assert.equal(rec.status, "held", "the full review rendered and waits on you");
  assert.equal(rec.reason, `rendered COMMENT at ${HEAD}, not posted`);
  assert.equal(rec.full_review, item.generation);
  assert.deepEqual(readActs(root, "example").map((a) => [a.mode, a.outcome, a.cost_usd]), [[FULL_REVIEW_MODE, "done", 3]], "spend accounted like any act");
  assert.equal(readState(root).spend.usd, 3);

  // The same follow-up, seen again: its full review stands; nothing runs twice.
  const again = await tickAndSettle(root, [followupItem()]);
  assert.equal(again.dispatch.length, 0);
  assert.equal(again.skipped.find((s) => s.id === "o/r#9").reason, `held: rendered COMMENT at ${HEAD}, not posted`);
});

test("a full review that left no new mark (the old one is still the last) is a failure, not done", async (t) => {
  const root = loopTree(t, { act: { ...ACT, cmd: ["node", "-e", "console.log(JSON.stringify({total_cost_usd:1}))", "{number}", "{mode}", "{budget}"] } });
  const item = followupItem();
  escalated(root, item);
  const p = await tickAndSettle(root, [item]);
  assert.equal(p.dispatch.length, 1);
  const rec = readState(root).items["o/r#9"];
  assert.equal(rec.status, "failed");
  assert.equal(rec.full_review, undefined);
  assert.ok(rec.next_at, "backs off and tries again, within attempts");
});

test("an escalated follow-up still meets the caps: the daily cap, a free slot, the per-item cap; it waits saying it needs a full review", () => {
  const now = new Date("2026-06-10T12:00:00Z");
  const item = followupItem();
  const doneAlready = (it) => (it.mode === "followup" ? { awaiting: "follow-up drafted (FULL REVIEW) at h1, not posted", hold_kind: "you", escalates: true } : true);
  const def = validateDef({ ...RAW, act: ACT, caps: { per_day: 2, concurrent: 1, attempts: 2, per_item_per_day: 1 } }, "example").def;

  const open = plan(def, emptyState("example"), [item], now, { doneAlready });
  assert.deepEqual(open.dispatch.map((d) => [d.item.id, d.item.mode]), [["o/r#9", FULL_REVIEW_MODE]], "past the old mark at this head: the done test is not asked");

  const capped = emptyState("example");
  Object.assign(capped, { day: "2026-06-10", dispatched_today: 2 });
  const c = plan(def, capped, [item], now, { doneAlready });
  assert.equal(c.dispatch.length, 0);
  assert.match(c.skipped[0].reason, /daily cap of 2 reached/);
  assert.equal(c.state.items["o/r#9"].reason, NEEDS_FULL_REVIEW);
  assert.notEqual(c.state.items["o/r#9"].status, "held");

  const busy = emptyState("example");
  busy.items["o/r#1"] = { status: "running", pid: process.pid, started: now.toISOString() };
  assert.match(plan(def, busy, [item], now, { doneAlready }).skipped.find((s) => s.id === "o/r#9").reason, /no free slot/);

  // The follow-up itself was today's one start for this item.
  const started = emptyState("example");
  Object.assign(started, { day: "2026-06-10" });
  started.items["o/r#9"] = { status: "held", generation: item.generation, attempts: 0, started_day: "2026-06-10", started_today: 1 };
  assert.match(plan(def, started, [item], now, { doneAlready }).skipped[0].reason, /already started 1 time\(s\) today/);

  const budget = validateDef({ ...RAW, act: ACT, caps: { per_day: 20, concurrent: 5, attempts: 2, usd_per_day: 5 } }, "example").def;
  const spent = emptyState("example");
  Object.assign(spent, { day: "2026-06-10", spend: { day: "2026-06-10", usd: 5 } });
  assert.match(plan(budget, spent, [item], now, { doneAlready }).skipped[0].reason, /budget reached/);
});

test("a follow-up that did not escalate is held as before", () => {
  const now = new Date("2026-06-10T12:00:00Z");
  const def = validateDef({ ...RAW, act: ACT }, "example").def;
  const p = plan(def, emptyState("example"), [followupItem()], now, { doneAlready: () => ({ awaiting: "follow-up drafted (COMMENT) at h1, not posted", hold_kind: "you" }) });
  assert.equal(p.dispatch.length, 0);
  assert.equal(p.state.items["o/r#9"].status, "held");
  assert.equal(p.state.items["o/r#9"].reason, "follow-up drafted (COMMENT) at h1, not posted");
});

test("status and pending say an escalated follow-up needs a full review, not that it is held", async (t) => {
  const root = loopTree(t, { caps: { per_day: 1, concurrent: 5, attempts: 2 } });
  const item = followupItem();
  escalated(root, item);
  // Today's one act is spent: the full review waits for tomorrow, or a request.
  const day = new Date().toLocaleDateString("en-CA");
  fs.mkdirSync(path.join(root, "loops/example"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops/example/state.json"), JSON.stringify({ ...emptyState("example"), day, dispatched_today: 1 }));
  const p = await tickAndSettle(root, [item]);
  assert.equal(p.dispatch.length, 0);
  const status = statusText(root, "example");
  assert.match(status, /o\/r#9 .*— needs a full review: request it/);
  assert.doesNotMatch(status, /held for you/);
  const doc = await pending(root, { listStores: () => [], check: false });
  const row = doc.items.find((r) => r.id === "o/r#9");
  assert.equal(row.full_review, true);
  const text = pendingText(doc);
  assert.match(text, /o\/r#9 {2}needs a full review: request it .*hud loop request example o\/r#9/);
  assert.doesNotMatch(text, /not posted/);
});

// ------------------------------------------------------------ a request at a head you reviewed

test("a request overrides the already-reviewed-head skip, once: a full review at a generation of its own", () => {
  const plain = toItem(pr(), "me", 0, FOLLOW);
  assert.equal(plain.skip, "you reviewed this head", "nobody asked: still skipped");
  const asked = toItem(pr(), "me", 0, { ...FOLLOW, requested: true, requestAt: "2026-06-10T00:00:00.000Z" });
  assert.equal(asked.skip, undefined);
  assert.equal(asked.mode, "--engage --fresh");
  assert.equal(asked.generation, `${HEAD}:again:2026-06-10T00:00:00.000Z`);
  assert.equal(asked.rerun, true);
  assert.match(asked.attention, /asked again at a head you reviewed/);
  // A Slack ask is one per mention: it does not override the skip.
  assert.equal(toItem(pr(), "me", 0, { ...FOLLOW, requested: true, requestSource: "slack" }).skip, "you reviewed this head");
  // The loop tells the request command when it was asked.
  assert.equal(requestEnv({ ref: "o/r#9", at: "2026-06-10T00:00:00.000Z" }).HUD_LOOP_REQUEST_AT, "2026-06-10T00:00:00.000Z");
  assert.equal(parseArgs(["--pr", "o/r#9"], { HUD_LOOP_REQUEST: "1", HUD_LOOP_REQUEST_AT: "2026-06-10T00:00:00.000Z" }).opts.requestAt, "2026-06-10T00:00:00.000Z");
  // Another person's changes-requested at the head still holds an ask (no --followup, so it is not a reply to follow up).
  const blocked = toItem(pr({ reviews: { nodes: [review("me", "APPROVED", HEAD, MINE_AT), review("octo-other", "CHANGES_REQUESTED", HEAD, "2026-06-03T00:00:00Z")] } }), "me", 0, { ...FOLLOW, followup: false, requested: true });
  assert.match(blocked.hold ?? "", /requested changes at this head/);
});

test("a requested re-review runs once through the loop, then the head reads reviewed again", async (t) => {
  const root = loopTree(t);
  const asked = toItem(pr(), "me", 0, { ...FOLLOW, requested: true, requestAt: "2026-06-10T00:00:00.000Z" });
  const p = await tickAndSettle(root, [asked]);
  assert.deepEqual(p.dispatch.map((d) => [d.item.id, d.mode]), [["o/r#9", FULL_REVIEW_MODE]], "the old mark at this head does not make it done");
  assert.equal(mark(root).mode, FULL_REVIEW_MODE);
  assert.equal(mark(root).prompt, FULL_REVIEW_PROMPT, "the hand request at a reviewed head asks /review for a fresh run");
  assert.equal(mark(root).env, "--engage --fresh");
  const again = await tickAndSettle(root, [asked]);
  assert.equal(again.dispatch.length, 0, "the same request is not run twice");
  const plain = await tickAndSettle(root, [toItem(pr(), "me", 0, FOLLOW)]);
  assert.equal(plain.dispatch.length, 0);
  assert.equal(plain.skipped[0].reason, "you reviewed this head");
});
