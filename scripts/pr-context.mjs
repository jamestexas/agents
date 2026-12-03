#!/usr/bin/env node
// pr-context — gather the raw material a reviewer needs BEFORE forming any
// finding, as one structured JSON document.
//
// It answers the questions you should not be guessing at while reviewing: what
// does this PR CLAIM, what has already been SAID about it (and was that thread
// resolved or just buried), what did the BOTS flag, which TICKET is it supposed
// to satisfy, and which PAST PRs rhyme with it. It forms no findings and reaches
// no verdict — that judgment stays with the reviewer and the skill (see
// skills/pr-review/SKILL.md and the dimension sidecar skills/pr-review/DIMENSIONS.md).
//
// READ-ONLY BY CONSTRUCTION. Every call is a GET through `gh`, with one apparent
// exception that is not one in substance: GitHub's GraphQL endpoint is POST-only
// even for reads, and the review-thread query is the only source of
// resolved/unresolved state. That document is a `query`; gql() refuses to send
// anything containing the word `mutation`, so "we POST" can never quietly become
// "we write". There is no flag, branch, or env var that makes this mutate
// anything.
//
// `gh` is only the authenticated transport: it is spawned with an argument
// array, request bodies go to it on stdin, and only its stdout is parsed. All
// JSON shaping happens here. The shell version passed whole sections to jq as
// argv strings, and Linux refuses any single one over 128 KiB, so a PR with a
// few hundred review comments failed with "Argument list too long".
//
// Ticket fetching is deliberately gh-only. GitHub issues are fetched in full;
// Linear-style KEY-N refs are reported as detected-but-not-fetched rather than
// bolting a second credential and a second audit surface onto a read-only tool.
//
// OUTPUT: one JSON object on stdout; progress and warnings on stderr. Every
// section is always present and always carries a status, so an empty section is
// never ambiguous:
//   ok           queried; returned at least one item
//   empty        queried; returned nothing — "we looked, there is nothing here"
//   unavailable  could not be queried; `reason` says why — "we did not look"
//   skipped      deliberately not queried (a flag turned it off)
// `items` is always an array. A failing API degrades ONE section to
// `unavailable`; it never aborts the run. Output can be large: bot review bodies
// are kept verbatim, because truncating context inside a context-gathering tool
// is the wrong default.
//
// Usage:
//   scripts/pr-context.sh --pr <owner/repo#N|N> [--repo owner/repo]
//       [--similar N] [--help]
//
//   # Full context for a PR, saved for the review pass:
//   scripts/pr-context.sh --pr owner/repo#123 > /tmp/ctx.json
//
//   # Faster: skip the similar-PR probes (the slowest section):
//   scripts/pr-context.sh --pr 123 --repo owner/repo --similar 0
//
//   --pr          PR as `owner/repo#N`, or bare `N` with --repo / the cwd repo
//   --repo        owner/repo, when --pr is a bare number
//   --similar     how many similar PRs to return (default 5; 0 skips the section)
//   --help

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

class Fatal extends Error {}
const die = (msg) => {
  throw new Fatal(msg);
};
const note = (msg) => process.stderr.write(`pr-context: ${msg}\n`);

// First line of a message, clipped — enough to say why a section is unavailable
// without pasting an API's whole tantrum into the JSON.
const brief = (s) => String(s ?? "").split("\n")[0].slice(0, 200);

// ---------------------------------------------------------------------------
// Transport.
// ---------------------------------------------------------------------------

/**
 * Run gh. Its stderr is kept apart from stdout: gh >= 2.105 prints advisory
 * "hint: ..." lines there, which must never reach a JSON parser.
 * @returns {{ok: boolean, stdout: string, why: string}}
 */
function gh(args, input) {
  const r = spawnSync("gh", args, { input, encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.error) return { ok: false, stdout: "", why: r.error.message };
  if (r.status !== 0) return { ok: false, stdout: r.stdout, why: r.stderr.trim() || r.stdout.trim() || `gh exited ${r.status}` };
  return { ok: true, stdout: r.stdout, why: "" };
}

/** gh's stdout as JSON; a failed call or unparseable output is {ok: false}. */
function ghJson(args, input) {
  const r = gh(args, input);
  if (!r.ok) return { ok: false, why: r.why };
  try {
    return { ok: true, value: JSON.parse(r.stdout) };
  } catch {
    return { ok: false, why: `gh returned something other than JSON: ${brief(r.stdout)}` };
  }
}

// ---------------------------------------------------------------------------
// Section plumbing — one shape for every section, so a consumer tests
// `.<section>.status` uniformly and never has to infer meaning from an empty list.
// ---------------------------------------------------------------------------

const section = (status, reason, items) => ({ status, reason: reason || null, count: items.length, items });

/** `ok` when the query returned something, `empty` when it genuinely returned nothing. */
const found = (items, emptyReason) => (items.length ? section("ok", "", items) : section("empty", emptyReason, items));

/** Stable sort by a string key, comparing by code point as jq does. */
function sortBy(xs, key) {
  return xs
    .map((x, i) => [x, i])
    .sort(([a, i], [b, j]) => cmp(key(a), key(b)) || i - j)
    .map(([x]) => x);
}
function cmp(a, b) {
  if (Array.isArray(a)) {
    for (let k = 0; k < Math.min(a.length, b.length); k++) {
      const c = cmp(a[k], b[k]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  if (typeof a === "number") return a - b;
  return a < b ? -1 : a > b ? 1 : 0;
}
const uniqueSorted = (xs) => [...new Set(xs)].sort(cmp);

// Bot authorship. `__typename == "Bot"` and a `[bot]` login suffix are the
// reliable signals; the named list catches reviewers that post as ordinary Users
// (GitHub's own Copilot reviewer is one) and is expected to need occasional
// additions — a miss downgrades a bot finding to a human one, never drops it.
const BOT_RE =
  /\[bot\]$|^(coderabbitai|sourcery-ai|greptile|ellipsis-dev|deepsource|sonarcloud|sonarqubecloud|codecov|snyk-bot|dependabot|renovate|codiumai|qodo|cursor|devin-ai-integration|copilot-pull-request-reviewer|github-actions|codeclimate|semgrep|restyled)/;
const login = (x) => x?.author?.login ?? "ghost";

// ---------------------------------------------------------------------------
// Description parsing.
// ---------------------------------------------------------------------------

/**
 * The body's lines with fenced code and HTML comments blanked out (blanked, not
 * deleted, so line numbers still point at the real description).
 */
export function cleanBody(body) {
  let fence = false;
  let html = false;
  return lines(body).map((raw) => {
    let s = raw.replace(/\r$/, "");
    if (html) {
      if (s.includes("-->")) html = false;
      return "";
    }
    if (s.includes("<!--") && !s.includes("-->")) {
      html = true;
      return "";
    }
    s = s.replace(/<!--.*-->/g, "");
    if (/^\s*```/.test(s) || /^\s*~~~/.test(s)) {
      fence = !fence;
      return "";
    }
    return fence ? "" : s;
  });
}

/** A text's lines as awk sees them: a trailing newline ends the last line. */
function lines(text) {
  const t = String(text ?? "");
  if (t === "") return [];
  const ls = t.split("\n");
  if (ls[ls.length - 1] === "") ls.pop();
  return ls;
}

/**
 * Claims — the description's own assertions, verbatim and line-numbered so a
 * later step can quote one back and check it against the diff. What survives
 * the cleaning is any line that asserts something: a checklist item of any
 * length, or a sentence of four words or more. Headings, rules, bare images,
 * raw HTML and table rows are scaffolding, not claims.
 */
export function claimLines(clean) {
  const out = [];
  clean.forEach((line, i) => {
    const s = line.trim();
    if (s === "") return;
    if (/^#{1,6} /.test(s)) return;
    if (/^([-*_]\s*){3,}$/.test(s)) return;
    if (/^!\[/.test(s)) return;
    if (/^<[^>]*>$/.test(s)) return;
    if (/^\|/.test(s)) return;
    const checklist = /^[-*+]\s*\[[ xX]\]/.test(s);
    if (!checklist && s.split(/\s+/).length < 4) return;
    out.push({ line: i + 1, text: line });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Linked tickets.
//
// GitHub issues come from two places: the PR's declared closing references (the
// authoritative link) and bare `#N` / `owner/repo#N` mentions in the cleaned
// body. Each is fetched and mined for acceptance criteria.
//
// Linear-style KEY-N refs are DETECTED and reported but not fetched — see the
// header. The denylist exists because `[A-Z]+-[0-9]+` also matches UTF-8,
// SHA-256, CVE-2024, and — since branch names are matched case-insensitively to
// catch Linear's own lowercase `user/eng-123-slug` convention — ordinary
// branches like `fix/issue-14386`. The asymmetry is deliberate: a real team key
// wrongly filtered out is still sitting in the claims text where a reviewer will
// see it, whereas a section full of phantom tickets is one nobody reads.
// ---------------------------------------------------------------------------

const LINEAR_DENY = new Set(
  (
    "UTF SHA RFC CVE GHSA ISO IEC AES RSA ECDSA HTTP HTTPS HTTP2 IPV IPV4 IPV6 IP ADR PR ID UID UUID API SDK JSON YAML TOML XML HTML CSS SQL GPT LLM MD X X86 ARM AMD CI CD OSS TLS SSL JWT OIDC SAML PEP RHEL MACOS GO NODE PY V SEMVER BASE UTC GMT ES IE COVID WCAG ARIA " +
    "ISSUE ISSUES GH FIX FIXES FIXED BUG BUGS FEAT FEATURE TASK CHORE WIP DRAFT REVERT EPIC TEST TESTS PART STEP PHASE TOP REF REFS TICKET PATCH HOTFIX RELEASE MILESTONE NOTE TODO FIXME ERROR WARN DEBUG INFO TRACE SPEC DOC DOCS README CHANGELOG LICENSE"
  ).split(" "),
);

/** Acceptance criteria: a section under an Acceptance/Done-when heading (or a bolded pseudo-heading), else the body's checklist items. */
export function acceptanceCriteria(body) {
  const ls = lines(body);
  const grabbed = [];
  let grab = false;
  for (const raw of ls) {
    const s = raw.replace(/\r$/, "");
    const head = /^#{1,6} /.test(s) || /^\*\*[^*]+\*\*:?\s*$/.test(s);
    if (head) {
      grab = /acceptance|definition of done|success criteria|done when|exit criteria/.test(s.toLowerCase());
      continue;
    }
    if (grab && /\S/.test(s)) grabbed.push(s);
  }
  if (grabbed.length) return { status: "ok", source: "heading", text: grabbed.join("\n") };
  const checks = ls.filter((l) => /^\s*[-*+]\s*\[[ xX]\]/.test(l));
  if (checks.length) return { status: "ok", source: "checklist", text: checks.join("\n") };
  return { status: "empty", source: null, text: null };
}

/** owner/repo#N refs: closing references first, then body mentions; sources merged. */
function issueRefs(meta, clean, repo) {
  const refs = new Map(); // "owner/repo\tN" -> Set(sources)
  const add = (r, n, src) => {
    const k = `${r}\t${n}`;
    if (!refs.has(k)) refs.set(k, new Set());
    refs.get(k).add(src);
  };
  for (const c of meta.closingIssuesReferences ?? []) {
    const owner = c?.repository?.owner?.login;
    const name = c?.repository?.name;
    add(owner && name ? `${owner}/${name}` : repo, c.number, "closing-reference");
  }
  const re = /(?:^|[^A-Za-z0-9_/-])((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#[0-9]+)/g;
  for (const line of clean) {
    for (const m of line.matchAll(re)) {
      const ref = m[1];
      const [r, n] = ref.includes("/") ? ref.split("#") : [repo, ref.slice(1)];
      add(r, Number(n), "body-mention");
    }
  }
  return [...refs].map(([k, srcs]) => {
    const [r, n] = k.split("\t");
    return { repo: r, num: Number(n), sources: uniqueSorted([...srcs]) };
  });
}

function githubTicket({ repo, num, sources }) {
  const key = `${repo}#${num}`;
  const r = ghJson(["api", `repos/${repo}/issues/${num}`]);
  if (!r.ok) {
    return {
      kind: "github-issue", key, repo, ref: num, sources,
      url: null, title: null, state: null,
      fetch: { status: "unavailable", reason: brief(r.why) },
      acceptance_criteria: { status: "unavailable", source: null, text: null },
    };
  }
  const issue = r.value;
  return {
    kind: "github-issue", key, repo, ref: num, sources,
    url: issue.html_url ?? null, title: issue.title ?? null, state: issue.state ?? null,
    labels: (issue.labels ?? []).map((l) => l?.name ?? null),
    fetch: { status: "ok", reason: null },
    acceptance_criteria: acceptanceCriteria(issue.body ?? ""),
  };
}

function linearTickets(clean, title, headRef) {
  const keys = new Map(); // key -> Set(sources)
  const add = (key, src) => {
    if (LINEAR_DENY.has(key.split("-")[0])) return;
    if (!keys.has(key)) keys.set(key, new Set());
    keys.get(key).add(src);
  };
  const KEY = /\b[A-Z][A-Z0-9]{1,9}-[0-9]+\b/g;
  for (const line of clean) {
    for (const m of line.matchAll(/linear\.app\/[^/\s]+\/issue\/([A-Z][A-Z0-9]{0,9}-[0-9]+)/g)) add(m[1], "url");
    for (const m of line.matchAll(KEY)) add(m[0], "body");
  }
  for (const m of String(title).matchAll(KEY)) add(m[0], "title");
  for (const m of String(headRef).toUpperCase().matchAll(KEY)) add(m[0], "branch");
  return [...keys].map(([key, srcs]) => ({
    kind: "linear", key, repo: null, ref: null,
    sources: uniqueSorted([...srcs]), url: null, title: null, state: null,
    fetch: { status: "unavailable", reason: "detected but not fetched: pr-context.sh is gh-only by design, so it holds no Linear credential" },
    acceptance_criteria: { status: "unavailable", source: null, text: null },
  }));
}

// ---------------------------------------------------------------------------
// Similar PRs — three independent probes (same author, same files, title
// keywords), merged and scored by how many probes surfaced the same PR.
//
// Each probe reports its own status. A PR that "found nothing" and a probe that
// "could not run" are different facts, and a reviewer deciding whether this
// change has precedent needs to tell them apart.
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  "the and for with that this from into when then than make only also does will should would could been have test tests fix fixes feat chore docs refactor update updates adds remove removes support using use not are was were has had its your our all any new old more less allow allows handle avoid".split(" "),
);

/** Up to three distinctive title words: four letters or more, no stopwords, no conventional-commit prefix. */
export function titleKeywords(title) {
  const words = String(title)
    .toLowerCase()
    .replace(/^[a-z]+(\([^)]*\))?!?:\s*/, "")
    .split(/[^a-z0-9]+/);
  const out = [];
  for (const w of words) {
    if (w.length >= 4 && !STOPWORDS.has(w) && !out.includes(w)) out.push(w);
    if (out.length === 3) break;
  }
  return out;
}

const candidate = (pr, probe, detail) => ({
  number: pr.number, title: pr.title, url: pr.url,
  state: String(pr.state ?? "").toLowerCase(), probe, detail,
});

// probeResult folds a probe's candidates into a status. One rule for all three
// probes, so what `ok`/`empty`/`unavailable` mean cannot drift between them:
// results are `ok` even if a sibling query errored; no results plus an error is
// `unavailable`; no results and no error means the probe genuinely found
// nothing, and emptyWhy says why there was nothing to find.
function probeResult(cands, err, extra, emptyWhy = "") {
  if (cands.length) return { status: "ok", reason: null, candidates: cands.length, ...extra };
  if (err) return { status: "unavailable", reason: err, candidates: 0, ...extra };
  return { status: "empty", reason: emptyWhy || null, candidates: 0, ...extra };
}

const FILE_Q =
  "query($owner:String!,$name:String!,$p0:String!,$p1:String!,$p2:String!){repository(owner:$owner,name:$name){defaultBranchRef{target{... on Commit{f0:history(first:3,path:$p0){nodes{associatedPullRequests(first:2){nodes{number title url state}}}} f1:history(first:3,path:$p1){nodes{associatedPullRequests(first:2){nodes{number title url state}}}} f2:history(first:3,path:$p2){nodes{associatedPullRequests(first:2){nodes{number title url state}}}}}}}}}";

function similarPrs(ctx, meta, limit) {
  if (limit === 0) {
    return { status: "skipped", reason: "similar-PR discovery disabled (--similar 0)", count: 0, probes: {}, items: [] };
  }
  note("probing for similar PRs (author / files / title keywords)");
  const probes = {};
  const pool = [];

  // Probe A: same author.
  const author = meta.author?.login ?? "";
  let cands = [];
  let err = "";
  if (!author) {
    err = "PR author could not be resolved";
  } else {
    const r = ghJson(["pr", "list", "--repo", ctx.repo, "--author", author, "--state", "all", "--limit", String(limit * 3), "--json", "number,title,url,state"]);
    if (!r.ok) err = `gh pr list failed: ${brief(r.why)}`;
    else cands = (Array.isArray(r.value) ? r.value : []).map((p) => candidate(p, "same_author", `same author (${author})`));
  }
  probes.same_author = probeResult(cands, err, {});
  pool.push(...cands);

  // Probe B: same files. One query asks, for the PR's three heaviest paths at
  // once, which PRs the recent commits touching them arrived in — asking the
  // commit which PR it came from is repo-convention independent, so it works
  // whether the repo squashes, merges, or rebases.
  const paths = sortBy(
    (meta.files ?? []).map((f) => ({ path: f.path, weight: (f.additions ?? 0) + (f.deletions ?? 0) })),
    (f) => -f.weight,
  )
    .slice(0, 3)
    .map((f) => f.path);
  cands = [];
  err = "";
  let emptyWhy = "";
  if (!paths.length) {
    emptyWhy = "PR touches no files";
  } else {
    // The query declares three path slots; with fewer paths the spares repeat
    // the first, and their duplicate candidates collapse below.
    const r = gql(ctx, FILE_Q, { p0: paths[0], p1: paths[1] ?? paths[0], p2: paths[2] ?? paths[0] });
    if (!r.ok) {
      err = `commit-history query failed: ${brief(r.why)}`;
    } else {
      const target = r.value?.data?.repository?.defaultBranchRef?.target ?? {};
      const seen = new Map();
      for (const [k, v] of Object.entries(target)) {
        if (!k.startsWith("f")) continue;
        const p = paths[Number(k.slice(1))] ?? paths[0];
        for (const n of v?.nodes ?? []) {
          for (const pr of n?.associatedPullRequests?.nodes ?? []) {
            const c = candidate(pr, "same_files", `touches ${p}`);
            seen.set(JSON.stringify([c.number, c.detail]), c);
          }
        }
      }
      cands = sortBy([...seen.values()], (c) => [c.number, c.detail]);
    }
  }
  probes.same_files = probeResult(cands, err, { paths }, emptyWhy);
  pool.push(...cands);

  // Probe C: title keywords. One query per keyword — GitHub search ANDs terms
  // hard enough that a three-word query usually returns nothing, and querying
  // separately doubles as the relevance score.
  const kws = titleKeywords(meta.title ?? "");
  cands = [];
  err = "";
  for (const kw of kws) {
    const r = ghJson(["search", "prs", "--repo", ctx.repo, "--match", "title", kw, "--limit", String(limit * 2), "--json", "number,title,url,state"]);
    if (!r.ok) {
      err = `gh search prs failed: ${brief(r.why)}`;
      continue;
    }
    cands.push(...(Array.isArray(r.value) ? r.value : []).map((p) => candidate(p, "title_keywords", `title keyword "${kw}"`)));
  }
  probes.title_keywords = probeResult(cands, err, { keywords: kws }, kws.length ? "" : "title yielded no distinctive keywords");
  pool.push(...cands);

  const groups = new Map();
  for (const c of pool) {
    if (c.number === ctx.number) continue;
    if (!groups.has(c.number)) groups.set(c.number, []);
    groups.get(c.number).push(c);
  }
  const merged = [...groups.values()].map((g) => ({
    number: g[0].number, title: g[0].title, url: g[0].url, state: g[0].state,
    probes: uniqueSorted(g.map((c) => c.probe)),
    relevance: uniqueSorted(g.map((c) => c.detail)).join("; "),
  }));
  const items = sortBy(merged, (x) => [-x.probes.length, -x.number]).slice(0, limit);

  let status = "ok";
  let reason = "";
  if (!items.length) {
    status = "empty";
    reason = "no similar PRs found by any probe";
    if (Object.values(probes).some((p) => p.status === "unavailable")) {
      status = "unavailable";
      reason = "no similar PRs found, and at least one probe could not run — see .probes for which";
    }
  }
  return { status, reason: reason || null, count: items.length, probes, items };
}

// ---------------------------------------------------------------------------
// GraphQL reads.
// ---------------------------------------------------------------------------

/**
 * Send a GraphQL READ; $owner, $name and $number are always bound. The endpoint
 * is POST-only even for queries, so this guard is what keeps the POST honest: a
 * document mentioning `mutation` is a bug here and is refused rather than sent.
 */
function gql(ctx, doc, extra = {}) {
  if (doc.includes("mutation")) die("internal: refusing to send a GraphQL mutation — this tool is read-only");
  const body = JSON.stringify({ query: doc, variables: { owner: ctx.owner, name: ctx.name, number: ctx.number, ...extra } });
  return ghJson(["api", "graphql", "--input", "-"], body);
}

const THREAD_Q =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated path line originalLine comments(first:50){nodes{author{login __typename} body createdAt url}}}}}}}";

// ---------------------------------------------------------------------------
// The document.
// ---------------------------------------------------------------------------

const PR_FIELDS =
  "number,title,author,state,isDraft,baseRefName,headRefName,createdAt,updatedAt,url,additions,deletions,changedFiles,files,labels,body,closingIssuesReferences,reviews,comments";

export function prContext({ repo, number, similar }) {
  const [owner, name] = repo.split("/");
  const ctx = { repo, owner, name, number };

  // 1. PR metadata. Fatal if unreadable: every other section hangs off it, so
  //    there is no partial context worth emitting.
  note(`reading ${repo}#${number}`);
  const m = ghJson(["pr", "view", String(number), "--repo", repo, "--json", PR_FIELDS]);
  if (!m.ok) die(`cannot read ${repo}#${number}: ${brief(m.why)}`);
  const meta = m.value;
  const body = meta.body ?? "";

  const pr = {
    repo,
    number: meta.number,
    title: meta.title,
    url: meta.url,
    state: meta.state,
    draft: meta.isDraft,
    author: meta.author?.login ?? "unknown",
    base: meta.baseRefName,
    head: meta.headRefName,
    created_at: meta.createdAt,
    updated_at: meta.updatedAt,
    additions: meta.additions,
    deletions: meta.deletions,
    changed_files: meta.changedFiles,
    labels: (meta.labels ?? []).map((l) => l?.name ?? null),
    files: (meta.files ?? []).map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions, change: f.changeType })),
    // the body as written, so a reader can settle release-note and
    // design-intent questions from this file; `claims` is mined from it
    body,
  };

  // 2. Claims.
  const clean = cleanBody(`${body}\n`);
  const claims = /\S/.test(body)
    ? found(claimLines(clean), "description has no claim-shaped lines (only headings, code, or boilerplate)")
    : section("empty", "PR description is empty", []);

  // 3. Reviews — submitted reviews AND PR-level comments, in one stream. Both
  //    are "what has already been said", and dropping the comments would hide
  //    the summary posts most review bots make. `kind` tells them apart;
  //    `is_bot` flags authorship without removing anything from the stream.
  const reviewItems = sortBy(
    [
      ...(meta.reviews ?? []).map((r) => ({
        kind: "review", author: login(r), is_bot: BOT_RE.test(login(r)),
        state: r.state ?? "COMMENTED", at: r.submittedAt ?? null,
        url: r.url ?? null, body: r.body ?? "",
      })),
      ...(meta.comments ?? []).map((c) => ({
        kind: "comment", author: login(c), is_bot: BOT_RE.test(login(c)),
        state: null, at: c.createdAt ?? null,
        url: c.url ?? null, body: c.body ?? "",
      })),
    ],
    (x) => x.at ?? "",
  );
  const reviews = found(reviewItems, "no reviews or comments have been posted on this PR");

  // 4. Inline review threads, with resolved/unresolved state. GraphQL is the
  //    only place that state exists — REST review comments do not carry it.
  let threadItems = [];
  let threads;
  const t = gql(ctx, THREAD_Q);
  if (!t.ok) {
    threads = section("unavailable", `review-thread query failed: ${brief(t.why)}`, []);
    note(`review threads unavailable: ${brief(t.why)}`);
  } else {
    const isBot = (c) => c?.author?.__typename === "Bot" || BOT_RE.test(login(c));
    threadItems = (t.value?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []).map((n) => {
      const cs = n.comments?.nodes ?? [];
      return {
        id: n.id,
        path: n.path ?? null,
        line: n.line ?? n.originalLine ?? null,
        state: n.isResolved ? "resolved" : "unresolved",
        resolved: n.isResolved,
        outdated: n.isOutdated,
        participants: uniqueSorted(cs.map(login)),
        is_bot: cs.some(isBot),
        comments: cs.map((c) => ({ author: login(c), is_bot: isBot(c), at: c.createdAt ?? null, url: c.url ?? null, body: c.body ?? "" })),
      };
    });
    threads = found(threadItems, "no inline review threads on this PR");
  }

  // 5. Bot findings — a derived projection over sections 3 and 4, not a
  //    separate fetch. A bot-authored item appears in both, flagged, so neither
  //    view is lossy.
  const botItems = sortBy(
    [
      ...reviewItems.filter((r) => r.is_bot).map((r) => ({ source: "review", author: r.author, kind: r.kind, at: r.at, url: r.url, state: r.state, body: r.body })),
      ...threadItems.filter((x) => x.is_bot).map((x) => ({
        source: "thread", author: x.participants.join(","), kind: "inline",
        at: x.comments[0]?.at ?? null, url: x.comments[0]?.url ?? null, state: x.state,
        path: x.path, line: x.line, body: x.comments.map((c) => c.body).join("\n---\n"),
      })),
    ],
    (x) => x.at ?? "",
  );
  const botFindings = found(botItems, "no bot-authored reviews, comments, or threads found");

  // 6. Linked tickets.
  const tickets = sortBy(
    [...issueRefs(meta, clean, repo).map(githubTicket), ...linearTickets(clean, meta.title ?? "", meta.headRefName ?? "")],
    (x) => [x.kind, x.key ?? ""],
  );
  const linkedTickets = found(tickets, "no closing references, GitHub issue mentions, or Linear-style KEY-N refs in the title, description, or branch name");

  // 7. Similar PRs.
  const similarPrsSection = similarPrs(ctx, meta, similar);

  return {
    schema: "pr-context/v1",
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    pr,
    claims,
    reviews,
    threads,
    bot_findings: botFindings,
    linked_tickets: linkedTickets,
    similar_prs: similarPrsSection,
  };
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

/** The header comment above, as --help text. */
function usage() {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
  const out = [];
  for (const l of src) {
    if (!l.startsWith("//")) break;
    out.push(l.replace(/^\/\/ ?/, ""));
  }
  return `${out.join("\n")}\n`;
}

function parseArgs(argv) {
  const o = { pr: "", repo: "", similar: "5" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { help: true };
    if (a === "--pr" || a === "--repo" || a === "--similar") {
      o[a.slice(2)] = argv[++i] ?? "";
      continue;
    }
    process.stderr.write(`unknown arg: ${a}\n${usage()}`);
    process.exit(1);
  }
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  if (o.help) {
    process.stdout.write(usage());
    return;
  }
  if (!o.pr) die("--pr is required");
  if (!/^\d+$/.test(o.similar)) die(`--similar must be a number, got '${o.similar}'`);
  let repo = o.repo;
  let n = o.pr;
  if (o.pr.includes("#")) [repo, n] = [o.pr.slice(0, o.pr.indexOf("#")), o.pr.slice(o.pr.lastIndexOf("#") + 1)];
  if (!/^\d+$/.test(n)) die(`could not parse PR number from --pr '${o.pr}'`);
  if (!repo) {
    const r = gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
    if (!r.ok) die("cannot resolve repo; pass --repo or owner/repo#N");
    repo = r.stdout.trim();
  }
  if (!/^[^/]+\/[^/]+$/.test(repo)) die(`--repo must be owner/repo, got '${repo}'`);
  const doc = prContext({ repo, number: Number(n), similar: Number(o.similar) });
  // jq writes null for a field gh left out; JSON.stringify would drop the key.
  process.stdout.write(`${JSON.stringify(doc, (_, v) => (v === undefined ? null : v), 2)}\n`);
  note(`done: ${repo}#${n}`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof Fatal)) throw e;
    process.stderr.write(`pr-context: ${e.message}\n`);
    process.exitCode = 1;
  }
}
