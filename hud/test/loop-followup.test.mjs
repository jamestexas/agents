// The follow-up pass: a head the operator already reviewed becomes light work
// again when people answer without pushing. The pull-request command's item
// (mode, generation, flags) and the loop around it (item-named mode, done
// modes, lanes, caps, holds). Temp trees only; GitHub and the act are stubs.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { doneFor, plan, emptyState, readActs, tick, validateDef } from "../loop.mjs";
import { followupOf, parseArgs, prFields, toItem } from "../loops/github-prs.mjs";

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
  reviews: { nodes: [review("me", "COMMENTED", HEAD, MINE_AT)] },
  comments: { nodes: [] },
  reviewThreads: { nodes: [] },
  timelineItems: { nodes: [] },
  ...over,
});
const reply = (login, at, bot = false) => ({ author: { login, __typename: bot ? "Bot" : "User" }, createdAt: at });
const FOLLOW = { followup: true, botMaxLines: 100, skipReviewedAtHead: true };

// ------------------------------------------------------------ the item

test("same head plus an author reply is a follow-up item: mode followup, its own generation", () => {
  const it = toItem(pr({ comments: { nodes: [reply("octo-author", "2026-06-03T00:00:00Z")] } }), "me", 0, FOLLOW);
  assert.equal(it.skip, undefined);
  assert.equal(it.mode, "followup");
  assert.equal(it.generation, `${HEAD}:followup:2026-06-03T00:00:00Z`);
  assert.equal(it.head, HEAD, "the head stays the head: the act reviews nothing new");
  assert.equal(it.followup_since, MINE_AT);
  assert.deepEqual(it.followup.replies, [{ by: "octo-author", at: "2026-06-03T00:00:00Z", kind: "comment" }]);
  assert.match(it.attention, /1 reply since your last review at this head; a follow-up pass reads them/);
});

test("with no new activity it stays skipped; without --followup a reply is still only attention", () => {
  assert.equal(toItem(pr(), "me", 0, FOLLOW).skip, "you reviewed this head");
  assert.equal(toItem(pr(), "me", 0, FOLLOW).mode, undefined);
  const old = toItem(pr({ comments: { nodes: [reply("octo-author", "2026-06-01T12:00:00Z")] } }), "me", 0, FOLLOW);
  assert.equal(old.skip, "you reviewed this head", "a reply before your review is not new");
  const bot = toItem(pr({ comments: { nodes: [reply("ci-helper[bot]", "2026-06-03T00:00:00Z", true)] } }), "me", 0, FOLLOW);
  assert.equal(bot.skip, "you reviewed this head", "a bot is not an answer");
  const yours = toItem(pr({ comments: { nodes: [reply("me", "2026-06-03T00:00:00Z")] } }), "me", 0, FOLLOW);
  assert.equal(yours.skip, "you reviewed this head", "your own comment is not an answer");
  const off = toItem(pr({ comments: { nodes: [reply("octo-author", "2026-06-03T00:00:00Z")] } }), "me", 0, { ...FOLLOW, followup: false });
  assert.equal(off.skip, "you reviewed this head");
  assert.equal(off.generation, HEAD);
  assert.equal(off.mode, undefined);
});

test("a re-request of your review is a trigger, from the timeline or a pending request", () => {
  const timeline = { nodes: [{ createdAt: "2026-06-04T00:00:00Z", requestedReviewer: { login: "me" } }, { createdAt: "2026-06-01T00:00:00Z", requestedReviewer: { login: "me" } }] };
  const it = toItem(pr({ timelineItems: timeline, reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }] } }), "me", 0, FOLLOW);
  assert.equal(it.mode, "followup");
  assert.equal(it.generation, `${HEAD}:followup:2026-06-04T00:00:00Z`);
  assert.equal(it.followup.rerequested_at, "2026-06-04T00:00:00Z");
  const pending = toItem(pr({ timelineItems: undefined, reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }] } }), "me", 0, FOLLOW);
  assert.equal(pending.mode, "followup", "reviewing clears a request: one pending now came after");
  assert.equal(pending.generation, `${HEAD}:followup:${MINE_AT}`);
  const other = toItem(pr({ timelineItems: { nodes: [{ createdAt: "2026-06-04T00:00:00Z", requestedReviewer: { login: "someone-else" } }] } }), "me", 0, FOLLOW);
  assert.equal(other.skip, "you reviewed this head");
});

// A resolved thread, as GitHub reports it: isResolved, resolvedBy and a
// resolutionReason on the thread, and nothing else. Resolving adds no
// comment, has no timeline event type and carries no time, so the thread's
// comments are the ones it had before (yours, from an earlier review).
const resolvedThread = (by) => ({
  isResolved: true,
  resolvedBy: { login: by },
  resolutionReason: null,
  path: "svc/a/x.go",
  line: 12,
  opener: { nodes: [{ author: { login: "me", __typename: "User" } }] },
  comments: { nodes: [reply("me", "2026-06-01T06:00:00Z")] },
});

test("your approval at this head, then the author resolves your earlier thread: no follow-up", () => {
  const reviews = { nodes: [review("me", "COMMENTED", "h0", "2026-06-01T06:00:00Z"), review("me", "APPROVED", HEAD, MINE_AT)] };
  const it = toItem(pr({ reviews, reviewThreads: { nodes: [resolvedThread("octo-author")] } }), "me", 0, FOLLOW);
  assert.equal(it.skip, "you reviewed this head", "a resolution says nothing new: there is nothing to answer");
  assert.equal(it.mode, undefined);
  assert.equal(it.generation, HEAD);
  assert.equal(toItem(pr({ reviewThreads: { nodes: [resolvedThread("octo-peer")] } }), "me", 0, FOLLOW).skip, "you reviewed this head", "nor by another reviewer");
  assert.equal(toItem(pr({ reviewThreads: { nodes: [resolvedThread("me")] } }), "me", 0, FOLLOW).skip, "you reviewed this head", "nor by you");
});

test("a reply or a review from another person after yours still arms a follow-up; resolved threads ride along", () => {
  const reviews = { nodes: [review("me", "APPROVED", HEAD, MINE_AT), review("octo-peer", "COMMENTED", HEAD, "2026-06-03T00:00:00Z")] };
  const byReview = toItem(pr({ reviews, reviewThreads: { nodes: [resolvedThread("octo-author")] } }), "me", 0, FOLLOW);
  assert.equal(byReview.mode, "followup", "another person's review after yours is new content");
  assert.equal(byReview.generation, `${HEAD}:followup:2026-06-03T00:00:00Z`, "the generation names activity, not resolutions, so a later resolution does not re-arm");
  assert.deepEqual(byReview.followup.resolved, [{ path: "svc/a/x.go", line: 12, by: "octo-author", by_author: true }]);
  assert.deepEqual(byReview.followup.flags, ["your thread at svc/a/x.go:12 was resolved by the author octo-author, not by you"]);
  assert.match(byReview.attention, /1 reply, 1 of your threads resolved by others since your last review at this head; .* \(1 resolved by the author\)/);
  // The author resolves with a note: the note is a thread comment after your review.
  const withNote = { ...resolvedThread("octo-author"), comments: { nodes: [reply("me", "2026-06-01T06:00:00Z"), reply("octo-author", "2026-06-03T00:00:00Z")] } };
  assert.equal(toItem(pr({ reviewThreads: { nodes: [withNote] } }), "me", 0, FOLLOW).mode, "followup");
  const bot = toItem(pr({ reviews: { nodes: [review("me", "APPROVED", HEAD, MINE_AT), { ...review("ci-helper[bot]", "COMMENTED", HEAD, "2026-06-03T00:00:00Z"), author: { login: "ci-helper[bot]", __typename: "Bot" } }] }, reviewThreads: { nodes: [resolvedThread("octo-author")] } }), "me", 0, FOLLOW);
  assert.equal(bot.skip, "you reviewed this head", "a bot's review is not new content");
});

test("another person's bare re-approval after ours (no body, no inline comments) starts no follow-up and is no reply", () => {
  const bare = { ...review("octo-peer", "APPROVED", HEAD, "2026-06-03T00:00:00Z"), body: "", comments: { totalCount: 0 } };
  const it = toItem(pr({ reviews: { nodes: [review("me", "APPROVED", HEAD, MINE_AT), bare] } }), "me", 0, FOLLOW);
  assert.notEqual(it.mode, "followup");
  assert.ok(it.skip, "stays skipped: reviewed at this head, nothing to answer");
  assert.equal(it.attention, undefined, "not counted as a reply");
});

test("a review with words, inline comments, or a changes-requested still counts; one read without its body counts as before", () => {
  const at = "2026-06-03T00:00:00Z";
  const cases = [
    { ...review("octo-peer", "APPROVED", HEAD, at), body: "one question below", comments: { totalCount: 0 } },
    { ...review("octo-peer", "COMMENTED", HEAD, at), body: "", comments: { totalCount: 2 } },
    { ...review("octo-peer", "CHANGES_REQUESTED", HEAD, at), body: "", comments: { totalCount: 0 } },
    review("octo-peer", "APPROVED", HEAD, at),
  ];
  for (const r of cases) {
    const it = toItem(pr({ reviews: { nodes: [review("me", "APPROVED", HEAD, MINE_AT), r] } }), "me", 0, FOLLOW);
    assert.equal(it.mode, "followup", JSON.stringify(r));
  }
});

test("a new reply moves the follow-up generation; the same replies keep it", () => {
  const one = [reply("octo-author", "2026-06-03T00:00:00Z")];
  const g1 = toItem(pr({ comments: { nodes: one } }), "me", 0, FOLLOW).generation;
  assert.equal(toItem(pr({ comments: { nodes: one } }), "me", 0, FOLLOW).generation, g1);
  const g2 = toItem(pr({ comments: { nodes: [...one, reply("octo-peer", "2026-06-05T00:00:00Z")] } }), "me", 0, FOLLOW).generation;
  assert.notEqual(g2, g1);
  assert.equal(g2, `${HEAD}:followup:2026-06-05T00:00:00Z`);
});

test("a follow-up is not held for another person's review at this head; a push makes it a review again", () => {
  const reviews = { nodes: [review("me", "COMMENTED", HEAD, MINE_AT), review("octo-peer", "APPROVED", HEAD, "2026-06-03T00:00:00Z")] };
  const it = toItem(pr({ reviews, reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }] } }), "me", 0, FOLLOW);
  assert.equal(it.mode, "followup");
  assert.equal(it.hold, undefined);
  const pushed = toItem(pr({ headRefOid: "h2", comments: { nodes: [reply("octo-author", "2026-06-03T00:00:00Z")] } }), "me", 0, FOLLOW);
  assert.equal(pushed.mode, undefined);
  assert.equal(pushed.generation, "h2");
});

test("--followup is a flag; the query asks for thread resolution and re-requests only with it", () => {
  assert.equal(parseArgs(["--query", "x", "--followup"], {}).opts.followup, true);
  assert.equal(parseArgs(["--query", "x"], {}).opts.followup, false);
  assert.match(prFields({ followup: true }), /resolvedBy \{ login \}/);
  assert.match(prFields({ followup: true }), /REVIEW_REQUESTED_EVENT/);
  assert.doesNotMatch(prFields(), /resolvedBy|timelineItems/);
  assert.equal(followupOf(pr(), "me", null), null, "no review of yours, nothing to follow up");
});

// ------------------------------------------------------------ the loop

const RAW = {
  schema: "hud.loop/1",
  title: "example",
  every: "20m",
  caps: { per_day: 20, concurrent: 5, attempts: 2 },
  discover: ["true"],
  // A review's mark, as the review skill leaves one: the head it reviewed.
  done: {
    file: "out/{number}.json",
    equals: { head: "{head}" },
    modes: { followup: { file: "out/{number}.followup.json", equals: { followup: "{generation}", phase: ["rendered", "posted"] } } },
  },
};
/** An act that writes the follow-up mark from what the loop handed it: {mode} and HUD_LOOP_GENERATION. */
const FOLLOWUP_ACT = {
  cmd: [
    "node",
    "-e",
    "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/'+process.argv[1]+'.followup.json',JSON.stringify({followup:process.env.HUD_LOOP_GENERATION,mode:process.argv[2],env:process.env.HUD_REVIEW_MODE,budget:process.argv[3]||null,phase:'rendered'}));console.log(JSON.stringify({total_cost_usd:0.4}))",
    "{number}",
    "{mode}",
  ],
  timeout: "1m",
  cost_field: "total_cost_usd",
};

function loopTree(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-followup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "loops"));
  fs.mkdirSync(path.join(root, "out"));
  // The operator's review of this head is already on disk.
  fs.writeFileSync(path.join(root, "out/9.json"), JSON.stringify({ head: HEAD, phase: "posted" }));
  fs.writeFileSync(path.join(root, "loops/example.json"), JSON.stringify({ ...RAW, act: FOLLOWUP_ACT, ...over }));
  return root;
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
const followupItem = (replies) => toItem(pr({ comments: { nodes: replies } }), "me", 0, FOLLOW);

test("done.modes is checked, and an item's mode picks its done test", () => {
  assert.deepEqual(validateDef({ ...RAW, act: FOLLOWUP_ACT }, "example").errors, []);
  const bad = validateDef({ ...RAW, act: FOLLOWUP_ACT, done: { ...RAW.done, modes: { followup: { file: 3, equals: [], awaiting: { equals: {} } } } } }, "example").errors;
  for (const k of ["modes.followup.file", "modes.followup.equals", "modes.followup.awaiting"]) assert.ok(bad.some((e) => e.includes(k)), k);
  assert.ok(validateDef({ ...RAW, act: FOLLOWUP_ACT, done: { ...RAW.done, modes: [] } }, "example").errors.some((e) => e.includes("done.modes")));
  const def = validateDef({ ...RAW, act: FOLLOWUP_ACT }, "example").def;
  assert.equal(doneFor(def, { mode: "followup" }).file, "out/{number}.followup.json");
  assert.equal(doneFor(def, { mode: "full" }).file, "out/{number}.json");
  assert.equal(doneFor(def, {}).file, "out/{number}.json");
  assert.equal(doneFor(def, { mode: "constructor" }).file, "out/{number}.json", "only the loop's own modes");
});

test("a follow-up runs once per generation; a second reply re-arms it", async (t) => {
  const root = loopTree(t);
  const first = followupItem([reply("octo-author", "2026-06-03T00:00:00Z")]);
  const p1 = await tickAndSettle(root, [first]);
  assert.deepEqual(p1.dispatch.map((d) => [d.item.id, d.mode]), [["o/r#9", "followup"]]);
  const mark = JSON.parse(fs.readFileSync(path.join(root, "out/9.followup.json"), "utf8"));
  assert.deepEqual([mark.followup, mark.mode, mark.env], [first.generation, "followup", "followup"], "HUD_LOOP_GENERATION, {mode} and HUD_REVIEW_MODE");
  assert.equal(readState(root).items["o/r#9"].status, "done");

  const again = await tickAndSettle(root, [followupItem([reply("octo-author", "2026-06-03T00:00:00Z")])]);
  assert.equal(again.dispatch.length, 0, "the same replies read again: done at this generation");
  assert.match(again.skipped.find((s) => s.id === "o/r#9").reason, /done at this generation/);

  const second = followupItem([reply("octo-author", "2026-06-03T00:00:00Z"), reply("octo-author", "2026-06-06T00:00:00Z")]);
  const p3 = await tickAndSettle(root, [second]);
  assert.deepEqual(p3.dispatch.map((d) => [d.item.id, d.mode, d.item.generation]), [["o/r#9", "followup", `${HEAD}:followup:2026-06-06T00:00:00Z`]]);
  const acts = readActs(root, "example");
  assert.deepEqual(acts.map((a) => [a.mode, a.outcome, a.cost_usd]), [["followup", "done", 0.4], ["followup", "done", 0.4]], "cost reported through act.cost_field like any act");

  // Nothing new since: the command says skipped, and the loop does not act.
  const quiet = await tickAndSettle(root, [toItem(pr(), "me", 0, FOLLOW)]);
  assert.equal(quiet.dispatch.length, 0);
  assert.equal(quiet.skipped.find((s) => s.id === "o/r#9").reason, "you reviewed this head");
});

test("{mode} is followup even with act.triage configured and a mode in vars; triage is not asked", async (t) => {
  const root = loopTree(t, { vars: { mode: "--default" }, act: { ...FOLLOWUP_ACT, triage: { cmd: ["triage-stub"], small_lines: 150, small_mode: "fast" } } });
  const calls = [];
  const runTriage = async (argv, input) => {
    calls.push(input.id);
    return { code: 0, stdout: JSON.stringify({ mode: "skip", why: "looks done" }), stderr: "" };
  };
  const p = await tickAndSettle(root, [followupItem([reply("octo-author", "2026-06-03T00:00:00Z")])], { runTriage });
  assert.deepEqual(p.dispatch.map((d) => d.mode), ["followup"]);
  assert.deepEqual(calls, [], "triage never ran for an item that named its mode");
  const mark = JSON.parse(fs.readFileSync(path.join(root, "out/9.followup.json"), "utf8"));
  assert.deepEqual([mark.mode, mark.env], ["followup", "followup"]);
  assert.equal(readState(root).items["o/r#9"].triage, undefined);
});

test("without done.modes a follow-up item reads done by the review's own mark: nothing runs, nothing spent", async (t) => {
  const root = loopTree(t, { done: { file: "out/{number}.json", equals: { head: "{head}" } } });
  const p = await tickAndSettle(root, [followupItem([reply("octo-author", "2026-06-03T00:00:00Z")])]);
  assert.equal(p.dispatch.length, 0);
  assert.match(p.skipped[0].reason, /done at this generation/);
});

test("lanes, caps and holds apply to a follow-up as to any item", () => {
  const def = validateDef({ ...RAW, act: FOLLOWUP_ACT, lanes: [{ name: "svc-a", match: { paths: ["svc/a/"] } }], caps: { per_day: 1, concurrent: 5, attempts: 2 } }, "example").def;
  const now = new Date("2026-06-10T12:00:00Z");
  const f = followupItem([reply("octo-author", "2026-06-03T00:00:00Z")]);
  const other = { id: "o/r#10", generation: "g", number: 10, head: "x", paths: ["elsewhere/y.go"] };
  const p = plan(def, emptyState("example"), [other, f], now, { doneAlready: () => false });
  assert.deepEqual(p.dispatch.map((d) => [d.item.id, d.lane]), [["o/r#9", "svc-a"]], "ranked by its lane, ahead of other");
  assert.match(p.skipped.find((s) => s.id === "o/r#10").reason, /daily cap of 1 reached/, "and it spends the daily cap");

  const held = plan(def, emptyState("example"), [{ ...f, hold: "2 checks still running; reviewed once green", hold_kind: "ci" }], now, { doneAlready: () => false });
  assert.equal(held.dispatch.length, 0);
  assert.match(held.skipped[0].reason, /held: 2 checks still running/);

  const capped = validateDef({ ...RAW, act: FOLLOWUP_ACT, caps: { per_day: 20, concurrent: 1, attempts: 2 } }, "example").def;
  const busy = emptyState("example");
  busy.items["o/r#1"] = { status: "running", pid: process.pid, started: now.toISOString() };
  const full = plan(capped, busy, [f], now, { doneAlready: () => false });
  assert.match(full.skipped.find((s) => s.id === "o/r#9").reason, /no free slot/);

  const hours = validateDef({ ...RAW, act: FOLLOWUP_ACT, hours: { days: [1], from: "09:00", to: "10:00", tz: "UTC" } }, "example").def;
  assert.equal(plan(hours, emptyState("example"), [f], new Date("2026-06-13T12:00:00Z"), { doneAlready: () => false }).skipped[0].reason, "outside hours");

  const holdOther = validateDef({ ...RAW, act: FOLLOWUP_ACT, other: "hold" }, "example").def;
  assert.match(plan(holdOther, emptyState("example"), [f], now, { doneAlready: () => false }).skipped[0].reason, /other is not acted on/);
});

test("a lane matching modes gives follow-ups their own vars, such as a small budget", async (t) => {
  const root = loopTree(t, {
    vars: { budget: "15" },
    lanes: [{ name: "followups", match: { modes: ["followup"] }, vars: { budget: "1" } }],
    act: { ...FOLLOWUP_ACT, cmd: [...FOLLOWUP_ACT.cmd, "{budget}"] },
  });
  assert.deepEqual(validateDef(JSON.parse(fs.readFileSync(path.join(root, "loops/example.json"), "utf8")), "example").errors, []);
  const p = await tickAndSettle(root, [followupItem([reply("octo-author", "2026-06-03T00:00:00Z")])]);
  assert.deepEqual(p.dispatch.map((d) => d.lane), ["followups"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "out/9.followup.json"), "utf8")).budget, "1");
  assert.ok(validateDef({ ...RAW, act: FOLLOWUP_ACT, lanes: [{ name: "x", match: { modes: "followup" } }] }, "example").errors.some((e) => e.includes("match.modes")));
});
