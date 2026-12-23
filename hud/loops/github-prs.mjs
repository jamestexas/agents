#!/usr/bin/env node
// A `discover` command for hud loop: open pull requests from GitHub searches,
// printed as loop items (a JSON array). Read-only; it asks GitHub through `gh`.
//
//   node github-prs.mjs --query "<search>" | --pr owner/repo#N [--weight N] [...]
//                       [--team org/slug] [--group org/slug] [--skip-reviewed-at-head] [--bot-max-lines N]
//                       [--ci] [--review-gated <regex>] [--requested]
//                       [--request-source slack|hand] [--despite-changes-requested]
//                       [--followup]
//
// Each --query is a GitHub search ("is:open is:pr review-requested:@me"), and
// each --pr names one pull request (found while it is open); a
// --weight after it ranks that query's pull requests above lighter ones in
// the same lane. A pull request found by several queries keeps its heaviest
// weight.
//
// An item's generation is its head commit: only a push makes new work. Replies
// from people (not bots, not you) since your own last review are counted into
// `replies` and announced as `attention`, which the loop reports and never
// acts on: a reply wants a person's answer, not another review.
//
// With --followup, that answer can be drafted: a head you already reviewed
// whose author (or anyone but a bot or you) replied since, re-requested your
// review, is an item again, with
// `mode: "followup"` and the generation `<head>:followup:<latest activity>`.
// The act reads the replies, not the code (the review skill's followup
// mode). With nothing new since your review it stays skipped: a thread of
// yours resolved since, with no new comment, is not new (GitHub records no
// comment and no time for it, and there is nothing to answer).
//
// Skipped, with the reason, rather than left out, so the loop can say why:
// drafts; your own pull requests; one you already reviewed at its head; with
// --skip-reviewed-at-head, one another person already reviewed at its head
// when nothing waits on you; with --bot-max-lines, a bot's pull request larger
// than N changed lines.
//
// With --group org/slug (repeatable), each item lists in `groups` the named
// teams its author belongs to, for a loop's lanes to match on.
//
// Held, not skipped: one another person reviewed at its head while a review
// request to you, or to a --team you named, is still pending. That wants your
// call (often a quick approval), not another full review.
//
// With --requested, or HUD_LOOP_REQUEST=1 in the environment (the loop sets
// it when it runs its `request` command), the item was asked for:
// --skip-reviewed-at-head does not apply to it, and the --ci hold still does.
// Another person's approval at the head never holds it, whoever asked: an
// ask usually comes because of that approval ("I have one, I need yours").
// It is noted in `attention`. Another person's changes-requested at the head
// holds it, waiting on new commits (a push re-arms the request), unless
// --despite-changes-requested (HUD_LOOP_DESPITE_CHANGES_REQUESTED=1).
// --request-source (HUD_LOOP_REQUEST_SOURCE, which the loop sets) says who
// asked, slack or hand; holds treat both the same.
// A hand request (not a Slack ask) for a head you already reviewed, with
// nothing new to follow up, is not skipped: it is a full review (mode FULL_REVIEW_MODE, `--engage --fresh`, `rerun`), at
// the generation `<head>:again:<when asked>` (HUD_LOOP_REQUEST_AT, which the
// loop sets), so one request runs it once and the loop's done test, which the
// old review's mark would satisfy, is not what decides it.
// A changes-requested at an older head holds nothing: the review checks
// whether it was addressed.
//
// Which of these applies is decided by RULES, below: the skip/hold policy as
// one ordered table, first match wins, each rule with a one-line why. The
// paragraphs above describe the rules; RULES is their precedence.
//
// Each item carries additions, deletions and changed_lines, a short
// body_excerpt and a reviews_summary, for a loop's act.triage.
//
// With --ci, also held while the head's checks are failing or still running.
// A red pull request is the author's to fix first, and a review of it can only
// end in "fix CI"; one whose checks still run is likely to be pushed to again.
// Either way the review would be of the wrong commit or say less than it
// could, so it waits for green and the hold lifts on the next pass. A check
// that waits on a review (a codeowners or approval gate; --review-gated sets
// which names) does not count: it waits on the review itself.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SNAPSHOT_FILE, SNAPSHOT_SCHEMA, readSnapshotFile } from "../loop/snapshot.mjs";
import { loopRecorder } from "../loop/fallbacks.mjs";
import { FULL_REVIEW_MODE } from "../loop/config.mjs";
import { asOperator, withOperator } from "../operator.mjs";

const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;
/** How much of a pull request's description an item carries. */
const BODY_EXCERPT = 600;

/**
 * The fields asked for each pull request. With --followup, each review thread
 * also says whether it is resolved, by whom, where, and who opened it, and
 * the last few review requests say when they were made: what a follow-up
 * needs, asked only by a loop that runs follow-ups.
 */
export function prFields({ followup = false, ci = false } = {}) {
  const thread = followup
    ? "isResolved resolvedBy { login } path line opener: comments(first: 1) { nodes { author { login __typename } } } comments(last: 20) { nodes { author { login __typename } createdAt } }"
    : "comments(last: 20) { nodes { author { login __typename } createdAt } }";
  // With --ci, every check on the head comes with the search: a connection
  // of one commit's checks adds a fraction of a point to a page, where asking
  // per pull request cost a request each.
  const rollup = ci ? `statusCheckRollup { state ${CONTEXTS} }` : "statusCheckRollup { state }";
  return `
      id url number title body state isDraft createdAt updatedAt additions deletions headRefOid headRefName
      author { login __typename }
      repository { nameWithOwner }
      files(first: 100) { nodes { path } }
      commits(last: 1) { nodes { commit { committedDate ${rollup} } } }
      reviewRequests(first: 50) { nodes { requestedReviewer { ... on User { login } ... on Team { combinedSlug } } } }
      reviews(last: 50) { nodes { author { login __typename } state submittedAt url commit { oid } body comments { totalCount } } }
      comments(last: 50) { nodes { author { login __typename } createdAt } }
      reviewThreads(last: 50) { nodes { ${thread} } }${
        followup ? "\n      timelineItems(last: 10, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } } }" : ""
      }`;
}

/** Every check on a head: the statusCheckRollup's contexts, as ciHold reads them. */
const CONTEXTS = `contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name status conclusion }
      ... on StatusContext { context state }
    } }`;

/**
 * Results per page. Each result carries its files, reviews, comments and
 * thread comments, so a page of 50 makes GitHub time out (504) on a busy
 * search; 20 answers in a few seconds.
 */
const PAGE = 20;
/**
 * Results per page of an incremental search (updated since the last pass).
 * GraphQL charges a page by the results it asks for, not the ones it gets,
 * and a five-minute window rarely holds more than a few: a smaller page
 * costs a quarter as much, and a busy window just reads another page.
 */
const SINCE_PAGE = 5;

const searchQuery = (o, first = PAGE) => `query($q: String!, $after: String) {
  viewer { login }
  rateLimit { cost }
  search(query: $q, type: ISSUE, first: ${first}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { ${prFields(o)} } }
  }
}`;

/** Search results read per query, at most: pages of 50 until there are no more or this many. */
export const MAX_RESULTS = 300;

const oneQuery = (o) => `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${prFields(o)} } }
}`;

const PR_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;

/** Every check on a pull request's head, asked for only when its rollup is not green. */
const CHECKS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { commits(last: 1) { nodes { commit {
    statusCheckRollup { ${CONTEXTS} }
  } } } } }
}`;

/**
 * Where the canonical check and bot rules live: the review skill's plain data
 * file, read at runtime as JSON (never imported as code: hud/ imports nothing
 * from outside itself). The review scripts read the same file, so the two
 * cannot drift. See LOOPS.md, "Check and bot rules".
 */
export const CHECKS_FILE = new URL("../../skills/review/data/checks.json", import.meta.url);

/**
 * The rules this command keeps for a hud installed without the skills beside
 * it, or a data file it cannot read: today's values of that file. A test pins
 * them to it, so a change there that is not made here fails.
 */
const BUILTIN_RULES = {
  review_gated: "codeowners|review[- ]?gate|approval|approved",
  review_gated_flags: "i",
  failing_states: ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"],
  passing_states: ["SUCCESS", "NEUTRAL", "SKIPPED"],
  bot_login_suffixes: ["[bot]", "-app"],
  bot_login_names: ["reviewbot", "autorev", "depthfirst", "github-actions", "dependabot"],
};

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const strings = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x) ? v : null;
const regex = (src, flags) => {
  try {
    return typeof src === "string" && src ? new RegExp(src, typeof flags === "string" ? flags : "") : null;
  } catch {
    return null;
  }
};

/**
 * The check and bot rules from `file` (CHECKS_FILE by default): `source` is
 * "file" when it was read and parsed, else "builtin". A field missing or
 * malformed in a file that parsed keeps its built-in value. Pure but for the
 * one read.
 */
export function loadCheckRules(file = CHECKS_FILE) {
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    data = null;
  }
  const source = data && typeof data === "object" && !Array.isArray(data) ? "file" : "builtin";
  const d = source === "file" ? data : {};
  const b = BUILTIN_RULES;
  const suffixes = strings(d.bot_login_suffixes) ?? b.bot_login_suffixes;
  const names = strings(d.bot_login_names) ?? b.bot_login_names;
  return {
    source,
    reviewGated: regex(d.review_gated, d.review_gated_flags ?? b.review_gated_flags) ?? new RegExp(b.review_gated, b.review_gated_flags),
    failing: new Set(strings(d.failing_states) ?? b.failing_states),
    passing: new Set(strings(d.passing_states) ?? b.passing_states),
    // As the review skill's bots.mjs builds it: a suffix at the end, or a
    // name at the start followed by a word boundary, case ignored.
    botLogin: new RegExp(`((${suffixes.map(escapeRe).join("|")})$|^(${names.map(escapeRe).join("|")})\\b)`, "i"),
  };
}

const CHECK_RULES = loadCheckRules();

/** Checks that wait on a review: they turn green when the approval lands, so they never hold one. */
export const REVIEW_GATED = CHECK_RULES.reviewGated;

const FAILED = CHECK_RULES.failing;
const PASSED = CHECK_RULES.passing;

/**
 * Why a head's checks hold its review, or null when they do not: failing
 * checks first (the author's to fix), then running ones. Pure. `contexts` is
 * always a list: headChecks answers [] when GitHub returns none.
 */
export function ciHold(contexts, reviewGated = REVIEW_GATED) {
  const failing = [];
  let running = 0;
  for (const c of contexts) {
    const name = c.name ?? c.context ?? "";
    if (reviewGated.test(name)) continue;
    const done = c.__typename === "StatusContext" ? !["PENDING", "EXPECTED"].includes(c.state) : c.status === "COMPLETED";
    const result = c.__typename === "StatusContext" ? c.state : c.conclusion;
    if (!done) running += 1;
    else if (FAILED.has(result)) failing.push(name);
    else if (!PASSED.has(result)) running += 1;
  }
  if (failing.length) return `checks failing: ${failing.slice(0, 3).join(", ")}${failing.length > 3 ? ` and ${failing.length - 3} more` : ""}; reviewed once green`;
  if (running) return `${running} check${running === 1 ? "" : "s"} still running; reviewed once green`;
  return null;
}

/**
 * GraphQL points a pass leaves untouched for you. The hourly GraphQL budget
 * is per account, shared by this loop, `gh` at your prompt and every other
 * tool; a pass that would start below this many remaining fails instead,
 * naming the reset, so the loop never spends the last of it.
 */
export const GRAPHQL_RESERVE = 500;

/**
 * Refuses a pass when the account's GraphQL budget is below the reserve.
 * `quota` answers { remaining, limit, reset } (reset in epoch seconds); an
 * answer it cannot get is not a reason to stop, so the pass goes ahead.
 * Both ways round are fallbacks and go to `fallback` (the loop's ledger):
 * reserve_check_skipped when no reading came, discovery_skipped_reserve when
 * the pass is refused.
 */
export async function checkQuota(reserve, quota, { fallback = () => {} } = {}) {
  if (!reserve) return;
  let q;
  try {
    q = await quota();
  } catch (e) {
    fallback({ kind: "reserve_check_skipped", from: "reserve check", to: "pass without it", reason: `no GraphQL budget reading: ${e?.message ?? e}`, changed_outcome: false });
    return;
  }
  if (!q || !Number.isFinite(q.remaining)) {
    fallback({ kind: "reserve_check_skipped", from: "reserve check", to: "pass without it", reason: "no GraphQL budget reading could be taken", changed_outcome: false });
    return;
  }
  if (q.remaining >= reserve) return;
  const at = Number.isFinite(q.reset) ? new Date(q.reset * 1000).toISOString().slice(11, 16) : "the next hour";
  const message = `GitHub GraphQL budget low: ${q.remaining} of ${q.limit ?? "?"} left until ${at} UTC; this pass leaves the rest for you (--graphql-reserve ${reserve})`;
  fallback({ kind: "discovery_skipped_reserve", from: "discovery pass", to: "skipped", reason: message, changed_outcome: false });
  throw new Error(message);
}

/** The query that asks GraphQL for its own budget. */
export const RATE_LIMIT_QUERY = "query { rateLimit { limit remaining resetAt } }";

/**
 * `{ remaining, limit, reset }` (reset in epoch seconds) from GraphQL's
 * `rateLimit { limit remaining resetAt }`, or null when that is not what
 * came back.
 */
export function quotaFromRateLimit(r) {
  if (!r || !Number.isFinite(r.remaining)) return null;
  const reset = Date.parse(r.resetAt ?? "");
  return { remaining: r.remaining, limit: Number.isFinite(r.limit) ? r.limit : null, reset: Number.isFinite(reset) ? Math.floor(reset / 1000) : null };
}

/**
 * The account's GraphQL budget, as GraphQL itself counts it. Not `gh api
 * rate_limit`: its graphql bucket has been seen reporting thousands of
 * points left while GraphQL refused every query and its own rateLimit said
 * 0, so it is not the budget queries are charged against. The rateLimit
 * query still answers when the budget is spent. `run(args)` resolves gh's
 * stdout.
 */
export async function graphqlQuota(run = ghStdout) {
  const out = await run(["api", "graphql", "-f", `query=${RATE_LIMIT_QUERY}`, "--jq", ".data.rateLimit"]);
  return quotaFromRateLimit(JSON.parse(out));
}

function ghStdout(args) {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

/**
 * The lowest GraphQL budget any reading still in force has shown. GitHub has
 * been seen answering one token's rateLimit from two budgets at random (one
 * with thousands left, one at 0, each with its own reset), so a single
 * reading proves nothing: a 0 holds until its own reset, whatever a later
 * reading says. `reads` fresh readings are taken (a failed one is skipped),
 * added to those kept in `file` (when given) whose reset has not passed,
 * and the one with the fewest points left is the answer; null with none.
 * An answer lower than the reading just taken, or a kept one standing in for
 * a reading that could not be taken, goes to `fallback` as
 * graphql_budget_lowest, at most once per budget window (the answer's reset):
 * it is the designed path, and recorded on every read it buried the kinds
 * that matter. The readings of a window already recorded carry `noted` in
 * `file`; without a file there is no memory, so each call may record.
 */
export async function lowestQuota(quota, { file = null, now = Date.now(), reads = 1, fallback = () => {} } = {}) {
  let kept = [];
  if (file) {
    try {
      const v = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(v)) kept = v;
    } catch {
      kept = [];
    }
  }
  const live = (q) => q && Number.isFinite(q.remaining) && Number.isFinite(q.reset) && q.reset * 1000 > now;
  const fresh = [];
  let failed = null;
  for (let i = 0; i < reads; i++) {
    try {
      const q = await quota();
      if (q && Number.isFinite(q.remaining)) fresh.push(q);
    } catch (e) {
      // A reading it cannot get adds nothing.
      failed = e?.message ?? String(e);
    }
  }
  const all = [...kept.filter(live), ...fresh];
  const lo = all.length ? all.reduce((low, q) => (q.remaining < low.remaining ? q : low)) : null;
  const reading = (q) => `${q.remaining} of ${q.limit ?? "?"}${Number.isFinite(q.reset) ? ` until ${new Date(q.reset * 1000).toISOString().slice(11, 16)} UTC` : ""}`;
  const last = fresh.at(-1);
  // Already recorded for this window: a kept reading with the same reset says so.
  const noted = lo !== null && Number.isFinite(lo.reset) && all.some((q) => q.noted === true && q.reset === lo.reset);
  let rec = null;
  if (lo && last && lo.remaining < last.remaining) {
    rec = { kind: "graphql_budget_lowest", from: `reading just taken: ${last.remaining}`, to: `${fresh.includes(lo) ? "an earlier reading this pass" : "a kept reading"}: ${lo.remaining}`, reason: `a reading still in force (${reading(lo)}) is lower than the one just taken (${reading(last)}); the lower one stands`, changed_outcome: false };
  } else if (lo && !last) {
    rec = { kind: "graphql_budget_lowest", from: "a fresh reading", to: `a kept reading: ${lo.remaining}`, reason: `no fresh reading${failed ? ` (${failed})` : ""}; a kept one still in force stands (${reading(lo)})`, changed_outcome: false };
  }
  if (rec && !noted) {
    fallback(rec);
    if (Number.isFinite(lo.reset)) for (const q of all) if (q.reset === lo.reset) q.noted = true;
  }
  if (file) {
    try {
      writeWait(file, all.filter(live).sort((a, b) => a.remaining - b.remaining).slice(0, 8));
    } catch {
      // Remembering is best effort; the answer below stands without it.
    }
  }
  return lo;
}

/** Where a loop's discover keeps its GraphQL readings: beside its wait file. */
const quotaFileFor = (waitFile) => (waitFile ? path.join(path.dirname(waitFile), "graphql-quota.json") : null);

/** A flag's org/slug value, lowercased, or an error naming the flag. */
function orgSlug(flag, v) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v ?? "")) throw new Error(`${flag} takes org/slug, not ${v}`);
  return v.toLowerCase();
}

export function parseArgs(argv, env = process.env) {
  const queries = [];
  const opts = {
    skipReviewedAtHead: false,
    botMaxLines: null,
    teams: [],
    groups: [],
    ci: false,
    reviewGated: REVIEW_GATED,
    requested: env?.HUD_LOOP_REQUEST === "1",
    // Where a request came from, recorded for the loop; the holds treat a
    // Slack ask and a hand request the same.
    requestSource: env?.HUD_LOOP_REQUEST_SOURCE === "slack" ? "slack" : "hand",
    despiteChangesRequested: env?.HUD_LOOP_DESPITE_CHANGES_REQUESTED === "1",
    // When the request was made: the generation of a re-review it asks for.
    requestAt: typeof env?.HUD_LOOP_REQUEST_AT === "string" && env.HUD_LOOP_REQUEST_AT ? env.HUD_LOOP_REQUEST_AT : null,
    followup: false,
    graphqlReserve: GRAPHQL_RESERVE,
    fullEveryMs: FULL_EVERY_MS,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--query") queries.push({ q: argv[++i], weight: 0 });
    else if (a === "--pr") {
      const ref = argv[++i];
      if (!PR_REF.test(ref ?? "")) throw new Error(`--pr takes owner/repo#N, not ${ref}`);
      queries.push({ pr: ref, weight: 0 });
    }
    else if (a === "--weight") {
      if (!queries.length) throw new Error("--weight comes after the --query it weighs");
      queries[queries.length - 1].weight = Number(argv[++i]) || 0;
    } else if (a === "--skip-reviewed-at-head") opts.skipReviewedAtHead = true;
    else if (a === "--group") opts.groups.push(orgSlug(a, argv[++i]));
    else if (a === "--team") opts.teams.push(orgSlug(a, argv[++i]));
    else if (a === "--bot-max-lines") opts.botMaxLines = Number(argv[++i]);
    else if (a === "--ci") opts.ci = true;
    else if (a === "--requested") opts.requested = true;
    else if (a === "--request-source") {
      const s = argv[++i];
      if (!["slack", "hand"].includes(s)) throw new Error(`--request-source takes slack or hand, not ${s}`);
      opts.requestSource = s;
    } else if (a === "--despite-changes-requested") opts.despiteChangesRequested = true;
    else if (a === "--followup") opts.followup = true;
    else if (a === "--review-gated") opts.reviewGated = new RegExp(argv[++i], "i");
    else if (a === "--graphql-reserve") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new Error("--graphql-reserve takes a whole number of points, 0 to turn the check off");
      opts.graphqlReserve = n;
    } else if (a === "--full-every") {
      const v = argv[++i];
      const m = /^(\d+)(s|m|h)$/.exec(v ?? "");
      if (!m || Number(m[1]) <= 0) throw new Error(`--full-every takes a duration such as 30m or 2h, not ${v}`);
      opts.fullEveryMs = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2]];
    }
    else throw new Error(`unknown argument ${a}`);
  }
  if (!queries.length || queries.some((q) => !q.q && !q.pr)) throw new Error("give at least one --query or --pr");
  return { queries, opts };
}

/**
 * Whether a GraphQL author is a bot: GitHub's Bot type, or a login the data
 * file's rule names (the review skill's bots.mjs reads the same rule). An
 * entry with no author (a deleted account) counts too, here alone: nobody can
 * be named as having answered, so it never re-arms a follow-up.
 */
export const isBot = (a) => !a || a.__typename === "Bot" || CHECK_RULES.botLogin.test(a.login ?? "");

/** Your own submitted reviews (a PENDING draft is not one), oldest first. */
const myReviews = (reviews, me) =>
  reviews.filter((r) => r.author?.login === me && r.state !== "PENDING").sort((a, b) => String(a.submittedAt).localeCompare(String(b.submittedAt)));

/**
 * Replies from other people (not a bot, not you) after `since`, oldest first:
 * reviews, conversation comments and review-thread comments.
 */
function repliesSince(pr, me, since) {
  const person = (a) => a && !isBot(a) && a.login && a.login !== me;
  return [
    ...(pr.reviews?.nodes ?? []).filter((r) => !bareReview(r)).map((r) => ({ a: r.author, at: r.submittedAt, kind: "review" })),
    ...(pr.comments?.nodes ?? []).map((c) => ({ a: c.author, at: c.createdAt, kind: "comment" })),
    ...(pr.reviewThreads?.nodes ?? []).flatMap((t) => (t.comments?.nodes ?? []).map((c) => ({ a: c.author, at: c.createdAt, kind: "thread" }))),
  ]
    .filter((e) => person(e.a) && typeof e.at === "string" && e.at > since)
    .map((e) => ({ by: e.a.login, at: e.at, kind: e.kind }))
    .sort((x, y) => x.at.localeCompare(y.at));
}

/**
 * A review that says nothing to answer: an approval or comment with an empty
 * body and no inline comments (a re-approval, say). Not a reply, so it
 * neither arms a follow-up nor counts as one. A changes-requested review
 * always counts, body or not: a block is something to answer. A review read
 * without its body or comment count (an older query) counts, as before.
 */
export const bareReview = (r) =>
  r?.state !== "CHANGES_REQUESTED" && typeof r?.body === "string" && !r.body.trim() && r?.comments?.totalCount === 0;

/** How many of the new items a follow-up item lists; the gather script reads them all. */
const FOLLOWUP_LIST = 20;

/**
 * What happened since your last review at a head that has not moved, or null
 * when nothing did. Pure. Counts, each since `since` (your last review):
 *   - a reply from another person (not a bot, not you): a review, a
 *     conversation comment or a review-thread comment;
 *   - a re-request of your review (the timeline's request event, or, when
 *     the timeline was not read, a pending request to you, which GitHub
 *     clears when you review);
 * `at` is the latest timestamp among them. A thread you opened that someone
 * else resolved is listed in `resolved`, and flagged when the pull
 * request's author resolved it rather than you, but it never arms a
 * follow-up alone: GitHub records a resolution only as `isResolved` and
 * `resolvedBy` on the thread (no comment, no timeline event, no time), so
 * it cannot be placed after your review, and it says nothing to answer.
 * Resolving with a note adds a thread comment, which is a reply.
 */
export function followupOf(pr, me, since) {
  if (!since) return null;
  const author = pr.author?.login ?? null;
  const replies = repliesSince(pr, me, since);
  const events = (pr.timelineItems?.nodes ?? []).filter((e) => e?.requestedReviewer?.login === me && typeof e.createdAt === "string");
  const requests = events.filter((e) => e.createdAt > since).map((e) => e.createdAt).sort();
  const pending = (pr.reviewRequests?.nodes ?? []).some((n) => n.requestedReviewer?.login === me);
  // Without the timeline (an older query), a pending request to you after
  // your review is a re-request: reviewing clears it.
  const rerequested = requests.at(-1) ?? (pending ? since : null);
  const resolved = (pr.reviewThreads?.nodes ?? [])
    .filter((t) => t.isResolved && t.opener?.nodes?.[0]?.author?.login === me && t.resolvedBy?.login && t.resolvedBy.login !== me)
    .map((t) => ({ path: t.path ?? null, line: t.line ?? null, by: t.resolvedBy.login, by_author: t.resolvedBy.login === author }));
  if (!replies.length && !rerequested) return null;
  const at = [...replies.map((r) => r.at), ...(rerequested ? [rerequested] : [])].sort().at(-1);
  const flags = resolved
    .filter((r) => r.by_author)
    .map((r) => `your thread at ${r.path ?? "?"}${r.line ? `:${r.line}` : ""} was resolved by the author ${r.by}, not by you`);
  return { since, at, replies, rerequested_at: rerequested, resolved, flags };
}

/**
 * Everything the skip/hold rules read, computed once. Pure. The three facts
 * `toItem` already needs for attention (`mineAtHead`, `blockingStale`,
 * `followup`) are passed in rather than computed twice.
 */
function prFacts(pr, me, opts, { mineAtHead, blockingStale, followup, again = false }) {
  const author = pr.author?.login ?? null;
  const reviews = pr.reviews?.nodes ?? [];
  // Still waiting on you: a pending request to you, or to a team you named
  // (parseArgs always sets opts.teams, empty when no --team is given).
  const requested = (pr.reviewRequests?.nodes ?? []).map((n) => n.requestedReviewer).filter(Boolean);
  const waiting = requested.find((r) => r.login === me) ?? requested.find((r) => r.combinedSlug && opts.teams.includes(r.combinedSlug.toLowerCase()));
  // Each other person's standing decision at this head: their latest
  // approval, changes-requested or dismissal there, a dismissal dropped.
  const decided = new Map();
  for (const r of [...reviews].sort((a, b) => String(a.submittedAt).localeCompare(String(b.submittedAt)))) {
    if (r.commit?.oid !== pr.headRefOid || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) continue;
    if (isBot(r.author) || r.author?.login === me || r.author?.login === author) continue;
    decided.set(r.author.login, r);
  }
  const standing = [...decided.values()];
  // The review a hold names: another person's standing decision at this head
  // (not a bot's, not yours, not the author's), a block before an approval.
  // From `standing`, not the first review GitHub lists, so a later
  // changes-requested or a dismissal is what the hold says.
  const by = standing.find((r) => r.state === "CHANGES_REQUESTED") ?? standing.find((r) => r.state === "APPROVED");
  return {
    isDraft: Boolean(pr.isDraft),
    own: author === me,
    mineAtHead,
    followup,
    again,
    blockingStale,
    botOverLimit: opts.botMaxLines !== null && isBot(pr.author) && (pr.additions ?? 0) + (pr.deletions ?? 0) > opts.botMaxLines,
    botMaxLines: opts.botMaxLines,
    by,
    waiting,
    crAtHead: standing.find((r) => r.state === "CHANGES_REQUESTED"),
    approvedAtHead: standing.find((r) => r.state === "APPROVED"),
    requested: Boolean(opts.requested),
    despiteChangesRequested: Boolean(opts.despiteChangesRequested),
    skipReviewedAtHead: Boolean(opts.skipReviewedAtHead),
  };
}

const holdOn = (item, r, text, kind, forWhom) => {
  item.hold = text;
  item.hold_kind = kind;
  item.hold_by = r.author.login;
  item.hold_review = r.state === "APPROVED" ? "approved" : "requested changes";
  item.hold_for = forWhom;
};

/**
 * The pull-request skip/hold policy, in precedence order: `toItem` applies
 * the first rule whose `when` holds and no other. Order is the policy, so a
 * reorder is a behaviour change (hud/test/loop-rules.test.mjs pins the ids).
 * A rule may decide to do nothing; it still stops the rules after it.
 * Attention that is not a skip/hold decision (replies, a follow-up, a stale
 * block of yours) is set in `toItem` before these run.
 */
export const RULES = [
  {
    id: "draft",
    why: "a draft is not ready for review",
    when: (f) => f.isDraft,
    then: (f, item) => { item.skip = "draft"; },
  },
  {
    id: "own",
    why: "you do not review your own pull request",
    when: (f) => f.own,
    then: (f, item) => { item.skip = "your own pull request"; },
  },
  {
    id: "reviewed-by-you-at-head",
    why: "your review is at this head and nobody answered since (a follow-up would be work), unless you asked again",
    when: (f) => f.mineAtHead && !f.followup && !f.again,
    then: (f, item) => { item.skip = "you reviewed this head"; },
  },
  {
    id: "bot-over-limit",
    why: "with --bot-max-lines, a bot's pull request larger than N changed lines",
    when: (f) => f.botOverLimit,
    then: (f, item) => { item.skip = `a bot's pull request over ${f.botMaxLines} lines`; },
  },
  {
    // A block of yours at an older head is yours to lift, so no rule below
    // applies to it: they exist to spare a review nobody asked for. A
    // follow-up reads replies to your own review: another person's review at
    // this head is one of the things it weighs, not a reason to hold it. The
    // --ci hold still applies to both.
    id: "yours-to-lift",
    why: "a stale block of yours or a follow-up: another person's review at this head is noted, never held or skipped",
    when: (f) => f.blockingStale || f.followup,
    then: () => {},
  },
  {
    // Held on this head, so a push re-arms the standing request.
    id: "asked-changes-requested",
    why: "an ask goes past an approval but not past another person's changes-requested at this head, unless --despite-changes-requested",
    when: (f) => f.requested && f.crAtHead && !f.despiteChangesRequested,
    then: (f, item) => {
      holdOn(item, f.crAtHead, `${f.crAtHead.author.login} requested changes at this head; waiting on new commits, or request again with --despite-changes-requested`, "you", "you");
    },
  },
  {
    // An ask usually comes because of that approval ("I have one, I need
    // yours"), so holding on it would hold every such ask. The review names
    // the approval, so the post weighs it.
    id: "asked",
    why: "an ask is never held or skipped for another person's review at this head; an approval there is noted in attention",
    when: (f) => f.requested,
    then: (f, item) => {
      if (f.approvedAtHead) {
        const note = `asked: ${f.approvedAtHead.author.login}'s approval at this head does not hold an ask`;
        item.attention = item.attention ? `${item.attention}; ${note}` : note;
      }
    },
  },
  {
    id: "reviewed-at-head-waiting-on-you",
    why: "someone else reviewed this head and a request to you or your --team stands: your call, not another full review",
    when: (f) => f.by && f.waiting,
    then: (f, item) => {
      const verb = f.by.state === "APPROVED" ? "approved" : "requested changes";
      item.hold = `${f.by.author.login} ${verb} at this head; still waiting on ${f.waiting.login ? "you" : f.waiting.combinedSlug}`;
      item.hold_kind = f.waiting.login ? "you" : "team";
      // The same, as fields, so a reader can label the hold without parsing it.
      item.hold_by = f.by.author.login;
      item.hold_review = verb;
      item.hold_for = f.waiting.login ? "you" : f.waiting.combinedSlug;
    },
  },
  {
    id: "reviewed-at-head",
    why: "with --skip-reviewed-at-head, another person reviewed this head and nothing waits on you",
    when: (f) => f.by && f.skipReviewedAtHead,
    then: (f, item) => { item.skip = `reviewed at this head by ${f.by.author.login}`; },
  },
];

/** A search result's pull request as a loop item. Pure, so it is tested without GitHub. */
export function toItem(pr, me, weight, opts) {
  if (!pr || !pr.url || !pr.repository) return null;
  const author = pr.author?.login ?? null;
  const reviews = pr.reviews?.nodes ?? [];
  const mine = myReviews(reviews, me);
  const latestMine = mine.at(-1);
  const lastMine = latestMine?.submittedAt ?? null;
  const replies = lastMine ? repliesSince(pr, me, lastMine).length : 0;
  const text = `${pr.title ?? ""}\n${pr.headRefName ?? ""}\n${pr.body ?? ""}`;
  const item = {
    id: `${pr.repository.nameWithOwner}#${pr.number}`,
    generation: pr.headRefOid,
    replies,
    repo: pr.repository.nameWithOwner,
    number: pr.number,
    head: pr.headRefOid,
    url: pr.url,
    title: pr.title,
    author,
    paths: (pr.files?.nodes ?? []).map((f) => f.path),
    tickets: [...new Set(text.match(TICKET) ?? [])],
    weight,
    created_at: pr.createdAt ?? null,
    waiting_since: lastMine ?? pr.createdAt,
    changed_at: pr.commits?.nodes?.[0]?.commit?.committedDate ?? null,
    checks: pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
    groups: Object.entries(opts.members ?? {})
      .filter(([, logins]) => logins.includes(author))
      .map(([g]) => g),
    // The diff's size, for a loop's triage (a small Slack ask is decided
    // without a model) and for anyone reading the item.
    additions: pr.additions ?? null,
    deletions: pr.deletions ?? null,
    changed_lines: pr.additions === undefined && pr.deletions === undefined ? null : (pr.additions ?? 0) + (pr.deletions ?? 0),
    // A bounded excerpt of the description and who decided what, for a
    // triage command's input; the full body stays on GitHub.
    body_excerpt: String(pr.body ?? "").slice(0, BODY_EXCERPT),
    reviews_summary: reviews
      .filter((r) => r.author?.login && r.state !== "PENDING")
      .slice(-10)
      .map((r) => ({ by: r.author.login, state: r.state, at_head: r.commit?.oid === pr.headRefOid })),
  };
  const mineAtHead = mine.some((r) => r.commit?.oid === pr.headRefOid);
  // Your latest review asked for changes, at a head the PR has since moved
  // past: your block is what stands between the PR and its merge, and the
  // work is checking whether the blockers are fixed. Its own state: it is
  // dispatched (the review decides between a narrow prior-only check and a
  // full re-review), never held or skipped because someone else reviewed the
  // new head, and announced so the operator hears of it.
  const blockingStale = latestMine?.state === "CHANGES_REQUESTED" && latestMine.commit?.oid && latestMine.commit.oid !== pr.headRefOid;
  if (replies) item.attention = `${replies} ${replies === 1 ? "reply" : "replies"} since your last review`;
  // With --followup, a head you reviewed is new work again when someone
  // answered since: a light pass over the replies, not another review. Its
  // generation names the latest activity, so a new reply re-arms it and
  // reading the same ones again does not; its mode tells the act which pass.
  const followup = opts.followup && mineAtHead && !pr.isDraft && author !== me ? followupOf(pr, me, lastMine) : null;
  if (followup) {
    // Not the resolved threads: a resolution after a follow-up ran would
    // re-arm it with nothing new to say.
    item.generation = `${pr.headRefOid}:followup:${followup.at}`;
    item.mode = "followup";
    item.followup_since = followup.since;
    item.followup = {
      since: followup.since,
      at: followup.at,
      replies: followup.replies.slice(-FOLLOWUP_LIST),
      replies_total: followup.replies.length,
      rerequested_at: followup.rerequested_at,
      resolved: followup.resolved.slice(0, FOLLOWUP_LIST),
      flags: followup.flags,
    };
    const parts = [];
    if (followup.replies.length) parts.push(`${followup.replies.length} ${followup.replies.length === 1 ? "reply" : "replies"}`);
    if (followup.rerequested_at) parts.push("your review re-requested");
    if (followup.resolved.length) parts.push(`${followup.resolved.length} of your threads resolved by others`);
    item.attention = `${parts.join(", ")} since your last review at this head; a follow-up pass reads them${followup.flags.length ? ` (${followup.flags.length} resolved by the author)` : ""}`;
  }
  // Asked again by hand at a head you reviewed, with nothing to follow up: a
  // full review, once per request (its generation names when it was asked).
  // Not a Slack ask: slack-watch queues one per mention, and a mention of a
  // pull request you already answered is not a request to spend another
  // full review on the same code.
  const again = Boolean(opts.requested) && opts.requestSource !== "slack" && mineAtHead && !followup && !pr.isDraft && author !== me;
  if (again) {
    item.generation = `${pr.headRefOid}:again${opts.requestAt ? `:${opts.requestAt}` : ""}`;
    item.mode = FULL_REVIEW_MODE;
    item.rerun = true;
    const note = "asked again at a head you reviewed: a full review";
    item.attention = item.attention ? `${item.attention}; ${note}` : note;
  }
  if (blockingStale) {
    item.blocking_stale = true;
    item.attention_kind = "blocking";
    item.attention = `your changes-requested review stands at ${latestMine.commit.oid.slice(0, 7)}; the head is now ${String(pr.headRefOid).slice(0, 7)}${replies ? `, ${replies} ${replies === 1 ? "reply" : "replies"} since` : ""}`;
  }
  const facts = prFacts(pr, me, opts, { mineAtHead, blockingStale, followup, again });
  // The skip/hold decision: the first rule whose `when` holds decides, and
  // a rule that decides to do nothing still stops the rules after it.
  RULES.find((r) => r.when(facts))?.then(facts, item);
  return item;
}

/** Items from every query's results, merged by id, heaviest weight kept. */
export function merge(results, opts) {
  const byId = new Map();
  for (const { data, weight } of results) {
    const me = data?.viewer?.login;
    for (const pr of data?.search?.nodes ?? []) {
      const item = toItem(pr, me, weight, opts);
      if (!item) continue;
      const had = byId.get(item.id);
      if (!had || had.weight < item.weight) byId.set(item.id, item);
    }
  }
  return [...byId.values()];
}

// ------------------------------------------------------------ rate limits
//
// Every call runs `gh api --include`, so the response's status line and
// headers come back with its body, on a failure too: gh prints them to
// stdout and only one line ("gh: API rate limit already exceeded for user
// ID n.") to stderr. That one line cannot tell GitHub's hourly (primary)
// limit from its short-term (secondary) one; the headers can.

/** gh's error line, said once: gh already starts its own with "gh: ". */
export function ghMessage(stderr, fallback = "") {
  const line = String(stderr ?? "").trim().split("\n").pop()?.trim() || String(fallback ?? "");
  return `gh: ${line.replace(/^gh:\s*/, "")}`;
}

/**
 * One response as `gh api --include` prints it: { status, headers, body },
 * header names lowercased. Output without a status line is all body. Pure.
 */
export function splitInclude(stdout) {
  const text = String(stdout ?? "");
  const m = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n/.exec(text);
  if (!m) return { status: null, headers: {}, body: text };
  const rest = text.slice(m[0].length);
  const end = rest.search(/\r?\n\r?\n/);
  const head = end < 0 ? rest : rest.slice(0, end);
  const headers = {};
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { status: Number(m[1]), headers, body: end < 0 ? "" : rest.slice(end).replace(/^\r?\n\r?\n/, "") };
}

/** Each page of `gh api --include --paginate`'s output, in order. */
export const splitPages = (stdout) => String(stdout ?? "").split(/\n(?=HTTP\/[\d.]+ \d{3} )/).map(splitInclude);

/** A failed gh call, with what GitHub answered: { args, status, headers, body, stderr }. */
export class GhError extends Error {
  constructor(response, fallback = "") {
    super(ghMessage(response.stderr, fallback));
    this.response = response;
  }
}

/** `gh api --include <rest>`: the last page's { status, headers, body }, or every page with `pages`. */
function ghApi(args, { pages = false, maxBuffer = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("gh", [args[0], "--include", ...args.slice(1)], { maxBuffer, timeout: 120_000 }, (err, stdout, stderr) => {
      const all = splitPages(stdout);
      if (err) return reject(new GhError({ args, ...all.at(-1), stderr: String(stderr ?? "") }, err.message));
      resolve(pages ? all : all.at(-1));
    });
  });
}

const num = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * Which rate limit refused a call, or null when it was no rate limit. Pure.
 * `kind` is "primary" (the resource's hourly budget, remaining 0: wait for
 * its reset), "secondary" (a short-term limit: retry-after, a 429, GitHub
 * saying so, or a refusal while points remain), or null when gh gave no
 * headers to tell. `until` (epoch ms) is retry-after or the primary reset,
 * else null for the caller to choose.
 */
export function rateLimitOf(response, now = Date.now()) {
  const h = response?.headers ?? {};
  const text = `${response?.stderr ?? ""}\n${response?.body ?? ""}`;
  const status = response?.status ?? null;
  const remaining = num(h["x-ratelimit-remaining"]);
  const retryAfter = num(h["retry-after"]);
  const said = /rate limit|RATE_LIMITED/i.test(text);
  if (!said && status !== 429 && !(status === 403 && (remaining === 0 || retryAfter !== null))) return null;
  const secondary = /secondary rate limit|abuse/i.test(text) || retryAfter !== null || status === 429 || (remaining !== null && remaining > 0);
  const kind = secondary ? "secondary" : remaining === 0 ? "primary" : null;
  const reset = num(h["x-ratelimit-reset"]);
  const until = retryAfter !== null ? now + retryAfter * 1000 : kind === "primary" && reset !== null ? reset * 1000 : null;
  return { kind, resource: h["x-ratelimit-resource"] ?? null, remaining, limit: num(h["x-ratelimit-limit"]), reset, retry_after: retryAfter, until, message: ghMessage(response?.stderr) };
}

/** The first wait on a secondary limit GitHub gave no time for, in seconds; each repeat doubles it. */
export const SECONDARY_WAIT_S = 60;
/** The longest such wait. */
export const MAX_WAIT_S = 15 * 60;

/**
 * Names the limit behind a refused GraphQL call that came with no headers:
 * the lowest GraphQL rateLimit reading still in force (see lowestQuota)
 * says whether points remain. Some do: a short-term limit. None: the hourly one, until
 * its reset. An answer it cannot get leaves the limit unnamed.
 */
async function nameLimit(e, quota, now) {
  const l = rateLimitOf(e.response, now);
  if (!l || l.kind || e.response?.args?.[1] !== "graphql") return l;
  let q = null;
  try {
    q = await quota();
  } catch {
    return l;
  }
  if (!q || !Number.isFinite(q.remaining)) return l;
  Object.assign(l, { resource: "graphql", remaining: q.remaining, limit: q.limit ?? null, reset: q.reset ?? null, kind: q.remaining > 0 ? "secondary" : "primary" });
  if (l.kind === "primary" && Number.isFinite(q.reset)) l.until = q.reset * 1000;
  return l;
}

/** Until when to wait out a limit: GitHub's time when it gave one, else 60s doubling on each repeat, up to 15m. */
function waitFor(limit, prev, now) {
  if (limit.until !== null && limit.until > now) return { until: limit.until, wait_s: null };
  const before = Number(prev?.wait_s ?? 0);
  const wait_s = Number.isFinite(before) && before > 0 ? Math.min(before * 2, MAX_WAIT_S) : SECONDARY_WAIT_S;
  return { until: now + wait_s * 1000, wait_s };
}

const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

/** The refusal in one line: which call, which limit, how much was left, until when. */
function describeLimit(limit, args, wait, now) {
  const endpoint = (args ?? []).filter((a) => !String(a).startsWith("-"))[1] ?? "?";
  const left = limit.remaining !== null ? `${limit.remaining} of ${limit.limit ?? "?"} left` : null;
  const secs = Math.round((wait.until - now) / 1000);
  const what =
    limit.kind === "primary"
      ? `primary ${limit.resource === "graphql" ? "GraphQL" : limit.resource ?? "?"} limit${left ? `: ${left}` : ""}; waiting until ${hhmm(wait.until)} UTC`
      : `${limit.kind === "secondary" ? "secondary limit" : "rate limit gh did not name"}${left ? ` (${limit.resource ?? "?"} ${left})` : ""}; waiting ${secs}s, until ${hhmm(wait.until)} UTC`;
  return `GitHub refused gh api ${endpoint}: ${what}: ${limit.message}`;
}

function readWait(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeWait(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/**
 * One GraphQL call, retried twice a few seconds apart on GitHub's own
 * 502/503/504 and on an answer that is not JSON (gh can hand back an empty or
 * truncated body), which then fails as a GhError naming the status and size
 * rather than a bare "unexpected end of JSON input".
 */
export async function graphql(args, { tries = 3, call = ghApi, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await graphqlOnce(args, call);
    } catch (e) {
      const transient = e.notJson === true || [502, 503, 504].includes(e.response?.status) || /HTTP 50[234]/.test(e.message);
      if (i >= tries || !transient) throw e;
      await sleep(3000 * i);
    }
  }
}

async function graphqlOnce(args, call = ghApi) {
  const res = await call(args);
  try {
    return asOperator(JSON.parse(res.body).data);
  } catch {
    const bytes = Buffer.byteLength(String(res.body ?? ""));
    const e = new GhError({ args, ...res, stderr: "" }, `GraphQL answered${res.status ? ` HTTP ${res.status}` : ""} with ${bytes} bytes that are not JSON`);
    e.notJson = true;
    throw e;
  }
}

/** Counts a call and the points GraphQL charged for it (its `rateLimit { cost }`). */
function charge(account, data) {
  if (!account) return;
  account.requests = (account.requests ?? 0) + 1;
  const cost = data?.rateLimit?.cost;
  if (Number.isFinite(cost)) account.points = (account.points ?? 0) + cost;
}

/**
 * Every page of a search, up to MAX_RESULTS: a search answers a page at a time,
 * and an older pull request that sorts past the first page is still waiting.
 */
export async function searchAll(q, { followup = false, ci = false, first = PAGE, account = null, page = (after) => graphql(["api", "graphql", "-f", `query=${searchQuery({ followup, ci }, first)}`, "-f", `q=${q}`, ...(after ? ["-f", `after=${after}`] : [])]) } = {}) {
  let viewer = null;
  const nodes = [];
  let after = null;
  do {
    const data = await page(after);
    charge(account, data);
    viewer = data?.viewer ?? viewer;
    nodes.push(...(data?.search?.nodes ?? []));
    const info = data?.search?.pageInfo;
    after = info?.hasNextPage ? info.endCursor : null;
  } while (after && nodes.length < MAX_RESULTS);
  return { viewer, search: { nodes } };
}

/**
 * One search, or one named pull request, as { viewer, search: { nodes } }.
 * With `since` (an ISO time), only pull requests updated since then, a
 * smaller page at a time.
 */
function gh({ q, pr }, { followup = false, ci = false, since = null, account = null } = {}) {
  let args;
  if (pr) {
    const [, owner, name, number] = PR_REF.exec(pr);
    args = ["api", "graphql", "-f", `query=${oneQuery({ followup, ci })}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`];
  } else return searchAll(since ? `${withOperator(q)} updated:>=${String(since).replace(/\.\d{3}Z$/, "Z")}` : withOperator(q), { followup, ci, account, first: since ? SINCE_PAGE : PAGE });
  return graphql(args).then((data) => {
    const one = data?.repository?.pullRequest;
    // A closed or merged pull request is not a candidate, the same as a search for open ones.
    return { viewer: data?.viewer, search: { nodes: one && one.state !== "MERGED" && one.state !== "CLOSED" ? [one] : [] } };
  });
}

/** The checks on a pull request's head, through `gh`. */
async function headChecks(item) {
  const [owner, name] = item.repo.split("/");
  const data = await graphql(["api", "graphql", "-f", `query=${CHECKS}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${item.number}`]);
  return data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
}

/** Whether --ci asks about an item's checks: one the loop could act on whose head is not green. */
const ciCandidate = (item) => !item.skip && !item.hold && Boolean(item.checks) && item.checks !== "SUCCESS";

/**
 * With --ci, holds each item the loop could act on whose head is not green.
 * Only those are asked about, so a green, skipped or held item costs nothing.
 * `known(item)` answers the head's checks when they came with the batch (a
 * list), or undefined to ask `checks`.
 */
export async function holdForCi(items, opts, checks = headChecks, known = () => undefined) {
  if (!opts.ci) return items;
  for (const item of items) {
    if (!ciCandidate(item)) continue;
    const have = known(item);
    const why = ciHold(Array.isArray(have) ? have : await checks(item), opts.reviewGated);
    if (why) Object.assign(item, { hold: why, hold_kind: "ci" });
  }
  return items;
}

/** A GitHub team's members' logins, through `gh`. */
async function teamMembers(group) {
  const [org, slug] = group.split("/");
  let pages;
  try {
    pages = await ghApi(["api", "--paginate", `orgs/${org}/teams/${slug}/members`, "--jq", ".[].login"], { pages: true, maxBuffer: 8 * 1024 * 1024 });
  } catch (e) {
    if (e instanceof GhError) e.message = `gh: members of ${group}: ${e.message.replace(/^gh:\s*/, "")}`;
    throw e;
  }
  return pages.flatMap((p) => p.body.split("\n").map((l) => l.trim()).filter(Boolean));
}

// ------------------------------------------------------------ the snapshot
//
// A pass keeps what it read in loops/<name>/prs-snapshot.json (the format is
// in loop/snapshot.mjs), beside the wait file. Between full sweeps a pass
// asks GitHub three cheap things instead of every page again: each known
// pull request's updatedAt, state, head and rollup (a hundred to a call,
// about a point each), each query's results updated since the last pass,
// and the full fields of only those that moved. A broken, missing or foreign
// snapshot means a full sweep.

/** How often a pass reads every page again, by default: catches what an incremental pass cannot see. */
export const FULL_EVERY_MS = 60 * 60_000;
/** How far before the last pass an incremental search reaches, for clock skew and GitHub's indexing lag. */
export const OVERLAP_MS = 2 * 60_000;
/** How long a merged or closed pull request, or one only watched, is remembered. */
const KEEP_MS = 14 * 24 * 60 * 60_000;
/** Pull requests per probe, re-read and checks call. */
const PROBE_BATCH = 100;
const REREAD_BATCH = PAGE;
const CHECKS_BATCH = 50;

export { SNAPSHOT_FILE, SNAPSHOT_SCHEMA };

const refOf = (node) => (node?.repository?.nameWithOwner && Number.isInteger(node.number) ? `${node.repository.nameWithOwner}#${node.number}` : null);
const rollupOf = (node) => node?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
const contextsOf = (node) => {
  const c = node?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes;
  return Array.isArray(c) ? c : undefined;
};
const isClosedState = (st) => st === "MERGED" || st === "CLOSED";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * What a snapshot was read with: another set of queries or flags, or another
 * set of fields asked per pull request (a newer discoverer), is another
 * snapshot, and the pass sweeps in full.
 */
export const snapshotKey = (queries, opts) =>
  JSON.stringify({
    q: queries.map((x) => [x.q ?? null, x.pr ?? null, x.weight]),
    followup: Boolean(opts.followup),
    ci: Boolean(opts.ci),
    groups: [...(opts.groups ?? [])],
    fields: crypto.createHash("sha256").update(prFields(opts)).digest("hex").slice(0, 12),
  });

/** `owner/repo#N` as GraphQL aliases can name it: owner, name, number, or null. */
const splitRef = (ref) => {
  const m = PR_REF.exec(ref);
  return m ? { owner: m[1], name: m[2], number: Number(m[3]) } : null;
};

/**
 * One GraphQL call that a failed lookup does not sink: GitHub answers a
 * missing repository or pull request with an error beside the data, and gh
 * exits non-zero for it. A rate limit, or a failure with no data, is thrown.
 */
async function graphqlPartial(query, account) {
  let data;
  try {
    data = await graphql(["api", "graphql", "-f", `query=${query}`]);
  } catch (e) {
    if (!(e instanceof GhError) || rateLimitOf(e.response)) throw e;
    let body = null;
    try {
      body = JSON.parse(e.response?.body ?? "");
    } catch {
      body = null;
    }
    if (!isObj(body?.data)) throw e;
    data = asOperator(body.data);
  }
  charge(account, data);
  return data ?? {};
}

/** Aliased lookups, `size` to a call: { ref: whatever `fields` selects on the pull request, or null }. */
async function aliased(refs, size, fields, account, extra = "") {
  const out = {};
  let viewer = null;
  for (let i = 0; i < refs.length; i += size) {
    const chunk = refs.slice(i, i + size);
    const parts = chunk.map((ref, j) => {
      const r = splitRef(ref);
      return r ? `p${j}: repository(owner: ${JSON.stringify(r.owner)}, name: ${JSON.stringify(r.name)}) { pullRequest(number: ${r.number}) { ${fields} } }` : "";
    });
    const data = await graphqlPartial(`query { ${extra} rateLimit { cost } ${parts.join(" ")} }`, account);
    viewer = data?.viewer?.login ?? viewer;
    chunk.forEach((ref, j) => (out[ref] = data?.[`p${j}`]?.pullRequest ?? null));
  }
  return { viewer, prs: out };
}

/**
 * Each pull request's state now, a hundred to a call: { viewer, prs: { ref:
 * { state, updatedAt, headRefOid, rollup } | null } }. No connection but the
 * head commit's, so a call costs about a point however many it names.
 */
async function ghProbe(refs, { account = null } = {}) {
  const { viewer, prs } = await aliased(refs, PROBE_BATCH, "state updatedAt headRefOid commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }", account, "viewer { login }");
  return { viewer: viewer ? { login: viewer } : null, prs: Object.fromEntries(Object.entries(prs).map(([ref, p]) => [ref, p ? { state: p.state ?? null, updatedAt: p.updatedAt ?? null, headRefOid: p.headRefOid ?? null, rollup: rollupOf(p) } : null])) };
}

/** Every field discovery reads, for the named pull requests, a search page's worth to a call: { ref: node | null }. */
async function ghReread(refs, { followup = false, ci = false, account = null } = {}) {
  return (await aliased(refs, REREAD_BATCH, prFields({ followup, ci }), account)).prs;
}

/** Every check on each head, fifty heads to a call: { ref: contexts | null }. */
async function ghChecksMany(refs, { account = null } = {}) {
  const { prs } = await aliased(refs, CHECKS_BATCH, `commits(last: 1) { nodes { commit { statusCheckRollup { ${CONTEXTS} } } } }`, account);
  return Object.fromEntries(Object.entries(prs).map(([ref, p]) => [ref, p ? contextsOf(p) ?? [] : null]));
}

/** Refs the loop holds that discovery should keep watching: a held item can leave the search long before its PR merges. */
function heldRefs(stateFile) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return Object.entries(isObj(s?.items) ? s.items : {})
      .filter(([id, r]) => r?.status === "held" && PR_REF.test(id))
      .map(([id]) => id);
  } catch {
    return [];
  }
}

const entryOf = (node, at, member) => ({ updatedAt: node.updatedAt ?? null, state: node.state ?? null, head: node.headRefOid ?? null, rollup: rollupOf(node), member, seen_at: at, node });

/**
 * One pass against the snapshot: a full sweep when it is due (or the
 * snapshot cannot be used), else an incremental pass. Answers the items, and
 * writes the new snapshot (best effort: a snapshot that cannot be written
 * only means the next pass sweeps in full).
 */
async function snapshotPass({ queries, opts, file, stateFile, deps, at, account, fallback = () => {} }) {
  const { search, probe, reread, checksMany, members, checks } = deps;
  const iso = new Date(at).toISOString();
  const key = snapshotKey(queries, opts);
  const prev = readSnapshotFile(file);
  const prevAt = Date.parse(prev?.at ?? "");
  const prevFull = Date.parse(prev?.full_at ?? "");
  const usable = prev && prev.key === key && Number.isFinite(prevAt) && Number.isFinite(prevFull) && prevAt <= at && prev.queries.length === queries.length && prev.queries.every((x) => Array.isArray(x?.refs));
  const full = !usable || !probe || !reread || at - prevFull >= opts.fullEveryMs;
  // A full sweep the snapshot forced, not the schedule (and not a caller
  // with no incremental readers), is a fallback: say why.
  if (!usable && probe && reread) {
    const rel = path.join(path.basename(path.dirname(path.dirname(file))), path.basename(path.dirname(file)), path.basename(file));
    let why;
    if (!prev) why = fs.existsSync(file) ? `snapshot unreadable (${rel} is not a ${SNAPSHOT_SCHEMA} document)` : `no snapshot yet (${rel} missing)`;
    else if (prev.key !== key || prev.queries.length !== queries.length || !prev.queries.every((x) => Array.isArray(x?.refs))) why = "the snapshot was read with other queries or flags";
    else if (!Number.isFinite(prevFull)) why = "the snapshot has no readable full_at";
    else if (prevAt > at) why = `the snapshot is from the future (at ${prev.at}, now ${iso})`;
    else why = "the snapshot could not be used";
    fallback({ kind: "snapshot_full_sweep", from: "incremental", to: "full sweep", reason: why, changed_outcome: false });
  }
  const prs = {};
  const closed = {};
  for (const [ref, c] of Object.entries(prev?.closed ?? {})) if (isObj(c) && at - Date.parse(c.seen_at ?? c.at ?? "") < KEEP_MS) closed[ref] = c;
  const qrefs = queries.map(() => []);
  let viewer = usable ? prev.viewer ?? null : null;
  let read = 0;
  const fresh = new Set();
  const close = (ref, state, head, when) => {
    closed[ref] = { state, at: when ?? iso, head: head ?? null, seen_at: iso };
    delete prs[ref];
    for (const list of qrefs) {
      const i = list.indexOf(ref);
      if (i >= 0) list.splice(i, 1);
    }
  };

  let groupMembers;
  if (!full && isObj(prev.members) && opts.groups.every((g) => Array.isArray(prev.members[g]))) groupMembers = Object.fromEntries(opts.groups.map((g) => [g, prev.members[g]]));
  else {
    groupMembers = {};
    for (const g of opts.groups) groupMembers[g] = await members(g);
  }

  if (!full) {
    for (const [ref, e] of Object.entries(prev.prs)) if (isObj(e) && isObj(e.node)) prs[ref] = { ...e };
    prev.queries.forEach((x, i) => (qrefs[i] = x.refs.filter((r) => prs[r])));
  }
  const since = full ? null : new Date(prevAt - OVERLAP_MS).toISOString();
  for (const [i, query] of queries.entries()) {
    const data = await search(query, { followup: opts.followup, ci: opts.ci, since, account });
    viewer = data?.viewer?.login ?? viewer;
    const found = [];
    for (const node of data?.search?.nodes ?? []) {
      const ref = refOf(node);
      if (!ref) continue;
      if (isClosedState(node.state)) {
        close(ref, node.state, node.headRefOid, node.updatedAt);
        continue;
      }
      prs[ref] = entryOf(node, iso, true);
      fresh.add(ref);
      if (!found.includes(ref)) found.push(ref);
    }
    qrefs[i] = full ? found : [...found.filter((r) => !qrefs[i].includes(r)), ...qrefs[i]];
  }
  read += fresh.size;
  const member = new Set(qrefs.flat());
  // What left the search, and what the loop still holds, is watched: kept
  // with what was last read of it, its state asked each pass.
  for (const [ref, e] of Object.entries(prev?.prs ?? {})) {
    if (member.has(ref) || prs[ref] && fresh.has(ref) || !isObj(e) || !isObj(e.node)) continue;
    if (at - Date.parse(e.seen_at ?? "") < KEEP_MS) prs[ref] = { ...e, member: false };
  }
  for (const [ref, e] of Object.entries(prs)) if (!member.has(ref)) prs[ref] = { ...e, member: false };
  const held = heldRefs(stateFile).filter((r) => !member.has(r) && !closed[r]);

  if (probe) {
    const ask = [...new Set([...(full ? [] : [...member].filter((r) => !fresh.has(r))), ...Object.keys(prs).filter((r) => !member.has(r)), ...held])];
    const moved = [];
    if (ask.length) {
      const p = await probe(ask, { account });
      viewer = p?.viewer?.login ?? viewer;
      for (const ref of ask) {
        const now = p?.prs?.[ref];
        if (!isObj(now)) continue;
        if (isClosedState(now.state)) {
          close(ref, now.state, now.headRefOid, now.updatedAt);
          continue;
        }
        const e = prs[ref];
        if (!e) continue; // held, never read: nothing to re-read it into
        if (!member.has(ref)) {
          prs[ref] = { ...e, updatedAt: now.updatedAt ?? e.updatedAt, state: now.state ?? e.state, head: now.headRefOid ?? e.head, rollup: now.rollup ?? null };
          continue;
        }
        if (now.updatedAt !== (e.node.updatedAt ?? null) || now.headRefOid !== (e.node.headRefOid ?? null) || (now.rollup ?? null) !== rollupOf(e.node)) moved.push(ref);
      }
    }
    if (moved.length && reread) {
      const got = await reread(moved, { followup: opts.followup, ci: opts.ci, account });
      for (const ref of moved) {
        const node = got?.[ref];
        if (!isObj(node)) continue;
        if (isClosedState(node.state)) {
          close(ref, node.state, node.headRefOid, node.updatedAt);
          continue;
        }
        prs[ref] = entryOf(node, iso, true);
        fresh.add(ref);
        read += 1;
      }
    }
  }

  opts.members = groupMembers;
  const results = queries.map((query, i) => ({ data: { viewer: viewer ? { login: viewer } : null, search: { nodes: qrefs[i].map((r) => prs[r]?.node).filter(Boolean) } }, weight: query.weight }));
  const items = merge(results, opts);
  // --ci: a head's checks come with every node read this pass. A reused
  // node's checks may have moved without its updatedAt: every such head
  // the rules would ask about is asked again, in one batch.
  const known = new Map();
  if (opts.ci) {
    const byId = new Map(items.map((it) => [it.id, it]));
    for (const ref of member) {
      const c = contextsOf(prs[ref]?.node);
      if (c && fresh.has(ref)) known.set(ref, c);
    }
    const stale = [...member].filter((r) => !known.has(r) && byId.get(r) && ciCandidate(byId.get(r)));
    if (stale.length && checksMany) {
      const got = await checksMany(stale, { account });
      for (const ref of stale) {
        if (!Array.isArray(got?.[ref])) continue;
        known.set(ref, got[ref]);
        const roll = prs[ref]?.node?.commits?.nodes?.[0]?.commit?.statusCheckRollup;
        if (isObj(roll)) roll.contexts = { nodes: got[ref] };
      }
    }
  }
  await holdForCi(items, opts, checks, (item) => known.get(item.id));

  const snap = {
    schema: SNAPSHOT_SCHEMA,
    key,
    viewer,
    at: iso,
    full_at: full ? iso : prev.full_at,
    full_every_ms: opts.fullEveryMs,
    members: groupMembers,
    queries: queries.map((query, i) => ({ q: query.q, weight: query.weight, refs: qrefs[i] })),
    prs,
    closed,
    last_pass: { mode: full ? "full" : "incremental", reread: read, reused: [...member].filter((r) => !fresh.has(r)).length, requests: account.requests ?? 0, points: account.points ?? 0, at: iso },
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snap) + "\n");
    fs.renameSync(tmp, file);
  } catch {
    // The items stand; the next pass sweeps in full.
  }
  return items;
}

/**
 * One pass. A rate-limit refusal from GitHub is named (primary or secondary,
 * which resource, until when) and, when the loop gave a wait file
 * (HUD_LOOP_WAIT_FILE), recorded there as { until, reason, kind, wait_s }:
 * the loop skips discover until then rather than asking again every pass.
 * A pass that gets through removes the file, so the next refusal starts
 * from the shortest wait again.
 */
export async function main(
  argv,
  {
    search = gh,
    // The batched readers an incremental pass needs. Real GitHub when the
    // search is; a caller that stubs the search and not these gets a full
    // read every pass, as before snapshots.
    probe = search === gh ? ghProbe : null,
    reread = search === gh ? ghReread : null,
    checksMany = search === gh ? ghChecksMany : null,
    members = teamMembers,
    checks = headChecks,
    quota = graphqlQuota,
    waitFile = process.env.HUD_LOOP_WAIT_FILE || null,
    now = () => Date.now(),
    // Where fallbacks are recorded: the tree's fallbacks.jsonl, as
    // loop:<name>, when the wait file is a loop's (loop/fallbacks.mjs).
    fallbacks = loopRecorder(waitFile),
  } = {},
) {
  const { queries, opts } = parseArgs(argv);
  const quotaFile = quotaFileFor(waitFile);
  const fallback = (rec) => fallbacks?.({ at: new Date(now()).toISOString(), ...rec });
  // The snapshot sits beside the wait file, so only a loop's discover keeps
  // one; a --pr lookup (the loop's request command) reads what it names.
  const snapFile = waitFile && queries.every((x) => x.q) ? path.join(path.dirname(waitFile), SNAPSHOT_FILE) : null;
  let items;
  try {
    await checkQuota(opts.graphqlReserve, () => lowestQuota(quota, { file: quotaFile, now: now(), fallback }), { fallback });
    if (snapFile) {
      const deps = { search, probe, reread, checksMany, members, checks };
      items = await snapshotPass({ queries, opts, file: snapFile, stateFile: path.join(path.dirname(waitFile), "state.json"), deps, at: now(), account: { requests: 0, points: 0 }, fallback });
    } else {
      // Each --group resolved once per pass, so an item can say which groups its author is in.
      opts.members = {};
      for (const g of opts.groups) opts.members[g] = await members(g);
      const results = [];
      for (const query of queries) results.push({ data: await search(query, { followup: opts.followup, ci: opts.ci }), weight: query.weight });
      const known = new Map();
      for (const { data } of results) for (const node of data?.search?.nodes ?? []) if (refOf(node) && contextsOf(node)) known.set(refOf(node), contextsOf(node));
      items = await holdForCi(merge(results, opts), opts, checks, (item) => known.get(item.id));
    }
  } catch (e) {
    const at = now();
    // A refusal is the truth; read a few times so a budget at 0 shows itself.
    const limit = e instanceof GhError ? await nameLimit(e, () => lowestQuota(quota, { file: quotaFile, now: at, reads: 3, fallback }), at) : null;
    if (!limit) throw e;
    const wait = waitFor(limit, waitFile ? readWait(waitFile) : null, at);
    const reason = describeLimit(limit, e.response.args, wait, at);
    if (waitFile) writeWait(waitFile, { until: new Date(wait.until).toISOString(), reason, kind: limit.kind, resource: limit.resource, wait_s: wait.wait_s, at: new Date(at).toISOString() });
    throw new Error(reason);
  }
  if (waitFile) fs.rmSync(waitFile, { force: true });
  process.stdout.write(JSON.stringify(items) + "\n");
  return 0;
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      process.stderr.write(e.message + "\n");
      process.exitCode = 1;
    },
  );
}
