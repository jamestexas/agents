#!/usr/bin/env node
// A `discover` command for hud loop: open pull requests from GitHub searches,
// printed as loop items (a JSON array). Read-only; it asks GitHub through `gh`.
//
//   node github-prs.mjs --query "<search>" | --pr owner/repo#N [--weight N] [...]
//                       [--team org/slug] [--group org/slug] [--skip-reviewed-at-head] [--bot-max-lines N]
//                       [--ci] [--review-gated <regex>] [--requested]
//                       [--request-source slack|hand] [--despite-changes-requested]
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
// Whether another person's review at the head holds it depends on who asked
// (--request-source, or HUD_LOOP_REQUEST_SOURCE, which the loop sets):
//   slack  someone asked in Slack: another person's approval or
//          changes-requested at this head holds it, waiting on new commits
//          or your call; a push re-arms the request
//   hand   you asked: it goes past an approval, and past another person's
//          changes-requested at this head only with
//          --despite-changes-requested (HUD_LOOP_DESPITE_CHANGES_REQUESTED=1)
// A changes-requested at an older head holds nothing: the review checks
// whether it was addressed.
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
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;
/** How much of a pull request's description an item carries. */
const BODY_EXCERPT = 600;

const PR_FIELDS = `
      url number title body state isDraft createdAt updatedAt additions deletions headRefOid headRefName
      author { login __typename }
      repository { nameWithOwner }
      files(first: 100) { nodes { path } }
      commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
      reviewRequests(first: 50) { nodes { requestedReviewer { ... on User { login } ... on Team { combinedSlug } } } }
      reviews(last: 50) { nodes { author { login __typename } state submittedAt commit { oid } } }
      comments(last: 50) { nodes { author { login __typename } createdAt } }
      reviewThreads(last: 50) { nodes { comments(last: 20) { nodes { author { login __typename } createdAt } } } }`;

/**
 * Results per page. Each result carries its files, reviews, comments and
 * thread comments, so a page of 50 makes GitHub time out (504) on a busy
 * search; 20 answers in a few seconds.
 */
const PAGE = 20;

const QUERY = `query($q: String!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: ${PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { ${PR_FIELDS} } }
  }
}`;

/** Search results read per query, at most: pages of 50 until there are no more or this many. */
export const MAX_RESULTS = 300;

const ONE = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${PR_FIELDS} } }
}`;

const PR_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;

/** Every check on a pull request's head, asked for only when its rollup is not green. */
const CHECKS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { commits(last: 1) { nodes { commit {
    statusCheckRollup { contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name status conclusion }
      ... on StatusContext { context state }
    } } }
  } } } } }
}`;

/** Checks that wait on a review: they turn green when the approval lands, so they never hold one. */
export const REVIEW_GATED = /codeowners|review[- ]?gate|approval|approved/i;

const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * Why a head's checks hold its review, or null when they do not: failing
 * checks first (the author's to fix), then running ones. Pure.
 */
export function ciHold(contexts, reviewGated = REVIEW_GATED) {
  const failing = [];
  let running = 0;
  for (const c of contexts ?? []) {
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
    // Where a request came from: a Slack ask owes the same respect to a
    // reviewer who already decided this head as an unrequested pass does.
    requestSource: env?.HUD_LOOP_REQUEST_SOURCE === "slack" ? "slack" : "hand",
    despiteChangesRequested: env?.HUD_LOOP_DESPITE_CHANGES_REQUESTED === "1",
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
    else if (a === "--group") {
      const g = argv[++i];
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(g ?? "")) throw new Error(`--group takes org/slug, not ${g}`);
      opts.groups.push(g.toLowerCase());
    } else if (a === "--team") {
      const t = argv[++i];
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(t ?? "")) throw new Error(`--team takes org/slug, not ${t}`);
      opts.teams.push(t.toLowerCase());
    }
    else if (a === "--bot-max-lines") opts.botMaxLines = Number(argv[++i]);
    else if (a === "--ci") opts.ci = true;
    else if (a === "--requested") opts.requested = true;
    else if (a === "--request-source") {
      const s = argv[++i];
      if (!["slack", "hand"].includes(s)) throw new Error(`--request-source takes slack or hand, not ${s}`);
      opts.requestSource = s;
    } else if (a === "--despite-changes-requested") opts.despiteChangesRequested = true;
    else if (a === "--review-gated") opts.reviewGated = new RegExp(argv[++i], "i");
    else throw new Error(`unknown argument ${a}`);
  }
  if (!queries.length || queries.some((q) => !q.q && !q.pr)) throw new Error("give at least one --query or --pr");
  return { queries, opts };
}

const isBot = (a) => !a || a.__typename === "Bot" || /\[bot\]$/.test(a.login ?? "");

/** A search result's pull request as a loop item. Pure, so it is tested without GitHub. */
export function toItem(pr, me, weight, opts) {
  if (!pr || !pr.url || !pr.repository) return null;
  const author = pr.author?.login ?? null;
  const reviews = pr.reviews?.nodes ?? [];
  const mine = reviews.filter((r) => r.author?.login === me && r.state !== "PENDING").map((r) => r.submittedAt).sort();
  const lastMine = mine.length ? mine[mine.length - 1] : null;
  const others = [
    ...reviews.map((r) => ({ a: r.author, at: r.submittedAt })),
    ...(pr.comments?.nodes ?? []).map((c) => ({ a: c.author, at: c.createdAt })),
    ...(pr.reviewThreads?.nodes ?? []).flatMap((t) => (t.comments?.nodes ?? []).map((c) => ({ a: c.author, at: c.createdAt }))),
  ].filter((e) => e.a && !isBot(e.a) && e.a.login !== me);
  const replies = lastMine ? others.filter((e) => e.at > lastMine).length : 0;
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
  const mineAtHead = reviews.some((r) => r.author?.login === me && r.state !== "PENDING" && r.commit?.oid === pr.headRefOid);
  // Your latest review asked for changes, at a head the PR has since moved
  // past: your block is what stands between the PR and its merge, and the
  // work is checking whether the blockers are fixed. Its own state: it is
  // dispatched (the review decides between a narrow prior-only check and a
  // full re-review), never held or skipped because someone else reviewed the
  // new head, and announced so the operator hears of it.
  const latestMine = reviews.filter((r) => r.author?.login === me && r.state !== "PENDING").sort((a, b) => String(a.submittedAt).localeCompare(String(b.submittedAt))).at(-1);
  const blockingStale = latestMine?.state === "CHANGES_REQUESTED" && latestMine.commit?.oid && latestMine.commit.oid !== pr.headRefOid;
  if (replies) item.attention = `${replies} ${replies === 1 ? "reply" : "replies"} since your last review`;
  if (blockingStale) {
    item.blocking_stale = true;
    item.attention_kind = "blocking";
    item.attention = `your changes-requested review stands at ${latestMine.commit.oid.slice(0, 7)}; the head is now ${String(pr.headRefOid).slice(0, 7)}${replies ? `, ${replies} ${replies === 1 ? "reply" : "replies"} since` : ""}`;
  }
  if (pr.isDraft) item.skip = "draft";
  else if (author === me) item.skip = "your own pull request";
  else if (mineAtHead) item.skip = "you reviewed this head";
  else if (opts.botMaxLines !== null && isBot(pr.author) && (pr.additions ?? 0) + (pr.deletions ?? 0) > opts.botMaxLines) {
    item.skip = `a bot's pull request over ${opts.botMaxLines} lines`;
  } else {
    const by = reviews.find(
      (r) => r.commit?.oid === pr.headRefOid && ["APPROVED", "CHANGES_REQUESTED"].includes(r.state) && !isBot(r.author) && r.author?.login !== me && r.author?.login !== author,
    );
    // Still waiting on you: a pending request to you, or to a team you named.
    const requested = (pr.reviewRequests?.nodes ?? []).map((n) => n.requestedReviewer).filter(Boolean);
    const waiting = requested.find((r) => r.login === me) ?? requested.find((r) => r.combinedSlug && (opts.teams ?? []).includes(r.combinedSlug.toLowerCase()));
    // Each other person's standing decision at this head: their latest
    // approval, changes-requested or dismissal there, a dismissal dropped.
    const decided = new Map();
    for (const r of [...reviews].sort((a, b) => String(a.submittedAt).localeCompare(String(b.submittedAt)))) {
      if (r.commit?.oid !== pr.headRefOid || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) continue;
      if (isBot(r.author) || r.author?.login === me || r.author?.login === author) continue;
      decided.set(r.author.login, r);
    }
    const standing = [...decided.values()];
    const crAtHead = standing.find((r) => r.state === "CHANGES_REQUESTED");
    const approvedAtHead = standing.find((r) => r.state === "APPROVED");
    const holdOn = (r, text, kind, forWhom) => {
      item.hold = text;
      item.hold_kind = kind;
      item.hold_by = r.author.login;
      item.hold_review = r.state === "APPROVED" ? "approved" : "requested changes";
      item.hold_for = forWhom;
    };
    // A block of yours at an older head is yours to lift, so no rule below
    // applies to it: they exist to spare a review nobody asked for.
    if (blockingStale) {
      // reviewed by someone else at this head: noted, never held or skipped
    } else if (opts.requested && opts.requestSource === "slack" && (crAtHead || approvedAtHead)) {
      // A Slack ask is someone else asking, not the operator deciding: a
      // person who already approved or blocked this head has answered it.
      // Held on this head, so a push re-arms the standing request.
      const r = crAtHead ?? approvedAtHead;
      const kind = waiting && !waiting.login ? "team" : "you";
      holdOn(r, `${r.author.login} ${r.state === "APPROVED" ? "approved this head" : "requested changes at this head"}; waiting on new commits or your call`, kind, kind === "team" ? waiting.combinedSlug : "you");
    } else if (opts.requested && crAtHead && !opts.despiteChangesRequested) {
      // A hand request forces past an approval, but not past another
      // person's block at this head unless the operator says so.
      holdOn(crAtHead, `${crAtHead.author.login} requested changes at this head; waiting on new commits, or request again with --despite-changes-requested`, "you", "you");
    } else if (opts.requested) {
      // The operator asked: reviewed by someone else at this head is noted, never held or skipped.
    } else if (by && waiting) {
      // Someone else reviewed this head and it still waits on you: a person's
      // call (often a quick approval), not another full review.
      const verb = by.state === "APPROVED" ? "approved" : "requested changes";
      item.hold = `${by.author.login} ${verb} at this head; still waiting on ${waiting.login ? "you" : waiting.combinedSlug}`;
      item.hold_kind = waiting.login ? "you" : "team";
      // The same, as fields, so a reader can label the hold without parsing it.
      item.hold_by = by.author.login;
      item.hold_review = verb;
      item.hold_for = waiting.login ? "you" : waiting.combinedSlug;
    } else if (by && opts.skipReviewedAtHead) item.skip = `reviewed at this head by ${by.author.login}`;
  }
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

/** One GraphQL call, retried twice on GitHub's own 502/503/504, a few seconds apart. */
async function graphql(args, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await graphqlOnce(args);
    } catch (e) {
      if (i >= tries || !/HTTP 50[234]/.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 3000 * i));
    }
  }
}

function graphqlOnce(args) {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`gh: ${String(stderr).trim().split("\n").pop() || err.message}`));
      try {
        resolve(JSON.parse(stdout).data);
      } catch (e) {
        reject(e);
      }
    });
  });
}

/**
 * Every page of a search, up to MAX_RESULTS: a search answers a page at a time,
 * and an older pull request that sorts past the first page is still waiting.
 */
export async function searchAll(q, { page = (after) => graphql(["api", "graphql", "-f", `query=${QUERY}`, "-f", `q=${q}`, ...(after ? ["-f", `after=${after}`] : [])]) } = {}) {
  let viewer = null;
  const nodes = [];
  let after = null;
  do {
    const data = await page(after);
    viewer = data?.viewer ?? viewer;
    nodes.push(...(data?.search?.nodes ?? []));
    const info = data?.search?.pageInfo;
    after = info?.hasNextPage ? info.endCursor : null;
  } while (after && nodes.length < MAX_RESULTS);
  return { viewer, search: { nodes } };
}

/** One search, or one named pull request, as { viewer, search: { nodes } }. */
function gh({ q, pr }) {
  let args;
  if (pr) {
    const [, owner, name, number] = PR_REF.exec(pr);
    args = ["api", "graphql", "-f", `query=${ONE}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`];
  } else return searchAll(q);
  return new Promise((resolve, reject) => {
    execFile("gh", args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`gh: ${String(stderr).trim().split("\n").pop() || err.message}`));
      try {
        const data = JSON.parse(stdout).data;
        if (!pr) return resolve(data);
        const one = data?.repository?.pullRequest;
        // A closed or merged pull request is not a candidate, the same as a search for open ones.
        resolve({ viewer: data?.viewer, search: { nodes: one && one.state !== "MERGED" && one.state !== "CLOSED" ? [one] : [] } });
      } catch (e) {
        reject(e);
      }
    });
  });
}

/** The checks on a pull request's head, through `gh`. */
async function headChecks(item) {
  const [owner, name] = item.repo.split("/");
  const data = await graphql(["api", "graphql", "-f", `query=${CHECKS}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${item.number}`]);
  return data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
}

/**
 * With --ci, holds each item the loop could act on whose head is not green.
 * Only those are asked about, so a green, skipped or held item costs nothing.
 */
export async function holdForCi(items, opts, checks = headChecks) {
  if (!opts.ci) return items;
  for (const item of items) {
    if (item.skip || item.hold || !item.checks || item.checks === "SUCCESS") continue;
    const why = ciHold(await checks(item), opts.reviewGated);
    if (why) Object.assign(item, { hold: why, hold_kind: "ci" });
  }
  return items;
}

/** A GitHub team's members' logins, through `gh`. */
function teamMembers(group) {
  const [org, slug] = group.split("/");
  return new Promise((resolve, reject) => {
    execFile("gh", ["api", "--paginate", `orgs/${org}/teams/${slug}/members`, "--jq", ".[].login"], { maxBuffer: 8 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`gh: members of ${group}: ${String(stderr).trim().split("\n").pop() || err.message}`));
      resolve(String(stdout).split("\n").filter(Boolean));
    });
  });
}

export async function main(argv, { search = gh, members = teamMembers, checks = headChecks } = {}) {
  const { queries, opts } = parseArgs(argv);
  // Each --group resolved once per pass, so an item can say which groups its author is in.
  opts.members = {};
  for (const g of opts.groups) opts.members[g] = await members(g);
  const results = [];
  for (const query of queries) results.push({ data: await search(query), weight: query.weight });
  process.stdout.write(JSON.stringify(await holdForCi(merge(results, opts), opts, checks)) + "\n");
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
