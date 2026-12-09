// scripts/pr-context.mjs against a fake api.github.com (fixtures/context/
// fake-github.mjs) serving the canned PRs in fixtures/context/fake-pr.mjs.
// The fake is passed in as `fetch`, so no test touches the network or gh.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { main, repoFromRemote, resolveToken } from "../../../scripts/pr-context.mjs";
import { fakeGithub } from "./fixtures/context/fake-github.mjs";
import { largePr, typicalPr } from "./fixtures/context/fake-pr.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const PR_CONTEXT = path.join(ROOT, "scripts", "pr-context.sh");
const GOLDEN = path.join(HERE, "fixtures", "context", "pr-context.golden.json");
const HAND_FIXTURE = path.join(HERE, "fixtures", "context", "pr-context.json");
const TOKEN = "ghs_SENTINEL_token_never_printed";

/** Run the CLI in-process against `data`. */
async function run(data, { args = ["--pr", "acme/repo#100", "--similar", "3"], fail = [], maxPages, tokenSource } = {}) {
  const log = [];
  const out = [];
  const err = [];
  const code = await main(args, {
    fetch: fakeGithub(data, { fail: new Set(fail), log }),
    env: { GH_TOKEN: TOKEN },
    tokenSource: tokenSource ?? (() => assert.fail("gh auth token must not run when GH_TOKEN is set")),
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    maxPages,
  });
  return { code, stdout: out.join(""), stderr: err.join(""), log };
}

/** The document minus its timestamp, re-serialised so key order counts. */
function canon(stdout) {
  const doc = JSON.parse(stdout);
  delete doc.generated_at;
  return JSON.stringify(doc, null, 2);
}

/** n threads on distinct files, thread i having comments(i) comments. */
function manyThreads(n, comments) {
  const pr = typicalPr();
  const nodes = [];
  for (let t = 0; t < n; t++) {
    const cs = [];
    for (let c = 0; c < comments(t); c++) {
      const at = new Date(Date.UTC(2026, 10, 1, 0, 0, 0) + t * 1000 + c).toISOString();
      cs.push({ author: { login: "dev-one", __typename: "User" }, body: `${t}/${c}`, createdAt: at, url: `https://x/${t}/${c}` });
    }
    nodes.push({ id: `T${t}`, isResolved: false, isOutdated: false, path: `pkg/f${t}.go`, line: 1, originalLine: 1, comments: { nodes: cs } });
  }
  pr.threads.data.repository.pullRequest.reviewThreads.nodes = nodes;
  return pr;
}

// ---------------------------------------------------------------- document

test("a typical PR matches the golden document, key order included", async () => {
  const r = await run(typicalPr());
  assert.equal(r.code, 0, r.stderr);
  assert.equal(canon(r.stdout), fs.readFileSync(GOLDEN, "utf8").trimEnd());
});

test("a PR whose threads are megabytes of JSON still produces a full document", async () => {
  const r = await run(largePr());
  assert.equal(r.code, 0, r.stderr.slice(-2000));
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.threads.status, "ok");
  assert.equal(doc.threads.count, 100);
  assert.equal(doc.threads.items[99].comments.length, 50);
  assert.equal(doc.bot_findings.status, "ok");
  assert.ok(r.stdout.length > 2 * 1024 * 1024, `expected a multi-MiB document, got ${r.stdout.length} bytes`);
});

test("threads past the first hundred, and comments past the first page, are all collected", async () => {
  const r = await run(manyThreads(230, (t) => (t === 7 ? 260 : 2)));
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.threads.count, 230);
  assert.equal(doc.threads.reason, null);
  assert.equal(doc.threads.items[7].comments.length, 260);
  assert.deepEqual(doc.threads.items[7].comments.slice(-1).map((c) => c.body), ["7/259"]);
  const threadPages = r.log.filter((x) => x.query?.includes("reviewThreads("));
  assert.equal(threadPages.length, 3, "230 threads take three pages of 100");
  assert.ok(r.log.some((x) => x.query?.includes("node(id:")), "the long thread's later comments are fetched by node");
});

test("pagination stops at the page cap and says so on the section", async () => {
  const r = await run(manyThreads(500, () => 1), { maxPages: 3 });
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.threads.status, "ok");
  assert.equal(doc.threads.count, 300);
  assert.match(doc.threads.reason, /stopped after 3 pages; more review threads exist/);
  assert.equal(r.log.filter((x) => x.query?.includes("reviewThreads(")).length, 3);
});

test("PR files, reviews and comments past the first hundred are all collected", async () => {
  const pr = typicalPr();
  pr.meta.files = Array.from({ length: 150 }, (_, i) => ({ path: `f${i}.go`, additions: 1, deletions: 0, changeType: "MODIFIED" }));
  pr.meta.comments = Array.from({ length: 120 }, (_, i) => ({ author: { login: "dev-one" }, createdAt: `2026-11-01T00:00:${String(i % 60).padStart(2, "0")}Z`, url: `https://x/c${i}`, body: `c${i}` }));
  const r = await run(pr);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.pr.files.length, 150);
  assert.equal(doc.reviews.items.filter((x) => x.kind === "comment").length, 120);
});

test("a review or PR comment from an app account counts as a bot, though GraphQL drops its [bot] suffix", async () => {
  const pr = typicalPr();
  pr.meta.reviews.push({ author: { login: "house-app", __typename: "Bot" }, state: "COMMENTED", submittedAt: "2026-11-02T10:00:00Z", body: "scan: clean" });
  pr.meta.comments.push({ author: { login: "tracker", __typename: "Bot" }, createdAt: "2026-11-02T10:05:00Z", url: "https://x/c", body: "linked" });
  pr.meta.reviews.push({ author: { login: "person", __typename: "User" }, state: "APPROVED", submittedAt: "2026-11-02T11:00:00Z", body: "ok" });
  const r = await run(pr);
  assert.equal(r.code, 0, r.stderr);
  const byAuthor = Object.fromEntries(JSON.parse(r.stdout).reviews.items.map((x) => [x.author, x.is_bot]));
  assert.equal(byAuthor["house-app"], true);
  assert.equal(byAuthor.tracker, true);
  assert.equal(byAuthor.person, false);
  const prQuery = r.log.map((x) => x.query ?? "").find((q) => q.includes("reviews(first:"));
  assert.match(prQuery, /reviews\(first:\d+\)\{.*?nodes\{author\{login __typename\}/, "the reviews selection asks for the author type");
  assert.match(prQuery, /comments\(first:\d+\)\{.*?nodes\{author\{login __typename\}/, "the comments selection asks for the author type");
});

test("a submitted review records the commit it was made at, so a re-review can tell which head a verdict covered", async () => {
  const pr = typicalPr();
  pr.meta.reviews.push({ author: { login: "person", __typename: "User" }, state: "CHANGES_REQUESTED", submittedAt: "2026-11-03T09:00:00Z", url: "https://x/r", body: "no", commit: { oid: "abc123" } });
  const r = await run(pr);
  assert.equal(r.code, 0, r.stderr);
  const item = JSON.parse(r.stdout).reviews.items.find((x) => x.url === "https://x/r");
  assert.equal(item.commit, "abc123");
  const prQuery = r.log.map((x) => x.query ?? "").find((q) => q.includes("reviews(first:"));
  assert.match(prQuery, /reviews\(first:\d+\)\{.*?nodes\{author\{login __typename\} state submittedAt url body commit\{oid\}\}/, "the reviews selection asks for the commit");
});

// ---------------------------------------------------------------- failures

test("a failing thread query degrades only that section", async () => {
  const r = await run(typicalPr(), { fail: ["threads"] });
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual(
    { status: doc.threads.status, count: doc.threads.count, items: doc.threads.items },
    { status: "unavailable", count: 0, items: [] },
  );
  assert.match(doc.threads.reason, /^review-thread query failed: HTTP 502: Bad Gateway/);
  assert.equal(doc.reviews.status, "ok");
  assert.equal(doc.claims.status, "ok");
  assert.deepEqual(doc.bot_findings.items.map((x) => x.source), ["review", "review"], "bot findings fall back to reviews alone");
});

test("a 404 on one linked issue marks that ticket, not the section", async () => {
  const r = await run(typicalPr(), { fail: ["issue:acme/repo#42"] });
  assert.equal(r.code, 0, r.stderr);
  const t = JSON.parse(r.stdout).linked_tickets;
  assert.equal(t.status, "ok");
  const i42 = t.items.find((x) => x.key === "acme/repo#42");
  assert.deepEqual(i42.fetch, { status: "unavailable", reason: "HTTP 404: Not Found" });
  assert.equal(t.items.find((x) => x.key === "acme/repo#41").fetch.status, "ok");
});

test("a failing similar-PR probe is reported on that probe, not the section", async () => {
  const r = await run(typicalPr(), { fail: ["pr_list", "history", "search:blob", "search:token", "search:signing"] });
  assert.equal(r.code, 0, r.stderr);
  const sim = JSON.parse(r.stdout).similar_prs;
  assert.equal(sim.status, "unavailable");
  assert.equal(sim.probes.same_author.status, "unavailable");
  assert.match(sim.probes.same_author.reason, /^same-author search failed: HTTP 502: Bad Gateway/);
  assert.match(sim.probes.same_files.reason, /^commit-history query failed: HTTP 502/);
  assert.match(sim.probes.title_keywords.reason, /^title search failed: HTTP 422: Validation Failed/);
});

test("an unreadable PR is fatal, with GitHub's reason", async () => {
  const r = await run(typicalPr(), { fail: ["pr_view"] });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /pr-context: cannot read acme\/repo#100: GraphQL: Could not resolve to a PullRequest/);
});

// ---------------------------------------------------------------- requests

test("every request is a read with the token, the API version and a generic user agent", async () => {
  const r = await run(typicalPr());
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.log.length > 0);
  for (const x of r.log) {
    assert.equal(x.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(x.headers["x-github-api-version"], "2022-11-28");
    assert.equal(x.headers["user-agent"], "agents-pr-context");
    assert.ok(x.url.startsWith("https://api.github.com/"), x.url);
    if (x.method === "POST") {
      assert.equal(x.url, "https://api.github.com/graphql");
      assert.doesNotMatch(x.query, /\bmutation\b/);
    } else {
      assert.equal(x.method, "GET");
    }
  }
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), "the token never reaches the output");
});

test("--similar 0 skips the section and its probes", async () => {
  const r = await run(typicalPr(), { args: ["--pr", "100", "--repo", "acme/repo", "--similar", "0"] });
  assert.equal(r.code, 0, r.stderr);
  const sim = JSON.parse(r.stdout).similar_prs;
  assert.deepEqual(sim, { status: "skipped", reason: "similar-PR discovery disabled (--similar 0)", count: 0, probes: {}, items: [] });
  assert.ok(!r.log.some((x) => /\bsearch\(|history\(/.test(x.query ?? "")));
});

test("bad arguments are refused before any token lookup or request", async () => {
  for (const [args, msg] of [
    [[], /--pr is required/],
    [["--pr", "acme/repo#x"], /could not parse PR number/],
    [["--pr", "1", "--repo", "acme"], /--repo must be owner\/repo/],
    [["--pr", "acme/repo#1", "--similar", "two"], /--similar must be a number/],
  ]) {
    const err = [];
    const code = await main(args, {
      fetch: () => assert.fail("no request expected"),
      env: {},
      tokenSource: () => assert.fail("no token lookup expected"),
      stdout: () => {},
      stderr: (s) => err.push(s),
    });
    assert.equal(code, 1, args.join(" "));
    assert.match(err.join(""), msg);
  }
});

// ---------------------------------------------------------------- token

test("the token comes from GH_TOKEN, then GITHUB_TOKEN, then one `gh auth token`", () => {
  let calls = 0;
  const gh = () => {
    calls++;
    return "from-gh\n";
  };
  assert.equal(resolveToken({ GH_TOKEN: "a", GITHUB_TOKEN: "b" }, gh), "a");
  assert.equal(resolveToken({ GITHUB_TOKEN: "b" }, gh), "b");
  assert.equal(calls, 0);
  assert.equal(resolveToken({}, gh), "from-gh");
  assert.equal(calls, 1);
  assert.throws(() => resolveToken({}, () => ""), /no GitHub token: set GH_TOKEN or GITHUB_TOKEN, or log in with `gh auth login`/);
  assert.throws(() => resolveToken({}, () => null), /no GitHub token/);
});

test("with no token in the environment, gh supplies it once and it is used", async () => {
  let calls = 0;
  const log = [];
  const out = [];
  const code = await main(["--pr", "acme/repo#100", "--similar", "0"], {
    fetch: fakeGithub(typicalPr(), { log }),
    env: {},
    tokenSource: () => {
      calls++;
      return `${TOKEN}\n`;
    },
    stdout: (s) => out.push(s),
    stderr: () => {},
  });
  assert.equal(code, 0);
  assert.equal(calls, 1);
  assert.ok(log.every((x) => x.headers.authorization === `Bearer ${TOKEN}`));
  assert.ok(!out.join("").includes(TOKEN));
});

test("a remote URL names its owner/repo, in https and ssh forms", () => {
  assert.equal(repoFromRemote("https://github.com/acme/repo.git"), "acme/repo");
  assert.equal(repoFromRemote("https://github.com/acme/repo"), "acme/repo");
  assert.equal(repoFromRemote("git@github.com:acme/repo.git"), "acme/repo");
  assert.equal(repoFromRemote("ssh://git@github.com/acme/repo.git"), "acme/repo");
  assert.equal(repoFromRemote("https://gitlab.com/acme/repo.git"), null);
  assert.equal(repoFromRemote(""), null);
});

// ---------------------------------------------------------------- shape, CLI

test("every key the hand-written consumer fixture uses is still emitted", async () => {
  const doc = JSON.parse((await run(typicalPr())).stdout);
  const hand = JSON.parse(fs.readFileSync(HAND_FIXTURE, "utf8"));
  for (const [section, value] of Object.entries(hand)) {
    assert.ok(section in doc, `missing section ${section}`);
    if (value && typeof value === "object") {
      for (const k of Object.keys(value)) assert.ok(k in doc[section], `missing ${section}.${k}`);
    }
  }
  const keys = (o) => Object.keys(o).sort();
  assert.deepEqual(keys(doc.threads.items[0]), keys(hand.threads.items[0]));
  assert.deepEqual(keys(doc.threads.items[0].comments[0]), keys(hand.threads.items[0].comments[0]));
  assert.deepEqual(keys(doc.reviews.items[0]), keys(hand.reviews.items[0]));
});

test("with fewer than three files, the spare history slots credit the first path", async () => {
  const pr = typicalPr();
  pr.meta.files = pr.meta.files.slice(0, 1);
  const r = await run(pr);
  assert.equal(r.code, 0, r.stderr);
  const sim = JSON.parse(r.stdout).similar_prs;
  assert.deepEqual(sim.probes.same_files.paths, ["registry/blob.go"]);
  const pr80 = sim.items.find((x) => x.number === 80);
  assert.equal(pr80.relevance, "touches registry/blob.go", "no detail may read a bare `touches `");
});

test("run through a symlink on PATH, as install.sh links it, --help prints the header", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-context-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.symlinkSync(PR_CONTEXT, path.join(dir, "pr-context.sh"));
  const r = spawnSync("bash", [path.join(dir, "pr-context.sh"), "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^pr-context — gather the raw material/);
  assert.match(r.stdout, /--similar {5}how many similar PRs/);
});
