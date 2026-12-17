#!/usr/bin/env node
// rest-fallback.mjs — the phase-7 recheck's reads over REST, for when GraphQL
// refuses them. GitHub budgets the two APIs apart: GraphQL can answer every
// query with "API rate limit already exceeded" while REST still has thousands
// of calls left, and until the GraphQL reset (up to an hour) a rendered review
// could be neither previewed nor posted. Each read here produces the shape its
// GraphQL counterpart produced, so whatever reads it (freshness.mjs, post.mjs,
// objections.mjs) decides the same for the same PR state.
//
//   rest-fallback.mjs shas    <owner/repo> <n>    the core/pr-shas document
//   rest-fallback.mjs checks  <owner/repo> <sha>  the `gh pr checks --json
//                                                  name,state,link,workflow` list
//   rest-fallback.mjs context <owner/repo> <n>    a pr-context/v1 document with
//                                                  the PR, its reviews and its
//                                                  review threads
//
// The REST map, field by field:
//   head, base, refs, title, draft, author, auto-merge  GET pulls/{n}
//   state           pulls/{n} `state` + `merged_at` (MERGED when merged_at is set)
//   default branch  pulls/{n} `base.repo.default_branch`
//   reviews         GET pulls/{n}/reviews, every page
//   PR comments     GET issues/{n}/comments, every page
//   threads         GET pulls/{n}/comments, every page, grouped by the comment
//                   each reply answers (`in_reply_to_id`)
//   checks          GET commits/{sha}/check-runs?filter=all, every page, with
//                   each run's workflow name from GET actions/runs?head_sha=
//                   (keyed by check suite), then the latest run per workflow
//                   and name, the rule post.mjs's rollupChecks and gh apply
//   statuses        GET commits/{sha}/status (latest per context already)
//   gate runs       GET commits/{sha}/check-runs?filter=latest, every page
//                   (checkRuns: post.mjs send's approval gate, REST only)
//
// What REST does not have:
//   reviewDecision  no REST field. Written null; nothing in the recheck reads it.
//   a thread's resolved and outdated state
//                   no REST field: REST review comments carry neither. A
//                   thread read here says `state: "unknown"`, `resolved: null`,
//                   `outdated: null`, and objections.mjs refuses an APPROVE
//                   over any such thread another person started (it may be an
//                   open objection, and no Settles line can settle a thread
//                   nobody could read). Threads started by the author, the
//                   operator or a bot, and a PR with no threads at all, decide
//                   exactly as the GraphQL read would: their resolution cannot
//                   change the answer.
//   the claims, files, tickets, bot findings and similar PRs pr-context
//                   gathers for a full review: not fetched (`skipped`), since
//                   the recheck reads none of them.
//
// Every read is a GET through `gh api`; a failed one throws, and the CLI exits
// 1 naming the call and GitHub's reason. Nothing here writes to GitHub.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isBotLogin } from './bots.mjs';

export class RestError extends Error {}

function gh(args) {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 60000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error.message) : '') };
}

const lastLine = (s) => String(s ?? '').trim().split('\n').pop() || '';
const parse = (t) => { try { return JSON.parse(t); } catch { return undefined; } };

/** One object. */
function getOne(runGh, p) {
  const r = runGh(['api', p]);
  const v = r.status === 0 ? parse(r.stdout) : undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RestError(`gh api ${p}: ${r.status === 0 ? 'not a JSON object' : lastLine(r.stderr) || `exit ${r.status}`}`);
  return v;
}

/** Every page of a list, as an array of pages (`--paginate --slurp`). */
function pages(runGh, p) {
  const r = runGh(['api', '--paginate', '--slurp', p]);
  const v = r.status === 0 ? parse(r.stdout) : undefined;
  if (!Array.isArray(v)) throw new RestError(`gh api ${p}: ${r.status === 0 ? 'not a JSON array of pages' : lastLine(r.stderr) || `exit ${r.status}`}`);
  return v;
}

/** Every item of a list endpoint that returns a bare array per page. */
function list(runGh, p) {
  const v = pages(runGh, p);
  if (!v.every(Array.isArray)) throw new RestError(`gh api ${p}: a page is not a JSON array`);
  return v.flat();
}

// GraphQL gives an app's login without REST's `[bot]` suffix; the GraphQL
// path's consumers compare and print that form, so REST's is cut to match.
const loginOf = (u) => {
  if (!u?.login) return null;
  return u.type === 'Bot' ? String(u.login).replace(/\[bot\]$/, '') : u.login;
};
const isBotUser = (u) => u?.type === 'Bot' || isBotLogin(u?.login);
const prState = (pull) => (pull.merged_at ? 'MERGED' : String(pull.state ?? '').toUpperCase());

/** pulls/{n}. */
export const readPull = (runGh, repo, n) => getOne(runGh, `repos/${repo}/pulls/${n}`);

/** The core/pr-shas document (the GraphQL query's response shape) from pulls/{n}. */
export function shasFrom(pull) {
  return {
    data: {
      repository: {
        defaultBranchRef: pull.base?.repo?.default_branch ? { name: pull.base.repo.default_branch } : null,
        pullRequest: {
          number: pull.number,
          title: pull.title ?? null,
          state: prState(pull),
          isDraft: Boolean(pull.draft),
          author: { login: loginOf(pull.user) },
          headRefOid: pull.head?.sha ?? null,
          baseRefOid: pull.base?.sha ?? null,
          baseRefName: pull.base?.ref ?? null,
          headRefName: pull.head?.ref ?? null,
          mergedAt: pull.merged_at ?? null,
          mergeCommit: pull.merged_at && pull.merge_commit_sha ? { oid: pull.merge_commit_sha } : null,
          reviewDecision: null,
          changedFiles: pull.changed_files ?? null,
        },
      },
    },
    source: 'rest',
  };
}

export const shas = (runGh, repo, n) => shasFrom(readPull(runGh, repo, n));

/**
 * Every check run and commit status at sha, as statusCheckRollup entries
 * (`gh pr view --json statusCheckRollup`): every run, not only the latest, so
 * the reader dedups them by its own rule exactly as it does the GraphQL list.
 */
export function rollup(runGh, repo, sha) {
  const runs = pages(runGh, `repos/${repo}/commits/${sha}/check-runs?per_page=100&filter=all`).flatMap((pg) => {
    if (!Array.isArray(pg?.check_runs)) throw new RestError(`gh api repos/${repo}/commits/${sha}/check-runs: a page has no check_runs`);
    return pg.check_runs;
  });
  // The workflow each run belongs to, by its check suite. Unreadable (Actions
  // off for the token), each suite stands for its own workflow: finer than
  // the workflow name, so no two different checks are ever merged into one.
  const workflow = new Map();
  let named = true;
  try {
    for (const pg of pages(runGh, `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`)) {
      for (const w of pg?.workflow_runs ?? []) if (w?.check_suite_id != null) workflow.set(w.check_suite_id, w.name ?? '');
    }
  } catch { named = false; }
  const out = runs.map((c) => {
    const suite = c?.check_suite?.id;
    const wf = workflow.has(suite) ? workflow.get(suite) : (named ? '' : `check-suite ${suite ?? '?'}`);
    return {
      __typename: 'CheckRun',
      name: c?.name ?? '?',
      status: String(c?.status ?? '').toUpperCase(),
      conclusion: c?.conclusion ? String(c.conclusion).toUpperCase() : '',
      startedAt: c?.started_at ?? null,
      completedAt: c?.completed_at ?? null,
      detailsUrl: c?.details_url ?? c?.html_url ?? '',
      workflowName: wf,
    };
  });
  for (const pg of pages(runGh, `repos/${repo}/commits/${sha}/status?per_page=100`)) {
    if (!pg || !Array.isArray(pg.statuses)) throw new RestError(`gh api repos/${repo}/commits/${sha}/status: a page has no statuses`);
    for (const s of pg.statuses) out.push({ __typename: 'StatusContext', context: s?.context ?? '?', state: String(s?.state ?? '').toUpperCase(), targetUrl: s?.target_url ?? '' });
  }
  return out;
}

/**
 * The rollup as `gh pr checks --json name,state,link,workflow` prints it: the
 * latest run of each check (by workflow and name; completed, else started; a
 * later entry wins a tie), its conclusion once complete and its status
 * before, and each commit status by its context.
 */
export function checksFrom(entries) {
  const latest = new Map();
  const when = (c) => Date.parse(c?.completedAt || c?.startedAt || '') || 0;
  for (const c of entries) {
    const name = c.name ?? c.context ?? '?';
    const key = `${c.workflowName ?? ''}\u0000${name}`;
    const prev = latest.get(key);
    if (!prev || when(c) >= when(prev)) latest.set(key, c);
  }
  return [...latest.values()].map((c) => (c.__typename === 'StatusContext'
    ? { name: c.context, state: c.state, link: c.targetUrl, workflow: '' }
    : { name: c.name, state: c.status === 'COMPLETED' ? c.conclusion : c.status, link: c.detailsUrl, workflow: c.workflowName.startsWith('check-suite ') ? '' : c.workflowName }));
}

export const checks = (runGh, repo, sha) => checksFrom(rollup(runGh, repo, sha));

/**
 * The latest run of each check at sha, as REST gives them ({name, status,
 * conclusion, output: {title}}, lower case), every page. For the approval
 * gate (approve-gate.mjs), which matches runs by name; GitHub's
 * `filter=latest` keeps one per name.
 */
export function checkRuns(runGh, repo, sha) {
  return pages(runGh, `repos/${repo}/commits/${sha}/check-runs?per_page=100&filter=latest`).flatMap((pg) => {
    if (!Array.isArray(pg?.check_runs)) throw new RestError(`gh api repos/${repo}/commits/${sha}/check-runs: a page has no check_runs`);
    return pg.check_runs.map((c) => ({ name: c?.name ?? '?', status: c?.status ?? '', conclusion: c?.conclusion ?? null, output: { title: c?.output?.title ?? null } }));
  });
}

const section = (status, reason, items) => ({ status, reason: reason || null, count: items.length, items });
const found = (items, emptyReason) => (items.length ? section('ok', '', items) : section('empty', emptyReason, items));
const skipped = () => ({ status: 'skipped', reason: 'not read: a REST recheck (GraphQL unavailable) reads only the PR, its reviews and its threads', count: 0, items: [] });
const byAt = (a, b) => String(a.at ?? '').localeCompare(String(b.at ?? ''));

/** Review threads from pulls/{n}/comments: one per top-level comment, its replies under it. */
export function threadsFrom(comments) {
  const roots = new Map();
  const replies = [];
  for (const c of comments) {
    if (c?.in_reply_to_id) replies.push(c);
    else roots.set(c.id, { root: c, all: [c] });
  }
  for (const r of replies) {
    const t = roots.get(r.in_reply_to_id);
    // A reply whose top comment is not in the list (deleted) starts its own thread.
    if (t) t.all.push(r); else roots.set(r.id, { root: r, all: [r] });
  }
  return [...roots.values()].map(({ root, all }) => {
    const cs = all.map((c) => ({ author: loginOf(c.user) ?? 'ghost', is_bot: isBotUser(c.user), at: c.created_at ?? null, url: c.html_url ?? null, body: c.body ?? '' })).sort(byAt);
    return {
      id: `rest:${root.id}`,
      path: root.path ?? null,
      line: root.line ?? root.original_line ?? null,
      state: 'unknown',
      resolved: null,
      outdated: null,
      participants: [...new Set(cs.map((c) => c.author))].sort(),
      is_bot: cs.some((c) => c.is_bot),
      comments: cs,
    };
  }).sort((a, b) => byAt(a.comments[0] ?? {}, b.comments[0] ?? {}));
}

/** A pr-context/v1 document from REST: the PR, its reviews and comments, its review threads. */
export function context(runGh, repo, n, { now = () => new Date() } = {}) {
  const pull = readPull(runGh, repo, n);
  const reviews = list(runGh, `repos/${repo}/pulls/${n}/reviews?per_page=100`);
  const comments = list(runGh, `repos/${repo}/issues/${n}/comments?per_page=100`);
  const review = list(runGh, `repos/${repo}/pulls/${n}/comments?per_page=100`);
  const reviewItems = [
    ...reviews.map((r) => ({ kind: 'review', author: loginOf(r.user) ?? 'ghost', is_bot: isBotUser(r.user), state: r.state ?? 'COMMENTED', at: r.submitted_at ?? null, url: r.html_url ?? null, body: r.body ?? '', commit: r.commit_id ?? null })),
    ...comments.map((c) => ({ kind: 'comment', author: loginOf(c.user) ?? 'ghost', is_bot: isBotUser(c.user), state: null, at: c.created_at ?? null, url: c.html_url ?? null, body: c.body ?? '' })),
  ].sort(byAt);
  const threadItems = threadsFrom(review);
  const threads = threadItems.length
    ? { ...section('ok', 'read over REST: REST has no resolved or outdated state, so each thread is `unknown`', threadItems), resolution: 'unknown' }
    : section('empty', 'no inline review threads on this PR', []);
  return {
    schema: 'pr-context/v1',
    source: 'rest',
    generated_at: now().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    pr: {
      repo, number: pull.number, title: pull.title ?? null, url: pull.html_url ?? null,
      state: prState(pull), draft: Boolean(pull.draft), author: loginOf(pull.user) ?? 'unknown',
      base: pull.base?.ref ?? null, head: pull.head?.ref ?? null,
      created_at: pull.created_at ?? null, updated_at: pull.updated_at ?? null,
      additions: pull.additions ?? null, deletions: pull.deletions ?? null, changed_files: pull.changed_files ?? null,
      labels: (pull.labels ?? []).map((l) => l?.name ?? null), files: [], body: pull.body ?? '',
    },
    claims: skipped(),
    reviews: found(reviewItems, 'no reviews or comments have been posted on this PR'),
    threads,
    bot_findings: skipped(),
    linked_tickets: skipped(),
    similar_prs: skipped(),
  };
}

/**
 * The live PR as `gh pr view --json state,isDraft,headRefOid,autoMergeRequest,
 * reviews,statusCheckRollup` gives it, for post.mjs send.
 */
export function livePr(runGh, repo, n) {
  const pull = readPull(runGh, repo, n);
  if (!pull.head?.sha) throw new RestError(`gh api repos/${repo}/pulls/${n}: no head sha`);
  const reviews = list(runGh, `repos/${repo}/pulls/${n}/reviews?per_page=100`);
  return {
    state: prState(pull),
    isDraft: Boolean(pull.draft),
    headRefOid: pull.head?.sha ?? null,
    autoMergeRequest: pull.auto_merge ?? null,
    reviews: reviews.map((r) => ({
      author: { login: loginOf(r.user), __typename: r.user?.type === 'Bot' ? 'Bot' : 'User' },
      state: r.state ?? null, submittedAt: r.submitted_at ?? null, commit: { oid: r.commit_id ?? null }, url: r.html_url ?? null,
    })),
    statusCheckRollup: rollup(runGh, repo, pull.head.sha),
    source: 'rest',
  };
}

/** The live PR's review threads in objections.fromLiveThreads' shape, resolution unknown. */
export function liveThreads(runGh, repo, n) {
  return threadsFrom(list(runGh, `repos/${repo}/pulls/${n}/comments?per_page=100`)).map((t) => {
    const c = t.comments[0] ?? {};
    return { login: c.author ?? null, resolved: null, outdated: null, path: t.path, line: t.line, url: c.url ?? null, at: c.at ?? null, bot: c.is_bot === true };
  });
}

function main(argv) {
  const [verb, repo, arg] = argv;
  const usage = 'usage: rest-fallback.mjs shas <owner/repo> <n> | checks <owner/repo> <sha> | context <owner/repo> <n>';
  if (!['shas', 'checks', 'context'].includes(verb) || !/^[^/\s]+\/[^/\s]+$/.test(repo ?? '') || !arg) { console.error(usage); return 2; }
  if (verb !== 'checks' && !/^\d+$/.test(arg)) { console.error(`not a PR number: ${arg}`); return 2; }
  if (verb === 'checks' && !/^[0-9a-f]{7,40}$/.test(arg)) { console.error(`not a commit sha: ${arg}`); return 2; }
  try {
    const out = verb === 'shas' ? shas(gh, repo, arg) : verb === 'checks' ? checks(gh, repo, arg) : context(gh, repo, arg);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof RestError)) throw e;
    console.error(`rest-fallback: ${e.message}`);
    return 1;
  }
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
