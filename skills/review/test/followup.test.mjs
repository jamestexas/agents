// followup.mjs: the follow-up pass's input and its gates, and what post.mjs
// does with a follow-up draft. Fixtures are synthetic; GitHub is a stub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build, check, finish, gather, lineDiff, pointRows, render, stillWaiting } from '../scripts/followup.mjs';
import { send, stage } from '../scripts/post.mjs';

const HEAD = 'abc123';
const SINCE = '2026-06-02T00:00:00Z';
const u = (login, bot = false) => ({ login, __typename: bot ? 'Bot' : 'User' });
const c = (login, at, body, url, bot = false) => ({ author: u(login, bot), createdAt: at, body, url });

/** One GraphQL response: the operator (me) reviewed HEAD; the author answered, resolved a thread, re-requested. */
function response(over = {}) {
  return {
    viewer: { login: 'me' },
    repository: {
      nameWithOwner: 'owner/repo',
      pullRequest: {
        number: 123, url: 'https://github.com/owner/repo/pull/123', state: 'OPEN', headRefOid: HEAD,
        body: 'Adds a retry.\nTested locally.', author: u('octo-author'),
        userContentEdits: { nodes: [
          { editedAt: '2026-06-01T00:00:00Z', editor: { login: 'octo-author' }, diff: 'Adds a retry.' },
          { editedAt: '2026-06-03T00:00:00Z', editor: { login: 'octo-author' }, diff: 'Adds a retry.\nTested locally.' },
        ] },
        reviews: { nodes: [
          { author: u('octo-peer'), state: 'CHANGES_REQUESTED', body: 'needs a test', submittedAt: '2026-06-01T12:00:00Z', url: 'https://github.com/owner/repo/pull/123#pullrequestreview-1', commit: { oid: HEAD }, comments: { nodes: [] } },
          { author: u('me'), state: 'COMMENTED', body: 'Is the retry bounded?', submittedAt: SINCE, url: 'https://github.com/owner/repo/pull/123#pullrequestreview-2', commit: { oid: HEAD },
            comments: { nodes: [
              { path: 'svc/a.go', line: 10, body: 'What caps this loop?', url: 'https://x/t1' },
              { path: 'svc/b.go', line: 4, body: 'Is this error swallowed?', url: 'https://x/t2' },
            ] } },
          { author: u('octo-author'), state: 'COMMENTED', body: 'answered inline', submittedAt: '2026-06-03T01:00:00Z', url: 'https://github.com/owner/repo/pull/123#pullrequestreview-3', commit: { oid: HEAD }, comments: { nodes: [] } },
        ] },
        comments: { nodes: [
          c('octo-author', '2026-06-03T02:00:00Z', 'PTAL', 'https://x/c1'),
          c('ci-helper[bot]', '2026-06-03T03:00:00Z', 'coverage 80%', 'https://x/c2', true),
          c('octo-author', '2026-06-01T00:00:00Z', 'opened', 'https://x/c0'),
        ] },
        reviewThreads: { nodes: [
          { isResolved: false, isOutdated: false, resolvedBy: null, path: 'svc/a.go', line: 10,
            comments: { nodes: [c('me', SINCE, 'What caps this loop?', 'https://x/t1'), c('octo-author', '2026-06-03T00:30:00Z', 'maxRetries = 5 at config.go:12', 'https://x/t1r')] } },
          { isResolved: true, isOutdated: false, resolvedBy: { login: 'octo-author' }, path: 'svc/b.go', line: 4,
            comments: { nodes: [c('me', SINCE, 'Is this error swallowed?', 'https://x/t2')] } },
          { isResolved: true, isOutdated: false, resolvedBy: { login: 'me' }, path: 'svc/old.go', line: 1,
            comments: { nodes: [c('me', '2026-05-01T00:00:00Z', 'old point', 'https://x/t3')] } },
        ] },
        timelineItems: { nodes: [{ createdAt: '2026-06-03T04:00:00Z', actor: { login: 'octo-author' }, requestedReviewer: { login: 'me' } }] },
        ...over,
      },
    },
  };
}

test('build: the points, the new items with their authors, re-requests, resolutions and the body diff', () => {
  const d = build(response(), { generation: 'g-from-loop' });
  assert.equal(d.since, SINCE);
  assert.equal(d.same_head, true);
  assert.equal(d.generation, 'g-from-loop');
  assert.deepEqual(d.points.map((p) => [p.id, p.kind, p.path ?? null]), [['p1', 'review', null], ['p2', 'thread', 'svc/a.go'], ['p3', 'thread', 'svc/b.go']], 'a thread you resolved yourself is not a point');
  assert.deepEqual(d.points[1].replies_since.map((r) => r.by), ['octo-author']);
  assert.equal(d.points[2].resolved_by_author, true);
  assert.deepEqual(d.items.map((i) => [i.kind, i.by]), [['thread', 'octo-author'], ['review', 'octo-author'], ['comment', 'octo-author']], 'bots, the operator and older items are left out');
  assert.deepEqual(d.logins, ['octo-author']);
  assert.deepEqual(d.rerequests, [{ at: '2026-06-03T04:00:00Z', by: 'octo-author' }]);
  assert.deepEqual(d.body.added, ['Tested locally.']);
  assert.deepEqual(d.body.removed, []);
  assert.deepEqual(d.objections.map((o) => [o.login, o.kind]), [['octo-peer', 'changes_requested']]);
  assert.equal(build(response(), {}).generation, `${HEAD}:followup:2026-06-03T04:00:00Z`, 'without the loop: the latest activity');
});

test('build: a thread the author resolved, rather than its opener, is flagged whoever opened it', () => {
  const d = build(response());
  assert.deepEqual(d.flags.map((f) => [f.path, f.opener, f.resolved_by]), [['svc/b.go', 'me', 'octo-author']]);
  assert.match(render(d), /## Resolved by the author\n\n- svc\/b\.go:4: opened by me, resolved by the author octo-author/);
  const peers = response();
  peers.repository.pullRequest.reviewThreads.nodes.push({ isResolved: true, isOutdated: false, resolvedBy: { login: 'octo-author' }, path: 'svc/c.go', line: 7, comments: { nodes: [c('octo-peer', '2026-06-01T00:00:00Z', 'rename?', 'https://x/t4')] } });
  assert.deepEqual(build(peers).flags.map((f) => [f.path, f.opener]), [['svc/b.go', 'me'], ['svc/c.go', 'octo-peer']]);
});

test('build: no review of yours is an error; a moved head is said', () => {
  const none = response();
  none.repository.pullRequest.reviews.nodes = none.repository.pullRequest.reviews.nodes.filter((r) => r.author.login !== 'me');
  assert.match(build(none).error, /has not reviewed/);
  const moved = build(response({ headRefOid: 'def456' }));
  assert.equal(moved.same_head, false);
  assert.match(render(moved), /The head moved/);
});

test('lineDiff and pointRows', () => {
  assert.deepEqual(lineDiff('a\nb', 'a\nc'), { removed: ['b'], added: ['c'] });
  assert.deepEqual(pointRows('| Point | Status | Evidence |\n|---|---|---|\n| p1 — review | **settled** | "x" |\n| p2 | unanswered | |'), [
    { id: 'p1', status: 'settled', evidence: '"x"' },
    { id: 'p2', status: 'unanswered', evidence: '' },
  ]);
});

function followupDir(t, { md, post, doc = build(response(), { generation: 'g1' }) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-followup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'work'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'followup.json'), JSON.stringify(doc));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ mode: 'followup', repo: 'owner/repo', pr: 123, head: HEAD, viewer: 'me', followup: 'g1', phase: 'gathered', started: '2026-06-04T00:00:00Z' }));
  if (md !== undefined) fs.writeFileSync(path.join(dir, 'work', 'followup.md'), md);
  if (post !== undefined) fs.writeFileSync(path.join(dir, 'work', 'post.md'), post);
  return dir;
}
const TABLE = (rows) => `| Point | Status | Evidence / what is left |\n|---|---|---|\n${rows.join('\n')}\n`;
const FLAGGED = '\n## Resolved by the author\n\n- svc/b.go:4 was resolved by octo-author without an answer.\n';

test('check: a draft that answers every point, names the flag and every new author passes', (t) => {
  const md = `**Verdict** COMMENT\n\n${TABLE([
    '| p1 | partly settled | the bound is answered; the backoff is not |',
    '| p2 | settled | "maxRetries = 5 at config.go:12" https://x/t1r |',
    '| p3 | unanswered | resolved with no reply |',
  ])}${FLAGGED}`;
  const dir = followupDir(t, { md, post: 'Thanks octo-author: the cap answers p2. Still open: is the error at svc/b.go:4 swallowed?' });
  const r = check(dir);
  assert.deepEqual(r.lines, ['points: ok', 'flags: ok', 'verdict: ok', 'names: ok', 'objections: ok']);
  assert.equal(r.ok, true);
  const f = finish(dir);
  assert.equal(f.ok, true);
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.deepEqual([s.phase, s.verdict, s.followup, s.mode], ['rendered', 'COMMENT', 'g1', 'followup'], 'the done mark a loop reads');
});

test('check: a missing row, an unquoted settle, an unnamed flag and an unnamed author each fail', (t) => {
  const md = `**Verdict** COMMENT\n\n${TABLE(['| p1 | settled | the author said so |', '| p2 | fixed | |'])}`;
  const r = check(followupDir(t, { md, post: 'Thanks.' }));
  assert.equal(r.ok, false);
  const text = r.lines.join('\n');
  assert.match(text, /p1 is settled without quoting its evidence/);
  assert.match(text, /p2 is "fixed", not one of/);
  assert.match(text, /p3 has no row/);
  assert.match(text, /flags: fail — no `## Resolved by the author` section/);
  assert.match(text, /work\/post\.md does not name octo-author/);
});

test('check: an approve needs every point settled and each standing objection settled by name', (t) => {
  const settled = TABLE(['| p1 | settled | "bounded at 5" https://x/t1r |', '| p2 | settled | "maxRetries = 5" |', '| p3 | settled | "the error is returned at svc/b.go:6" https://x/r |']);
  const r = check(followupDir(t, { md: `**Verdict** APPROVE\n\n${settled}${FLAGGED}`, post: 'Thanks octo-author, all answered.' }));
  assert.match(r.lines.join('\n'), /objections: fail — octo-peer's changes-requested stands/);
  const ok = check(followupDir(t, { md: `**Verdict** APPROVE\n\n${settled}${FLAGGED}`, post: 'Thanks octo-author, all answered.\nSettles @octo-peer: the test landed in svc/a_test.go' }));
  assert.equal(ok.ok, true, ok.lines.join('\n'));
  const partly = check(followupDir(t, { md: `**Verdict** APPROVE\n\n${TABLE(['| p1 | settled | "x y z" |', '| p2 | unanswered | |', '| p3 | settled | "x y z" |'])}${FLAGGED}`, post: 'octo-author Settles @octo-peer: done' }));
  assert.match(partly.lines.join('\n'), /APPROVE over p2, which is unanswered/);
});

test('check: a moved head allows only FULL REVIEW, and an escalation says why', (t) => {
  const doc = build(response({ headRefOid: 'def456' }), { generation: 'g1' });
  const md = `**Verdict** COMMENT\n\n${TABLE(['| p1 | unanswered | |', '| p2 | unanswered | |', '| p3 | unanswered | |'])}${FLAGGED}`;
  assert.match(check(followupDir(t, { doc, md, post: 'octo-author' })).lines.join('\n'), /the head moved since the review: only FULL REVIEW fits/);
  const esc = `**Verdict** FULL REVIEW\n\n${TABLE(['| p1 | unanswered | |', '| p2 | partly settled | the reply says the loop changed; the head did not move |', '| p3 | unanswered | |'])}${FLAGGED}`;
  assert.match(check(followupDir(t, { md: esc })).lines.join('\n'), /FULL REVIEW without a `## Escalation` section/);
  const r = check(followupDir(t, { md: `${esc}\n## Escalation\n\n"I changed the retry" but the head is unchanged: a full review is needed.\n` }));
  assert.equal(r.ok, true, r.lines.join('\n'));
});

test('gather: one GraphQL read through gh, the evidence and the state at gathered; --new keeps the old follow-up', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-followup-g-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const runGh = (args) => { calls.push(args); return { status: 0, stdout: JSON.stringify({ data: response() }), stderr: '' }; };
  const r = gather('owner/repo#123', { out: dir, generation: 'g1', runGh, now: () => '2026-06-04T00:00:00Z' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(calls[0].slice(0, 2), ['api', 'graphql']);
  assert.ok(calls[0].includes('owner=owner') && calls[0].includes('number=123'));
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.deepEqual([s.phase, s.followup, s.repo, s.pr, s.head], ['gathered', 'g1', 'owner/repo', 123, HEAD]);
  assert.match(fs.readFileSync(path.join(dir, 'evidence', 'followup.md'), 'utf8'), /The draft must name: octo-author/);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...s, phase: 'rendered', ended: '2026-06-04T01:00:00Z' }));
  assert.equal(gather('owner/repo#123', { out: dir, generation: 'g2', fresh: true, runGh }).ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'history', '20260604T010000Z', 'state.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).followup, 'g2');
  assert.match(gather('nope', { out: dir, runGh }).reason, /owner\/repo#N/);
  assert.match(gather('owner/repo#123', { out: dir, runGh: () => ({ status: 1, stdout: '', stderr: 'HTTP 502' }) }).reason, /HTTP 502/);
});

test('still-waiting: waits until you post at this head after the draft, the PR closes or the head moves', (t) => {
  const dir = followupDir(t, { md: '' });
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...s, phase: 'rendered', ended: '2026-06-04T01:00:00Z' }));
  const live = (over) => () => ({ status: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: HEAD, reviews: [{ author: { login: 'me' }, state: 'COMMENTED', submittedAt: SINCE, commit: { oid: HEAD } }], ...over }), stderr: '' });
  assert.deepEqual(stillWaiting(dir, { runGh: live({}) }), { waiting: true }, 'your earlier review is not an answer to the draft');
  assert.match(stillWaiting(dir, { runGh: live({ reviews: [{ author: { login: 'me' }, state: 'APPROVED', submittedAt: '2026-06-05T00:00:00Z', commit: { oid: HEAD } }] }) }).why, /you posted APPROVED/);
  assert.match(stillWaiting(dir, { runGh: live({ state: 'MERGED' }) }).why, /merged/);
  assert.match(stillWaiting(dir, { runGh: live({ headRefOid: 'zzz' }) }).why, /head moved/);
  assert.ok(stillWaiting(dir, { runGh: () => ({ status: 1, stdout: '', stderr: 'no network' }) }).error);
});

// ------------------------------------------------- what post.mjs does with it

const POLICY = '---\nprefix: ""\nown: stage\n---\n';
/** A follow-up draft laid out the way post.mjs reads a run. */
function postable(t, { body, verdict = 'APPROVE' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-followup-p-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'review-policy.md'), POLICY);
  const run = path.join(root, 'run');
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.mkdirSync(path.join(run, 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'owner/repo', pr: 123, head: HEAD, phase: 'rendered', verdict, mode: 'followup', viewer: 'me' }));
  fs.writeFileSync(path.join(run, 'work', 'freshness.json'), JSON.stringify({ state: { value: 'OPEN', open: true }, head: { then: HEAD, now: HEAD, moved: false }, verdict_cap: null, activity: [] }));
  fs.writeFileSync(path.join(run, 'work', 'findings.json'), '[]');
  fs.writeFileSync(path.join(run, 'work', 'post.md'), body);
  fs.writeFileSync(path.join(run, 'evidence', 'pr', 'context.json'), JSON.stringify({
    pr: { author: 'octo-author' },
    reviews: { status: 'ok', items: [{ kind: 'review', author: 'octo-peer', state: 'CHANGES_REQUESTED', submitted_at: '2026-06-01T12:00:00Z', commit: HEAD }] },
    threads: { status: 'ok', items: [] },
  }));
  return { root, run };
}

test('post.mjs: a standing changes-requested from someone else still blocks a follow-up approve', (t) => {
  const { root, run } = postable(t, { body: 'Thanks octo-author, all answered.' });
  const r = stage(run, { root, runCheck: () => true });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => /octo-peer's changes-requested stands/.test(x)), r.reasons.join('\n'));
  const settled = postable(t, { body: 'Thanks octo-author, all answered.\nSettles @octo-peer: the test landed' });
  assert.equal(stage(settled.run, { root: settled.root, runCheck: () => true }).ok, true);
});

test('post.mjs: send refuses a follow-up at a head you already reviewed, so a follow-up is drafted, not posted', (t) => {
  const { root, run } = postable(t, { body: 'Thanks octo-author.', verdict: 'COMMENT' });
  const staged = stage(run, { root, runCheck: () => true });
  assert.equal(staged.ok, true, staged.ok ? '' : staged.reasons.join('\n'));
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify(staged.payload));
  const sent = [];
  const runGh = (args) => {
    sent.push(args);
    if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: HEAD, autoMergeRequest: null, statusCheckRollup: [], reviews: [{ author: { login: 'me' }, state: 'COMMENTED', submittedAt: SINCE, commit: { oid: HEAD } }] }), stderr: '' };
    return { status: 0, stdout: '{}', stderr: '' };
  };
  const recorded = [];
  const r = send(run, HEAD, { root, runGh, record: (...a) => recorded.push(a) });
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /you already posted COMMENTED at this head/);
  assert.ok(!sent.some((a) => String(a[1]).endsWith('/reviews')), 'nothing was sent');
});
