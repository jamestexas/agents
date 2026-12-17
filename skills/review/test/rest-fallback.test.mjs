// scripts/rest-fallback.mjs: the recheck's reads over REST when GraphQL is
// spent. One PR state is served both ways, GraphQL through pr-context.mjs and
// a fake api.github.com (fixtures/context/fake-github.mjs), REST through a
// fake `gh api`, and whatever reads the result (freshness.assess, the
// objection rule, rollupChecks) must decide the same. No test touches GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { prContext } from '../../../scripts/pr-context.mjs';
import { fakeGithub } from './fixtures/context/fake-github.mjs';
import { assess, classifyChecks } from '../scripts/freshness.mjs';
import { fromContext, refusals, settledIn, standingObjections } from '../scripts/objections.mjs';
import { rollupChecks } from '../scripts/post.mjs';
import { checks, context, liveThreads, livePr, rollup, RestError, shas } from '../scripts/rest-fallback.mjs';

const HEAD = 'c0ffee'.padEnd(40, '0');
const BASE = 'ba5e'.padEnd(40, '0');
const SNAP = '2026-12-01T10:00:00Z';
const VIEWER = 'octo-viewer';

// ---- one PR state, as GraphQL serves it ------------------------------------
const gqlUser = (login, type = 'User') => ({ login, __typename: type });
const gqlComment = (login, body, at, type = 'User') => ({ author: gqlUser(login, type), body, createdAt: at, url: `https://github.test/c/${at}` });
function graphqlState({ catThread = null } = {}) {
  const threads = [
    { id: 'T1', isResolved: false, isOutdated: false, path: 'a.go', line: 3, originalLine: 3, comments: { nodes: [gqlComment('octo-author', 'note to self', '2026-12-01T11:10:00Z'), gqlComment('octo-cat', 'agreed', '2026-12-01T11:20:00Z')] } },
    { id: 'T2', isResolved: true, isOutdated: false, path: 'b.go', line: 9, originalLine: 9, comments: { nodes: [gqlComment('review-bot', 'typo', '2026-12-01T11:31:00Z', 'Bot')] } },
  ];
  if (catThread) threads.push({ id: 'T3', isResolved: catThread.resolved, isOutdated: false, path: 'c.go', line: 5, originalLine: 5, comments: { nodes: [gqlComment('octo-cat', 'why not a map?', '2026-12-01T11:40:00Z')] } });
  return {
    repo: 'o/r',
    meta: {
      number: 123, title: 't', author: { login: 'octo-author' }, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'feat',
      createdAt: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T12:00:00Z', url: 'https://github.test/o/r/pull/123',
      additions: 1, deletions: 0, changedFiles: 1, body: '', files: [], labels: [], closingIssuesReferences: [],
      reviews: [
        { author: gqlUser('octo-cat'), state: 'CHANGES_REQUESTED', submittedAt: '2026-12-01T11:00:00Z', url: 'https://github.test/r/1', body: 'please fix', commit: { oid: HEAD } },
        { author: gqlUser('review-bot', 'Bot'), state: 'COMMENTED', submittedAt: '2026-12-01T11:30:00Z', url: 'https://github.test/r/2', body: '**low** nit', commit: { oid: HEAD } },
      ],
      comments: [{ author: gqlUser('octo-dog'), createdAt: '2026-12-01T12:00:00Z', url: 'https://github.test/ic/1', body: 'when does this ship?' }],
    },
    threads: { data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } },
  };
}
// statusCheckRollup, as `gh pr view` gives it: every run, re-runs included
const GQL_ROLLUP = [
  { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-01T10:00:00Z', completedAt: '2026-12-01T10:05:00Z', workflowName: 'ci' },
  { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-01T10:00:00Z', completedAt: '2026-12-01T10:06:00Z', workflowName: 'ci' },
  { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-01T10:30:00Z', completedAt: '2026-12-01T10:36:00Z', workflowName: 'ci' },
  { __typename: 'CheckRun', name: 'unit', status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-12-01T10:40:00Z', completedAt: null, workflowName: 'release' },
  { __typename: 'StatusContext', context: 'deploy/preview', state: 'PENDING' },
];

// ---- the same state, as REST serves it -------------------------------------
const restUser = (login, type = 'User') => ({ login: type === 'Bot' ? `${login}[bot]` : login, type });
function restRoutes({ catThread = null, merged = false } = {}) {
  const reviewComments = [
    { id: 11, user: restUser('octo-author'), path: 'a.go', line: 3, original_line: 3, created_at: '2026-12-01T11:10:00Z', html_url: 'https://github.test/c/2026-12-01T11:10:00Z', body: 'note to self' },
    { id: 12, in_reply_to_id: 11, user: restUser('octo-cat'), path: 'a.go', line: 3, original_line: 3, created_at: '2026-12-01T11:20:00Z', html_url: 'https://github.test/c/2026-12-01T11:20:00Z', body: 'agreed' },
    { id: 21, user: restUser('review-bot', 'Bot'), path: 'b.go', line: 9, original_line: 9, created_at: '2026-12-01T11:31:00Z', html_url: 'https://github.test/c/2026-12-01T11:31:00Z', body: 'typo' },
  ];
  if (catThread) reviewComments.push({ id: 31, user: restUser('octo-cat'), path: 'c.go', line: 5, original_line: 5, created_at: '2026-12-01T11:40:00Z', html_url: 'https://github.test/c/2026-12-01T11:40:00Z', body: 'why not a map?' });
  const run = (id, name, suite, status, conclusion, started, completed) => ({ id, name, status, conclusion, started_at: started, completed_at: completed, details_url: `https://ci.test/${id}`, html_url: `https://github.test/runs/${id}`, check_suite: { id: suite } });
  return {
    'repos/o/r/pulls/123': {
      number: 123, title: 't', state: merged ? 'closed' : 'open', draft: false, merged_at: merged ? '2026-12-01T13:00:00Z' : null, merge_commit_sha: merged ? 'm'.repeat(40) : null,
      user: restUser('octo-author'), head: { sha: HEAD, ref: 'feat' }, base: { sha: BASE, ref: 'main', repo: { default_branch: 'main' } },
      changed_files: 1, auto_merge: null, html_url: 'https://github.test/o/r/pull/123', body: '', created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T12:00:00Z',
    },
    'repos/o/r/pulls/123/reviews': [[
      { id: 1, user: restUser('octo-cat'), state: 'CHANGES_REQUESTED', submitted_at: '2026-12-01T11:00:00Z', html_url: 'https://github.test/r/1', body: 'please fix', commit_id: HEAD },
      { id: 2, user: restUser('review-bot', 'Bot'), state: 'COMMENTED', submitted_at: '2026-12-01T11:30:00Z', html_url: 'https://github.test/r/2', body: '**low** nit', commit_id: HEAD },
    ]],
    'repos/o/r/issues/123/comments': [[{ id: 5, user: restUser('octo-dog'), created_at: '2026-12-01T12:00:00Z', html_url: 'https://github.test/ic/1', body: 'when does this ship?' }]],
    'repos/o/r/pulls/123/comments': [reviewComments],
    // two pages of check runs, as --paginate --slurp gives them
    [`repos/o/r/commits/${HEAD}/check-runs`]: [
      { total_count: 4, check_runs: [run(1, 'lint', 7, 'completed', 'failure', '2026-12-01T10:00:00Z', '2026-12-01T10:05:00Z'), run(2, 'unit', 7, 'completed', 'failure', '2026-12-01T10:00:00Z', '2026-12-01T10:06:00Z')] },
      { total_count: 4, check_runs: [run(3, 'unit', 7, 'completed', 'success', '2026-12-01T10:30:00Z', '2026-12-01T10:36:00Z'), run(4, 'unit', 8, 'in_progress', null, '2026-12-01T10:40:00Z', null)] },
    ],
    'repos/o/r/actions/runs': [{ total_count: 2, workflow_runs: [{ id: 70, name: 'ci', check_suite_id: 7 }, { id: 80, name: 'release', check_suite_id: 8 }] }],
    [`repos/o/r/commits/${HEAD}/status`]: [{ state: 'pending', statuses: [{ context: 'deploy/preview', state: 'pending', target_url: 'https://ci.test/preview' }] }],
  };
}

/** A fake `gh`: `api [--paginate --slurp] <path>` from routes; anything else refused. */
function restGh(routes, { fail = new Set() } = {}) {
  const calls = [];
  const fn = (args) => {
    calls.push(args);
    if (args[0] !== 'api') return { status: 1, stdout: '', stderr: `fake gh: ${args.join(' ')}` };
    const p = args.find((a) => a.startsWith('repos/'))?.split('?')[0];
    if (fail.has(p) || fail.has('*')) return { status: 1, stdout: '', stderr: 'gh: HTTP 503: Service Unavailable' };
    if (!(p in routes)) return { status: 1, stdout: '', stderr: `gh: HTTP 404: Not Found (${p})` };
    return { status: 0, stdout: JSON.stringify(routes[p]), stderr: '' };
  };
  fn.calls = calls;
  return fn;
}

const graphqlContext = (o) => prContext({ repo: 'o/r', number: 123, similar: 0 }, { fetch: fakeGithub(graphqlState(o)), token: 'x' });
const origContext = { generated_at: SNAP, reviews: { status: 'empty', items: [] }, threads: { status: 'empty', items: [] } };
// Under a policy that lets a Settles line go over a changes-requested
// (settles_overrides_changes_requested: true), so these isolate the
// REST/GraphQL parity and the thread_unknown rule from that opt-in.
const decide = (ctx, body, head = HEAD) => {
  const c = fromContext(ctx);
  const objections = standingObjections({ reviews: c.reviews, threads: c.threads, viewer: VIEWER, author: c.author, head });
  return { threadsKnown: c.threadsKnown, refusals: refusals(settledIn(body, objections, { settlesChangesRequested: true }).unsettled) };
};

// ---- parity -----------------------------------------------------------------

test('shas: the GraphQL pr-shas document from pulls/{n}', () => {
  const doc = shas(restGh(restRoutes()), 'o/r', 123);
  assert.deepEqual(doc.data.repository.defaultBranchRef, { name: 'main' });
  const pr = doc.data.repository.pullRequest;
  assert.deepEqual(
    { head: pr.headRefOid, base: pr.baseRefOid, baseRef: pr.baseRefName, headRef: pr.headRefName, state: pr.state, draft: pr.isDraft, author: pr.author.login, decision: pr.reviewDecision },
    { head: HEAD, base: BASE, baseRef: 'main', headRef: 'feat', state: 'OPEN', draft: false, author: 'octo-author', decision: null },
  );
  const merged = shas(restGh(restRoutes({ merged: true })), 'o/r', 123).data.repository.pullRequest;
  assert.equal(merged.state, 'MERGED', 'closed with merged_at is MERGED, as GraphQL says');
  assert.deepEqual(merged.mergeCommit, { oid: 'm'.repeat(40) });
});

test('checks: the same checks fail, pass and wait as the GraphQL rollup, re-runs and same-named jobs in two workflows included', () => {
  const gh = restGh(restRoutes());
  const viaRest = checks(gh, 'o/r', HEAD);
  const viaGraphql = rollupChecks(GQL_ROLLUP);
  assert.deepEqual(classifyChecks(viaRest), classifyChecks(viaGraphql));
  assert.deepEqual(classifyChecks(viaRest), { failing: ['lint'], pending: ['unit', 'deploy/preview'], awaitingReview: [] });
  assert.deepEqual(viaRest.find((c) => c.state === 'SUCCESS'), { name: 'unit', state: 'SUCCESS', link: 'https://ci.test/3', workflow: 'ci' });
  // send reads the rollup itself; REST's dedups to the same checks
  const sort = (xs) => [...xs].sort((a, b) => `${a.name}${a.state}`.localeCompare(`${b.name}${b.state}`));
  assert.deepEqual(sort(rollupChecks(rollup(gh, 'o/r', HEAD))), sort(viaGraphql));
  assert.ok(gh.calls.some((a) => a.includes(`repos/o/r/commits/${HEAD}/check-runs?per_page=100&filter=all`)), 'every run, not only the latest per name');
});

test('checks: with the workflow names unreadable, a suite stands for its workflow and nothing is merged', () => {
  const routes = restRoutes();
  const gh = restGh(routes, { fail: new Set(['repos/o/r/actions/runs']) });
  assert.deepEqual(classifyChecks(checks(gh, 'o/r', HEAD)), classifyChecks(rollupChecks(GQL_ROLLUP)));
});

test('context: freshness decides the same from the REST context as from the GraphQL one', async () => {
  const viaGraphql = await graphqlContext();
  const viaRest = context(restGh(restRoutes()), 'o/r', 123);
  assert.equal(viaRest.source, 'rest');
  const base = { origTarget: { head: HEAD }, recheckTarget: { head: HEAD }, origContext, viewer: VIEWER, prState: 'OPEN', checksStatus: 'RAN', checks: rollupChecks(GQL_ROLLUP) };
  const a = assess({ ...base, recheckContext: viaGraphql });
  const b = assess({ ...base, recheckContext: viaRest });
  assert.deepEqual(b, a);
  assert.deepEqual(a.activity.map((x) => `${x.kind} ${x.author} ${x.bot}`), [
    'review octo-cat false', 'thread octo-author false', 'thread octo-cat false', 'review review-bot true', 'thread review-bot true', 'comment octo-dog false',
  ]);
});

test('context: the objection rule decides the same when no other person started a thread', async () => {
  const viaGraphql = await graphqlContext();
  const viaRest = context(restGh(restRoutes()), 'o/r', 123);
  for (const body of ['TL;DR: fine.', 'TL;DR: fine.\n\nSettles @octo-cat: the fix is in this head']) {
    assert.deepEqual(decide(viaRest, body), decide(viaGraphql, body));
  }
  assert.match(decide(viaRest, 'x').refusals.join('\n'), /octo-cat's changes-requested stands/);
  assert.deepEqual(decide(viaRest, 'Settles @octo-cat: fixed').refusals, []);
});

test('context: a thread another person started fails closed over REST, whatever GraphQL would have said', async () => {
  const body = 'TL;DR: fine.\n\nSettles @octo-cat: fixed in this head';
  // GraphQL: resolved, nothing stands; unresolved, the Settles line settles it
  assert.deepEqual(decide(await graphqlContext({ catThread: { resolved: true } }), body).refusals, []);
  assert.deepEqual(decide(await graphqlContext({ catThread: { resolved: false } }), body).refusals, []);
  // REST cannot tell which, so the approval waits, and the Settles line does not count
  const viaRest = context(restGh(restRoutes({ catThread: true })), 'o/r', 123);
  const t = viaRest.threads.items.find((x) => x.path === 'c.go');
  assert.deepEqual({ state: t.state, resolved: t.resolved, outdated: t.outdated }, { state: 'unknown', resolved: null, outdated: null });
  const r = decide(viaRest, body).refusals;
  assert.equal(r.length, 1);
  assert.match(r[0], /octo-cat started 1 review thread\(s\) whose resolved state could not be read/);
  assert.match(r[0], /no Settles line can settle them/);
});

test('live reads for send: the gh pr view fields and threads from REST', () => {
  const gh = restGh(restRoutes({ catThread: true }));
  const now = livePr(gh, 'o/r', 123);
  assert.deepEqual({ state: now.state, draft: now.isDraft, head: now.headRefOid, auto: now.autoMergeRequest }, { state: 'OPEN', draft: false, head: HEAD, auto: null });
  assert.deepEqual(now.reviews.map((r) => [r.author.login, r.author.__typename, r.state, r.commit.oid]), [['octo-cat', 'User', 'CHANGES_REQUESTED', HEAD], ['review-bot', 'Bot', 'COMMENTED', HEAD]]);
  const threads = liveThreads(gh, 'o/r', 123);
  assert.deepEqual(threads.map((x) => [x.login, x.resolved, x.bot]), [['octo-author', null, false], ['review-bot', null, true], ['octo-cat', null, false]]);
});

test('a REST read that fails throws RestError naming the call and GitHub\'s reason', () => {
  assert.throws(() => context(restGh(restRoutes(), { fail: new Set(['repos/o/r/pulls/123/comments']) }), 'o/r', 123),
    (e) => e instanceof RestError && /repos\/o\/r\/pulls\/123\/comments\?per_page=100: gh: HTTP 503/.test(e.message));
  assert.throws(() => shas(restGh(restRoutes(), { fail: new Set(['*']) }), 'o/r', 123), RestError);
  // a list endpoint answering something other than pages of arrays is a failure, not an empty list
  assert.throws(() => context(restGh({ ...restRoutes(), 'repos/o/r/pulls/123/reviews': { message: 'odd' } }), 'o/r', 123), RestError);
  assert.throws(() => checks(restGh({ ...restRoutes(), [`repos/o/r/commits/${HEAD}/status`]: [{}] }), 'o/r', HEAD), RestError);
});
