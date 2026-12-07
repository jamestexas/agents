#!/usr/bin/env node
// A `discover` command for hud loop: open pull requests from GitHub searches,
// printed as loop items (a JSON array). Read-only; it asks GitHub through `gh`.
//
//   node github-prs.mjs --query "<search>" [--weight N] [--query ...]
//                       [--skip-reviewed-at-head] [--bot-max-lines N]
//
// Each --query is a GitHub search ("is:open is:pr review-requested:@me"); a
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
// --skip-reviewed-at-head, one that
// another person already reviewed at its current head; with --bot-max-lines,
// a bot's pull request larger than N changed lines.

import { execFile } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

const QUERY = `query($q: String!) {
  viewer { login }
  search(query: $q, type: ISSUE, first: 50) {
    nodes { ... on PullRequest {
      url number title body isDraft createdAt updatedAt additions deletions headRefOid headRefName
      author { login __typename }
      repository { nameWithOwner }
      files(first: 100) { nodes { path } }
      reviews(last: 50) { nodes { author { login __typename } state submittedAt commit { oid } } }
      comments(last: 50) { nodes { author { login __typename } createdAt } }
      reviewThreads(last: 50) { nodes { comments(last: 20) { nodes { author { login __typename } createdAt } } } }
    } }
  }
}`;

export function parseArgs(argv) {
  const queries = [];
  const opts = { skipReviewedAtHead: false, botMaxLines: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--query") queries.push({ q: argv[++i], weight: 0 });
    else if (a === "--weight") {
      if (!queries.length) throw new Error("--weight comes after the --query it weighs");
      queries[queries.length - 1].weight = Number(argv[++i]) || 0;
    } else if (a === "--skip-reviewed-at-head") opts.skipReviewedAtHead = true;
    else if (a === "--bot-max-lines") opts.botMaxLines = Number(argv[++i]);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!queries.length || queries.some((q) => !q.q)) throw new Error("give at least one --query");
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
    waiting_since: lastMine ?? pr.createdAt,
  };
  const mineAtHead = reviews.some((r) => r.author?.login === me && r.state !== "PENDING" && r.commit?.oid === pr.headRefOid);
  if (replies) item.attention = `${replies} ${replies === 1 ? "reply" : "replies"} since your last review`;
  if (pr.isDraft) item.skip = "draft";
  else if (author === me) item.skip = "your own pull request";
  else if (mineAtHead) item.skip = "you reviewed this head";
  else if (opts.botMaxLines !== null && isBot(pr.author) && (pr.additions ?? 0) + (pr.deletions ?? 0) > opts.botMaxLines) {
    item.skip = `a bot's pull request over ${opts.botMaxLines} lines`;
  } else if (opts.skipReviewedAtHead) {
    const by = reviews.find(
      (r) => r.commit?.oid === pr.headRefOid && ["APPROVED", "CHANGES_REQUESTED"].includes(r.state) && !isBot(r.author) && r.author?.login !== me && r.author?.login !== author,
    );
    if (by) item.skip = `reviewed at this head by ${by.author.login}`;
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

function gh(q) {
  return new Promise((resolve, reject) => {
    execFile("gh", ["api", "graphql", "-f", `query=${QUERY}`, "-f", `q=${q}`], { maxBuffer: 32 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`gh: ${String(stderr).trim().split("\n").pop() || err.message}`));
      try {
        resolve(JSON.parse(stdout).data);
      } catch (e) {
        reject(e);
      }
    });
  });
}

export async function main(argv, { search = gh } = {}) {
  const { queries, opts } = parseArgs(argv);
  const results = [];
  for (const { q, weight } of queries) results.push({ data: await search(q), weight });
  process.stdout.write(JSON.stringify(merge(results, opts)) + "\n");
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
