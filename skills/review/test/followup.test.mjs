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
  assert.deepEqual(d.flags.map((f) => [f.id, f.path, f.opener, f.resolved_by]), [['t1', 'svc/b.go', 'me', 'octo-author']]);
  assert.match(render(d), /## Resolved by the author\n\n- t1 svc\/b\.go:4: opened by me, resolved by the author octo-author/);
  const peers = response();
  peers.repository.pullRequest.reviewThreads.nodes.push({ isResolved: true, isOutdated: false, resolvedBy: { login: 'octo-author' }, path: 'svc/c.go', line: 7, comments: { nodes: [c('octo-peer', '2026-06-01T00:00:00Z', 'rename?', 'https://x/t4')] } });
  assert.deepEqual(build(peers).flags.map((f) => [f.id, f.path, f.opener]), [['t1', 'svc/b.go', 'me'], ['t2', 'svc/c.go', 'octo-peer']]);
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
const FLAGGED = '\n## Resolved by the author\n\n- t1 svc/b.go:4 was resolved by octo-author without an answer.\n';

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
  const settled = TABLE(['| p1 | settled | "maxRetries = 5" https://x/t1r |', '| p2 | settled | "maxRetries = 5 at config.go:12" https://x/t1r |', '| p3 | settled | "answered inline" https://github.com/owner/repo/pull/123#pullrequestreview-3 |']);
  const r = check(followupDir(t, { md: `**Verdict** APPROVE\n\n${settled}${FLAGGED}`, post: 'Thanks octo-author, all answered.' }));
  assert.match(r.lines.join('\n'), /objections: fail — octo-peer's changes-requested stands/);
  const ok = check(followupDir(t, { md: `**Verdict** APPROVE\n\n${settled}${FLAGGED}`, post: 'Thanks octo-author, all answered.\nSettles @octo-peer: the test landed in svc/a_test.go' }));
  assert.equal(ok.ok, true, ok.lines.join('\n'));
  const partly = check(followupDir(t, { md: `**Verdict** APPROVE\n\n${TABLE(['| p1 | settled | "PTAL" https://x/c1 |', '| p2 | unanswered | |', '| p3 | settled | "PTAL" https://x/c1 |'])}${FLAGGED}`, post: 'octo-author Settles @octo-peer: done' }));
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

const COMMENT_MD = (rows, extra = FLAGGED) => `**Verdict** COMMENT\n\n${TABLE(rows)}${extra}`;
const OK_ROWS = ['| p1 | unanswered | |', '| p2 | settled | "maxRetries = 5 at config.go:12" https://x/t1r |', '| p3 | unanswered | |'];
const POST = 'Thanks octo-author.';

test('check: a duplicate point row fails rather than collapsing into one', (t) => {
  const r = check(followupDir(t, { md: COMMENT_MD([...OK_ROWS, '| p2 | unanswered | |']), post: POST }));
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /points: fail — .*p2 has 2 rows/);
});

test('check: a row for a point the evidence does not hold fails; a missing point fails', (t) => {
  const r = check(followupDir(t, { md: COMMENT_MD([...OK_ROWS, '| p9 | unanswered | |']), post: POST }));
  assert.match(r.lines.join('\n'), /p9 is not a point in evidence\/followup\.json/);
  const missing = check(followupDir(t, { md: COMMENT_MD(OK_ROWS.slice(0, 2)), post: POST }));
  assert.match(missing.lines.join('\n'), /p3 has no row/);
});

test('check: a settled point quotes words that appear in the item it links', (t) => {
  const row = (ev) => [OK_ROWS[0], `| p2 | settled | ${ev} |`, OK_ROWS[2]];
  const run = (ev) => check(followupDir(t, { md: COMMENT_MD(row(ev)), post: POST }));
  const invented = run('"the loop is capped at ten" https://x/t1r');
  assert.equal(invented.ok, false);
  assert.match(invented.lines.join('\n'), /p2 quotes "the loop is capped at ten", which is not in the item it links/);
  const unknown = run('"maxRetries = 5 at config.go:12" https://x/elsewhere');
  assert.equal(unknown.ok, false);
  assert.match(unknown.lines.join('\n'), /p2 links https:\/\/x\/elsewhere, none of which is a new item in evidence\/followup\.json/);
  const besideCode = run('"MAXRETRIES = 5 at config.go:12" https://x/t1r https://x/blob/config.go#L12');
  assert.equal(besideCode.ok, true, 'a code link may sit beside the new item: ' + besideCode.lines.join('\n'));
  const quotesOnlyCode = run('"retry budget" https://x/t1r https://x/blob/config.go#L12');
  assert.equal(quotesOnlyCode.ok, false, 'a quote must still come from the linked new item');
  const unrelated = run('"maxRetries = 5 at config.go:12" https://x/c1');
  assert.equal(unrelated.ok, false, 'a known item that does not hold the quote');
  assert.match(unrelated.lines.join('\n'), /not in the item it links/);
  const noLink = run('"maxRetries = 5 at config.go:12"');
  assert.match(noLink.lines.join('\n'), /p2 is settled without linking the new item that settles it/);
  const noQuote = run('https://x/t1r');
  assert.match(noQuote.lines.join('\n'), /p2 is settled without quoting its evidence/);
  const real = run('\u201cMAXRETRIES  =  5 at\tconfig.go:12\u201d https://x/t1r.');
  assert.equal(real.ok, true, real.lines.join('\n'));
});

test('check: each author-resolved thread is named by its own id, not by a path two flags share', (t) => {
  const two = response();
  two.repository.pullRequest.reviewThreads.nodes.push({ isResolved: true, isOutdated: false, resolvedBy: { login: 'octo-author' }, path: 'svc/b.go', line: 40,
    comments: { nodes: [c('me', SINCE, 'And this one?', 'https://x/t5')] } });
  const doc = build(two, { generation: 'g1' });
  assert.deepEqual(doc.flags.map((f) => [f.id, f.path, f.line]), [['t1', 'svc/b.go', 4], ['t2', 'svc/b.go', 40]]);
  const rows = [...OK_ROWS, '| p4 | unanswered | |'];
  const onePath = check(followupDir(t, { doc, md: COMMENT_MD(rows, '\n## Resolved by the author\n\n- t1 svc/b.go: both resolved without an answer.\n'), post: POST }));
  assert.equal(onePath.ok, false);
  assert.match(onePath.lines.join('\n'), /flags: fail — t2 svc\/b\.go:40 \(resolved by octo-author\) is not named there/);
  const byUrl = check(followupDir(t, { doc, md: COMMENT_MD(rows, '\n## Resolved by the author\n\n- t1 svc/b.go:4: no answer.\n- https://x/t5: no answer.\n'), post: POST }));
  assert.equal(byUrl.ok, true, byUrl.lines.join('\n'));
  const extra = check(followupDir(t, { md: COMMENT_MD(OK_ROWS, '\n## Resolved by the author\n\n- t1 no answer.\n- t7 no answer.\n'), post: POST }));
  assert.match(extra.lines.join('\n'), /t7 is not an author-resolved thread in evidence\/followup\.json/);
});

test('check: the result carries the current verdict and whether it escalates', (t) => {
  const dir = followupDir(t, { md: COMMENT_MD(OK_ROWS), post: POST });
  const before = check(dir);
  assert.equal(before.ok, true, before.lines.join('\n'));
  assert.deepEqual([before.verdict, before.escalates], ['COMMENT', false]);
  fs.writeFileSync(path.join(dir, 'work', 'followup.md'), `**Verdict** FULL REVIEW\n\n${TABLE(OK_ROWS)}${FLAGGED}\n## Escalation\n\n"I changed the retry" but the head is unchanged.\n`);
  const after = check(dir);
  assert.equal(after.ok, true, after.lines.join('\n'));
  assert.deepEqual([after.verdict, after.escalates], ['FULL REVIEW', true], 'post.md kept, the draft now escalates');
  assert.equal(finish(dir).escalates, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).escalates, true);
  assert.equal(check(followupDir(t, { md: 'no verdict' })).escalates, false);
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
/** A finished follow-up directory, laid out as followup.mjs leaves it. */
function postable(t, { body = 'Thanks octo-author: all answered.', verdict = 'COMMENT', sameHead = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-followup-p-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'review-policy.md'), POLICY);
  const run = path.join(root, 'followup');
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.mkdirSync(path.join(run, 'evidence'), { recursive: true });
  const doc = { ...build(response(), { generation: 'g1' }), same_head: sameHead };
  fs.writeFileSync(path.join(run, 'evidence', 'followup.json'), JSON.stringify(doc));
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ schema: 'review.followup-state/1', mode: 'followup', repo: 'owner/repo', pr: 123, head: HEAD, viewer: 'me', since: SINCE, phase: 'rendered', verdict }));
  fs.writeFileSync(path.join(run, 'work', 'post.md'), body);
  return { root, run };
}

/** A live PR for send: my review at SINCE, plus whatever `reviews` adds. */
function liveGh(sent, { reviews = [], isDraft = false } = {}) {
  return (args) => {
    sent.push(args);
    if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify({ state: 'OPEN', isDraft, headRefOid: HEAD, autoMergeRequest: null, statusCheckRollup: [], reviews: [{ author: { login: 'me' }, state: 'COMMENTED', submittedAt: SINCE, commit: { oid: HEAD } }, ...reviews] }), stderr: '' };
    return { status: 0, stdout: JSON.stringify({ html_url: 'https://github.com/owner/repo/pull/123#pullrequestreview-9', state: 'COMMENTED' }), stderr: '' };
  };
}

// send runs followup.mjs check again; these directories carry no
// followup.md, so it is stubbed with the draft's verdict as check reports it.
const drafted = (verdict) => () => ({ ok: true, lines: [], verdict, escalates: verdict === 'FULL REVIEW' });

const staged = (t, o) => {
  const p = postable(t, o);
  const r = stage(p.run, { root: p.root, runCheck: () => true });
  assert.equal(r.ok, true, r.ok ? '' : r.reasons.join('\n'));
  fs.writeFileSync(path.join(p.run, 'work', 'post.payload.json'), JSON.stringify(r.payload));
  return { ...p, payload: r.payload };
};

test('post.mjs stage: a follow-up is a COMMENT; an APPROVE verdict is posted as one and says why', (t) => {
  const c1 = staged(t, { verdict: 'COMMENT' });
  assert.equal(c1.payload.event, 'COMMENT');
  assert.equal(c1.payload.capped, null);
  assert.deepEqual(c1.payload.comments, []);
  assert.equal(c1.payload.since, SINCE);
  const a = staged(t, { verdict: 'APPROVE' });
  assert.equal(a.payload.event, 'COMMENT');
  assert.match(a.payload.capped, /a follow-up never approves/);
});

test('post.mjs stage: a follow-up is refused when it escalates, the head moved, its gates fail or it has no body', (t) => {
  const reasons = (o, runCheck = () => true) => {
    const p = postable(t, o);
    const r = stage(p.run, { root: p.root, runCheck });
    assert.equal(r.ok, false);
    return r.reasons.join('\n');
  };
  assert.match(reasons({ verdict: 'FULL REVIEW' }), /escalates to a full review/);
  assert.match(reasons({ sameHead: false }), /head moved since your review/);
  assert.match(reasons({}, () => false), /followup\.mjs check fails/);
  assert.match(reasons({ body: '' }), /no work\/post\.md/);
});

test('post.mjs stage: by default a follow-up is held to followup.mjs check, not a full run\'s check', (t) => {
  const p = postable(t);
  const r = stage(p.run, { root: p.root });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /followup\.mjs check fails/);
  assert.ok(!r.reasons.some((x) => /freshness/.test(x)), r.reasons.join('\n'));
});

test('post.mjs send: posts a follow-up over your own earlier review at this head, as a COMMENT, and records it', (t) => {
  const p = staged(t);
  const sent = [];
  const r = send(p.run, HEAD, { root: p.root, runGh: liveGh(sent), checkFollowup: drafted('COMMENT') });
  assert.equal(r.ok, true, r.ok ? '' : r.reasons.join('\n'));
  const post = sent.find((a) => String(a[1]).endsWith('/reviews'));
  assert.ok(post, 'the review was sent');
  const s = JSON.parse(fs.readFileSync(path.join(p.run, 'state.json'), 'utf8'));
  assert.equal(s.phase, 'posted');
  assert.equal(s.posted.state, 'COMMENTED');
  assert.equal(stillWaiting(p.run, { runGh: () => { throw new Error('not read'); } }).why, 'posted');
});

test('post.mjs send: a review of yours after the one followed up is a duplicate; nothing is sent', (t) => {
  const p = staged(t);
  const sent = [];
  const r = send(p.run, HEAD, { root: p.root, runGh: liveGh(sent, { reviews: [{ author: { login: 'me' }, state: 'APPROVED', submittedAt: '2026-06-04T00:00:00Z', commit: { oid: HEAD } }] }), record: () => {}, checkFollowup: drafted('COMMENT') });
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /you already posted APPROVED at this head/);
  assert.ok(!sent.some((a) => String(a[1]).endsWith('/reviews')), 'nothing was sent');
});

test('post.mjs send: a follow-up payload edited into an approval is refused before GitHub is asked', (t) => {
  const p = staged(t);
  fs.writeFileSync(path.join(p.run, 'work', 'post.payload.json'), JSON.stringify({ ...p.payload, event: 'APPROVE', followup: false }));
  const sent = [];
  const r = send(p.run, HEAD, { root: p.root, runGh: liveGh(sent) });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /only as a COMMENT, not APPROVE/);
  assert.equal(sent.length, 0);
});

test('check: the verdict is read by verdict.mjs\'s parser — a dash before it is fine; a full-review verdict is not a follow-up one', (t) => {
  const dash = check(followupDir(t, { md: COMMENT_MD(OK_ROWS).replace('**Verdict** COMMENT', '**Verdict** — COMMENT'), post: POST }));
  assert.equal(dash.verdict, 'COMMENT', dash.lines.join('\n'));
  assert.equal(dash.ok, true, dash.lines.join('\n'));
  const full = check(followupDir(t, { md: `**Verdict** — FULL REVIEW, not APPROVE\n\n${TABLE(OK_ROWS)}${FLAGGED}\n## Escalation\n\n"x" changed.\n` }));
  assert.equal(full.verdict, 'FULL REVIEW');
  const rc = check(followupDir(t, { md: COMMENT_MD(OK_ROWS).replace('**Verdict** COMMENT', '**Verdict** REQUEST_CHANGES'), post: POST }));
  assert.equal(rc.ok, false);
  assert.match(rc.lines.join('\n'), /REQUEST_CHANGES is not a follow-up verdict/);
});
