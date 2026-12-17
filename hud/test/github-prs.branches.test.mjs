// The pull-request command's decision branches, one behaviour per test: the
// skip/hold rules, the follow-up, the CI hold, the arguments and the GraphQL
// reserve. Each asserts what the item (or the error) says, never how it got
// there. The broad scenarios live in loop.test.mjs and loop-followup.test.mjs;
// these fill in the branches those leave unexercised.

import { test } from "node:test";
import assert from "node:assert/strict";

import { checkQuota, ciHold, followupOf, merge, parseArgs, toItem } from "../loops/github-prs.mjs";

const pr = (over = {}) => ({
  url: "https://github.com/o/r/pull/9",
  number: 9,
  title: "a thing",
  body: "",
  isDraft: false,
  createdAt: "2026-06-01T00:00:00Z",
  additions: 10,
  deletions: 2,
  headRefOid: "h1",
  headRefName: "branch",
  author: { login: "pat", __typename: "User" },
  repository: { nameWithOwner: "o/r" },
  files: { nodes: [] },
  reviews: { nodes: [] },
  comments: { nodes: [] },
  reviewThreads: { nodes: [] },
  ...over,
});
const review = (login, state, at, oid = "h1") => ({ author: { login, __typename: "User" }, state, submittedAt: at, commit: { oid } });
const comment = (login, at) => ({ author: { login, __typename: "User" }, createdAt: at });
const opts = { teams: [] };

// ------------------------------------------------------------------ toItem

test("toItem: a search result that is not a pull request is no item", () => {
  assert.equal(toItem({}, "me", 0, opts), null);
});

test("merge: a non-pull-request search result is left out, not an empty item", () => {
  const items = merge([{ data: { viewer: { login: "me" }, search: { nodes: [{}, pr()] } }, weight: 0 }], opts);
  assert.deepEqual(items.map((i) => i.id), ["o/r#9"]);
});

test("toItem: a review thread with no comments counts no replies", () => {
  const it = toItem(pr({ reviews: { nodes: [review("me", "COMMENTED", "2026-06-02T00:00:00Z", "h0")] }, reviewThreads: { nodes: [{}] } }), "me", 0, opts);
  assert.equal(it.replies, 0);
});

test("toItem: changed_lines counts deletions alone when additions are missing", () => {
  assert.equal(toItem(pr({ additions: undefined, deletions: 4 }), "me", 0, opts).changed_lines, 4);
});

test("toItem: changed_lines counts additions alone when deletions are missing", () => {
  assert.equal(toItem(pr({ additions: 7, deletions: undefined }), "me", 0, opts).changed_lines, 7);
});

test("toItem: a stale block with no replies says only where it stands", () => {
  const it = toItem(pr({ headRefOid: "h2222222", reviews: { nodes: [review("me", "CHANGES_REQUESTED", "2026-06-02T00:00:00Z", "h111111111")] } }), "me", 0, opts);
  assert.equal(it.attention, "your changes-requested review stands at h111111; the head is now h222222");
});

test("toItem: a stale block counts several replies as replies", () => {
  const it = toItem(
    pr({ headRefOid: "h2222222", reviews: { nodes: [review("me", "CHANGES_REQUESTED", "2026-06-02T00:00:00Z", "h111111111")] }, comments: { nodes: [comment("pat", "2026-06-03T00:00:00Z"), comment("pat", "2026-06-04T00:00:00Z")] } }),
    "me",
    0,
    opts,
  );
  assert.match(it.attention, /, 2 replies since$/);
});

test("toItem: a follow-up's generation names a resolved thread with no path or line as ?@?", () => {
  const thread = { isResolved: true, resolvedBy: { login: "sam" }, opener: { nodes: [{ author: { login: "me" } }] }, comments: { nodes: [] } };
  const it = toItem(pr({ reviews: { nodes: [review("me", "COMMENTED", "2026-06-02T00:00:00Z")] }, reviewThreads: { nodes: [thread] } }), "me", 0, { ...opts, followup: true });
  assert.equal(it.generation, "h1:followup:2026-06-02T00:00:00Z:resolved:?@?");
});

test("toItem: an approval at the head is not held on a team request when no --team is named at all", () => {
  const it = toItem(pr({ reviews: { nodes: [review("sam", "APPROVED", "2026-06-02T00:00:00Z")] }, reviewRequests: { nodes: [{ requestedReviewer: { combinedSlug: "org/owners" } }] } }), "me", 0, {});
  assert.equal(it.hold, undefined);
});

// ------------------------------------------------------------------- RULES

test("rule reviewed-at-head-waiting-on-you: another person's changes-requested is named as such", () => {
  const it = toItem(pr({ reviews: { nodes: [review("sam", "CHANGES_REQUESTED", "2026-06-02T00:00:00Z")] }, reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }] } }), "me", 0, opts);
  assert.equal(it.hold, "sam requested changes at this head; still waiting on you");
});

test("rule asked: an approval note is appended to replies already announced", () => {
  // Your comment at an older head, then sam's approval at this one: one reply
  // since your review, and the ask notes the approval after it.
  const reviews = { nodes: [review("me", "COMMENTED", "2026-06-01T00:00:00Z", "h0"), review("sam", "APPROVED", "2026-06-02T00:00:00Z")] };
  const it = toItem(pr({ reviews }), "me", 0, { ...opts, requested: true });
  assert.equal(it.attention, "1 reply since your last review; asked: sam's approval at this head does not hold an ask");
});

// -------------------------------------------------------------- followupOf

test("followupOf: a pull request whose author is gone still reads a reply", () => {
  const f = followupOf({ author: null, comments: { nodes: [comment("sam", "2026-06-03T00:00:00Z")] } }, "me", "2026-06-02T00:00:00Z");
  assert.deepEqual(f.replies, [{ by: "sam", at: "2026-06-03T00:00:00Z", kind: "comment" }]);
});

test("followupOf: a pull request with none of its connections has nothing new", () => {
  assert.equal(followupOf({}, "me", "2026-06-02T00:00:00Z"), null);
});

test("followupOf: a thread with no comments adds no reply", () => {
  assert.equal(followupOf({ reviewThreads: { nodes: [{}] } }, "me", "2026-06-02T00:00:00Z"), null);
});

test("followupOf: a resolution by the author of a thread with no path or line is flagged with ?", () => {
  const thread = { isResolved: true, resolvedBy: { login: "pat" }, opener: { nodes: [{ author: { login: "me" } }] } };
  const f = followupOf({ author: { login: "pat" }, reviewThreads: { nodes: [thread] } }, "me", "2026-06-02T00:00:00Z");
  assert.deepEqual(f.flags, ["your thread at ? was resolved by the author pat, not by you"]);
});

test("followupOf: a resolved thread without a path or line records them as null", () => {
  const thread = { isResolved: true, resolvedBy: { login: "sam" }, opener: { nodes: [{ author: { login: "me" } }] } };
  const f = followupOf({ reviewThreads: { nodes: [thread] } }, "me", "2026-06-02T00:00:00Z");
  assert.deepEqual(f.resolved, [{ path: null, line: null, by: "sam", by_author: false }]);
});

// ------------------------------------------------------------------ ciHold

test("ciHold: no contexts at all hold nothing", () => {
  assert.equal(ciHold(null), null);
});

test("ciHold: a nameless failing check is still counted", () => {
  assert.equal(ciHold([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }]), "checks failing: ; reviewed once green");
});

test("ciHold: a completed check with a conclusion neither passed nor failed counts as running", () => {
  assert.equal(ciHold([{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "STALE" }]), "1 check still running; reviewed once green");
});

test("ciHold: several running checks are counted in the plural", () => {
  const running = { __typename: "CheckRun", name: "build", status: "IN_PROGRESS" };
  assert.equal(ciHold([running, { ...running, name: "test" }]), "2 checks still running; reviewed once green");
});

// --------------------------------------------------------------- parseArgs

test("parseArgs: --pr with no value is refused", () => {
  assert.throws(() => parseArgs(["--pr"], {}), /--pr takes owner\/repo#N, not undefined/);
});

test("parseArgs: a --weight that is not a number weighs 0", () => {
  assert.equal(parseArgs(["--query", "q", "--weight", "heavy"], {}).queries[0].weight, 0);
});

test("parseArgs: --skip-reviewed-at-head turns the skip on", () => {
  assert.equal(parseArgs(["--query", "q", "--skip-reviewed-at-head"], {}).opts.skipReviewedAtHead, true);
});

test("parseArgs: --group with no value is refused", () => {
  assert.throws(() => parseArgs(["--query", "q", "--group"], {}), /--group takes org\/slug/);
});

test("parseArgs: --group that is not org/slug is refused", () => {
  assert.throws(() => parseArgs(["--query", "q", "--group", "owners"], {}), /--group takes org\/slug, not owners/);
});

test("parseArgs: --team with no value is refused", () => {
  assert.throws(() => parseArgs(["--query", "q", "--team"], {}), /--team takes org\/slug/);
});

test("parseArgs: --team that is not org/slug is refused", () => {
  assert.throws(() => parseArgs(["--query", "q", "--team", "owners"], {}), /--team takes org\/slug, not owners/);
});

test("parseArgs: --bot-max-lines sets the bot size limit", () => {
  assert.equal(parseArgs(["--query", "q", "--bot-max-lines", "50"], {}).opts.botMaxLines, 50);
});

test("parseArgs: an unknown argument is refused", () => {
  assert.throws(() => parseArgs(["--query", "q", "--frobnicate"], {}), /unknown argument --frobnicate/);
});

test("parseArgs: no query at all is refused", () => {
  assert.throws(() => parseArgs([], {}), /give at least one --query or --pr/);
});

test("parseArgs: a --query with no value is refused", () => {
  assert.throws(() => parseArgs(["--query"], {}), /give at least one --query or --pr/);
});

// -------------------------------------------------------------- checkQuota

test("checkQuota: a low budget with no reset time names the next hour", async () => {
  await assert.rejects(checkQuota(500, async () => ({ remaining: 10, limit: 5000 })), /left until the next hour UTC/);
});

test("checkQuota: a low budget with no limit says ?", async () => {
  await assert.rejects(checkQuota(500, async () => ({ remaining: 10, reset: 0 })), /10 of \? left until 00:00 UTC/);
});

test("toItem: a hold names each person's standing decision at the head, not the first review GitHub lists", () => {
  const waiting = { reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }] } };
  const changed = toItem(pr({ ...waiting, reviews: { nodes: [review("sam", "APPROVED", "2026-06-01T01:00:00Z"), review("sam", "CHANGES_REQUESTED", "2026-06-01T02:00:00Z")] } }), "me", 0, opts);
  assert.equal(changed.hold, "sam requested changes at this head; still waiting on you", "sam's later block is what stands");
  assert.equal(changed.hold_review, "requested changes");
  const dismissed = toItem(pr({ ...waiting, reviews: { nodes: [review("sam", "APPROVED", "2026-06-01T01:00:00Z"), review("sam", "DISMISSED", "2026-06-01T02:00:00Z")] } }), "me", 0, opts);
  assert.equal(dismissed.hold, undefined, "a dismissed approval holds nothing");
  const block = toItem(pr({ ...waiting, reviews: { nodes: [review("ann", "APPROVED", "2026-06-01T01:00:00Z"), review("sam", "CHANGES_REQUESTED", "2026-06-01T02:00:00Z")] } }), "me", 0, opts);
  assert.equal(block.hold_by, "sam", "a block is named before an approval");
});
