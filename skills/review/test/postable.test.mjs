// What may reach the PR. A confirmed finding is posted unless it is for the
// reviewer only (sibling-PR sequencing: the authors handle merge order) or an
// existing review thread already raises it. Neither kind decides the verdict.
// Fixtures are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { classify, evidenceIndex, lineRange, normalizeUrl, openBlockers, reclassify, runEvidenceIndex } from '../scripts/postable.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const check = path.join(here, '..', 'scripts', 'check.mjs');
const render = path.join(here, '..', 'scripts', 'render.mjs');
const postableCli = path.join(here, '..', 'scripts', 'postable.mjs');

const thread = (over = {}) => ({
  id: 't9', path: 'svc/oauth.go', line: 13, state: 'unresolved',
  comments: [
    { author: 'reviewer-two', at: '2026-01-02T00:00:00Z', url: 'https://example.test/pr/1#discussion_r9', body: 'Who approved this client id?' },
    { author: 'pr-author', at: '2026-01-03T00:00:00Z', url: 'https://example.test/pr/1#discussion_r10', body: 'Intended: the rollout order is documented.\nMore detail.' },
  ],
  ...over,
});
const context = (threads = [thread()]) => ({ pr: { author: 'pr-author' }, threads: { status: 'ok', items: threads } });
// A conversation comment and a review, as pr-context lists them under reviews.items.
const CONVO_URL = 'https://example.test/pr/1#issuecomment-5';
const REVIEW_URL = 'https://example.test/pr/1#pullrequestreview-6';
const withConversation = (ctx) => ({
  ...ctx,
  reviews: { status: 'ok', items: [
    { kind: 'comment', author: 'reviewer-three', state: null, at: '2026-01-04T00:00:00Z', url: CONVO_URL, body: 'the client id needs an owner' },
    { kind: 'review', author: 'reviewer-two', state: 'COMMENTED', at: '2026-01-05T00:00:00Z', url: REVIEW_URL, body: 'see the thread', commit: 'abc' },
  ] },
});
const finding = (over = {}) => ({ tag: 'Non-blocking', title: 't', file_line: 'svc/other.go:5', blast: 'b', rows: [2], claims: ['c1'], ...over });

test('line ranges parse from file_line, single lines and ranges alike', () => {
  assert.deepEqual(lineRange('svc/oauth.go:8-15'), { path: 'svc/oauth.go', from: 8, to: 15 });
  assert.deepEqual(lineRange('svc/oauth.go:13'), { path: 'svc/oauth.go', from: 13, to: 13 });
  assert.deepEqual(lineRange('a.go:3-4; b.go:9'), { path: 'a.go', from: 3, to: 4 }, 'the first location counts');
  assert.equal(lineRange('no location'), null);
});

test('an ordinary finding is posted', () => {
  const [r] = classify([finding()], context());
  assert.equal(r.disposition, 'post');
});

test('a reviewer-only finding is held back from the post', () => {
  const [r] = classify([finding({ audience: 'reviewer', title: 'sibling #2 must merge after this' })], context());
  assert.equal(r.disposition, 'reviewer');
});

test('a finding on lines an existing thread sits on is already raised, with the link and the author answer', () => {
  const [r] = classify([finding({ file_line: 'svc/oauth.go:8-15' })], context());
  assert.equal(r.disposition, 'already-raised');
  assert.equal(r.raised.url, 'https://example.test/pr/1#discussion_r9');
  assert.equal(r.raised.where, 'svc/oauth.go:13');
  assert.equal(r.raised.answer, 'Intended: the rollout order is documented.', 'first line of the author reply');
});

test('a thread on the same file but other lines does not match; neither does another file', () => {
  assert.equal(classify([finding({ file_line: 'svc/oauth.go:40-50' })], context())[0].disposition, 'post');
  assert.equal(classify([finding({ file_line: 'svc/oauthx.go:13' })], context())[0].disposition, 'post');
});

test('a thread nobody from the PR answered has no answer', () => {
  const t = thread({ comments: [thread().comments[0]] });
  const [r] = classify([finding({ file_line: 'svc/oauth.go:13' })], context([t]));
  assert.equal(r.raised.answer, null);
});

test('triage can mark a semantic match itself with raised_in, when the url is a review item the context holds', () => {
  const [r] = classify([finding({ raised_in: 'https://example.test/pr/1#discussion_r10' })], context());
  assert.equal(r.disposition, 'already-raised');
  assert.equal(r.raised.url, 'https://example.test/pr/1#discussion_r10');
  assert.equal(r.unresolved_raised_in, undefined);
});

test('no context (pr-context unavailable) posts everything that is not reviewer-only', () => {
  const rs = classify([finding({ file_line: 'svc/oauth.go:13' }), finding({ audience: 'reviewer' })], undefined);
  assert.deepEqual(rs.map((r) => r.disposition), ['post', 'reviewer']);
});

// ---- a run directory built from fixtures/good, with findings and context swapped

const runWith = ({ findings, verdictLine, threads }) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-post-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'work', 'findings.json'), JSON.stringify(findings));
  const summary = path.join(dir, 'work', 'summary.md');
  fs.writeFileSync(summary, fs.readFileSync(summary, 'utf8').replace(/^\*\*Verdict\*\*.*$/m, verdictLine));
  fs.mkdirSync(path.join(dir, 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'pr', 'context.json'), JSON.stringify(context(threads)));
  return dir;
};
const okFinding = { tag: 'Non-blocking', title: 'swap the calls', file_line: 'handler.go:88', blast: 'one path', rows: [1], claims: ['c1'] };
const sibling = { tag: 'Non-blocking', title: 'sibling #7 rewrites the same function', file_line: 'svc/res.go:10', blast: 'merge order', rows: [2], claims: ['c2'], audience: 'reviewer' };

test('check: a verdict that turns on a reviewer-only row fails the audience gate', () => {
  const dir = runWith({ findings: [sibling], verdictLine: '**Verdict** — COMMENT. Turned on ledger row 2.', threads: [] });
  const r = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /audience: the verdict turns on ledger row 2, which only reviewer-only or already-raised findings rest on/);
});

test('check: a Blocking finding cannot be reviewer-only', () => {
  const dir = runWith({ findings: [{ ...sibling, tag: 'Blocking' }], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [] });
  const r = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /audience: "sibling #7 rewrites the same function" is Blocking but reviewer-only/);
});

test('check: a verdict on a postable row passes the audience gate and counts each kind', () => {
  const dir = runWith({ findings: [okFinding, sibling], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [] });
  const r = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.match(r.stdout, /audience: 1 to post, 1 reviewer-only, 0 already raised — ok/);
});

test('render: reviewer-only and already-raised findings leave the confirmed list for their own sections', () => {
  const raised = { tag: 'Question', title: 'who approved the client', file_line: 'svc/oauth.go:8-15', blast: 'login', rows: [3], claims: ['c3'] };
  const dir = runWith({ findings: [okFinding, sibling, raised], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [thread()] });
  const out = path.join(dir, 'a.md');
  const r = spawnSync('node', [render, dir, '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const md = fs.readFileSync(out, 'utf8');
  const section = (h) => md.split(`## ${h}`)[1]?.split('\n## ')[0] ?? '';
  assert.match(section('Confirmed findings'), /swap the calls/);
  assert.doesNotMatch(section('Confirmed findings'), /sibling #7|who approved/);
  assert.match(section('For you only (not posted)'), /sibling #7 rewrites the same function/);
  assert.match(section('Already raised in the PR'), /who approved the client.*discussion_r9.*answered: Intended: the rollout order is documented\./);
});

test('postable.mjs writes work/postable.json for the post step', () => {
  const dir = runWith({ findings: [okFinding, sibling], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [] });
  const r = spawnSync('node', [postableCli, dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'work', 'postable.json'), 'utf8'));
  assert.deepEqual(doc.post.map((f) => f.title), ['swap the calls']);
  assert.deepEqual(doc.reviewer.map((f) => f.title), ['sibling #7 rewrites the same function']);
  assert.deepEqual(doc.already_raised, []);
  assert.match(r.stdout, /1 to post, 1 reviewer-only, 0 already raised/);
});

// ---- a thread on the lines is not always about the finding; an open blocker
// keeps the verdict from APPROVE whoever raised it.

test('triage can overrule a line match with raised_in: false, so a new finding on a busy line is posted', () => {
  // The thread on line 13 asks who approved the client id; the finding is a
  // different defect on the same line.
  const [r] = classify([finding({ tag: 'Blocking', title: 'list misses the file main added', file_line: 'svc/oauth.go:13', raised_in: false })], context());
  assert.equal(r.disposition, 'post');
});

test('an already-raised finding carries whether its thread is still open', () => {
  assert.equal(classify([finding({ file_line: 'svc/oauth.go:13' })], context())[0].raised.open, true);
  assert.equal(classify([finding({ file_line: 'svc/oauth.go:13' })], context([thread({ state: 'resolved' })]))[0].raised.open, false);
  const bySubject = classify([finding({ raised_in: 'https://example.test/pr/1#discussion_r10' })], context())[0];
  assert.equal(bySubject.raised.open, true, 'a raised_in url is looked up among the threads');
  assert.equal(bySubject.raised.where, 'svc/oauth.go:13');
  assert.equal(classify([finding({ raised_in: CONVO_URL })], withConversation(context()))[0].raised.open, null, 'a conversation comment has no resolved state: unknown');
});

test('openBlockers: already-raised Blocking findings not known to be resolved', () => {
  const rs = classify([
    finding({ tag: 'Blocking', title: 'open', file_line: 'svc/oauth.go:13' }),
    finding({ tag: 'Blocking', title: 'unknown', raised_in: CONVO_URL }),
    finding({ tag: 'Non-blocking', title: 'not a blocker', file_line: 'svc/oauth.go:13' }),
    finding({ tag: 'Blocking', title: 'posted' }),
    finding({ tag: 'Blocking', title: 'fabricated', raised_in: 'https://example.test/elsewhere' }),
  ], withConversation(context()));
  assert.deepEqual(openBlockers(rs).map((r) => r.title), ['open', 'unknown']);
  const resolved = classify([finding({ tag: 'Blocking', file_line: 'svc/oauth.go:13' })], context([thread({ state: 'resolved' })]));
  assert.deepEqual(openBlockers(resolved), []);
});

const raisedBlocker = { tag: 'Blocking', title: 'the list misses a file', file_line: 'svc/oauth.go:13', blast: 'test fails once merged', rows: [3], claims: ['c1'] };

test('check: APPROVE over a blocker still open in someone else\'s thread fails once, in the verdict gate', () => {
  const dir = runWith({ findings: [okFinding, raisedBlocker], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [thread()] });
  const r = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^verdict: summary\.md says APPROVE, but the findings give COMMENT: "the list misses a file" \(row 3\) is a Blocking finding still open in https:\/\/example\.test\/pr\/1#discussion_r9/m);
  assert.doesNotMatch(r.stdout, /audience: the verdict approves over/, 'the audience gate no longer repeats the verdict gate');
});

test('check: COMMENT that names the open blocker\'s row passes; a resolved thread does not hold APPROVE back', () => {
  const capped = runWith({ findings: [okFinding, raisedBlocker], verdictLine: '**Verdict** — COMMENT. Turned on ledger row 3.', threads: [thread()] });
  assert.match(spawnSync('node', [check, capped], { encoding: 'utf8' }).stdout, /audience: 1 to post, 0 reviewer-only, 1 already raised — ok/);
  const settled = runWith({ findings: [okFinding, raisedBlocker], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [thread({ state: 'resolved' })] });
  assert.match(spawnSync('node', [check, settled], { encoding: 'utf8' }).stdout, /audience: 1 to post, 0 reviewer-only, 1 already raised — ok/);
});

test('render: an open blocker in the already-raised section says it keeps the PR from approval', () => {
  const dir = runWith({ findings: [okFinding, raisedBlocker], verdictLine: '**Verdict** — COMMENT. Turned on ledger row 3.', threads: [thread()] });
  const out = path.join(dir, 'a.md');
  assert.equal(spawnSync('node', [render, dir, '--out', out], { encoding: 'utf8' }).status, 0);
  assert.match(fs.readFileSync(out, 'utf8'), /the list misses a file.*Still open, so it keeps this PR from approval\./);
});

test('check: only "row N" tokens on the verdict line name rows, not digits in a sha or a check name', () => {
  const dir = runWith({ findings: [okFinding, sibling], verdictLine: '**Verdict** — APPROVE. Turned on row 1, checked at head c17d419 (check e2e-2 green).', threads: [] });
  const r = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.doesNotMatch(r.stdout, /ledger row (17|419|2)\b/);
  assert.match(r.stdout, /audience: 1 to post, 1 reviewer-only, 0 already raised — ok/);
});

test('check: a list of rows names each one', () => {
  const dir = runWith({ findings: [okFinding, sibling], verdictLine: '**Verdict** — COMMENT. Turned on rows 1 and 2.', threads: [] });
  const r = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.match(r.stdout, /verdict turns on ledger row 2\b/);
  const slash = runWith({ findings: [okFinding, sibling], verdictLine: '**Verdict** — COMMENT. Turned on row 1 / row 2.', threads: [] });
  assert.match(spawnSync('node', [check, slash], { encoding: 'utf8' }).stdout, /verdict turns on ledger row 2\b/);
});

// ---- raised_in is a reference, and a reference must resolve: the model says
// which review item raised the point; the script checks that item exists.

test('raised_in: a fabricated url cannot suppress a public finding; it is reported as unresolved', () => {
  const fake = 'https://example.test/pr/1#discussion_r404';
  const [r] = classify([finding({ tag: 'Blocking', title: 'nil deref on retry', raised_in: fake })], withConversation(context()));
  assert.equal(r.disposition, 'post');
  assert.equal(r.unresolved_raised_in, fake);
  assert.equal(r.raised, undefined);
});

test('raised_in: a real conversation-comment url resolves, and so does a review url', () => {
  const [c] = classify([finding({ raised_in: CONVO_URL })], withConversation(context()));
  assert.equal(c.disposition, 'already-raised');
  assert.deepEqual([c.raised.url, c.raised.kind, c.raised.by], [CONVO_URL, 'comment', 'reviewer-three']);
  assert.equal(c.unresolved_raised_in, undefined);
  const [v] = classify([finding({ raised_in: REVIEW_URL })], withConversation(context()));
  assert.equal(v.disposition, 'already-raised');
  assert.equal(v.raised.kind, 'review');
});

test('raised_in: GitHub\'s two spellings of a review-comment url name the same item', () => {
  assert.equal(normalizeUrl('https://Example.test/pr/1/files#r10'), normalizeUrl('https://example.test/pr/1#discussion_r10'));
  const [r] = classify([finding({ raised_in: 'https://example.test/pr/1/files#r10' })], context());
  assert.equal(r.disposition, 'already-raised');
  assert.equal(r.raised.where, 'svc/oauth.go:13');
});

test('raised_in: an unresolved url leaves the line match in charge', () => {
  const [r] = classify([finding({ file_line: 'svc/oauth.go:13', raised_in: 'https://example.test/pr/1#discussion_r404' })], context());
  assert.equal(r.disposition, 'already-raised', 'a thread sits on the lines');
  assert.equal(r.raised.url, 'https://example.test/pr/1#discussion_r9');
  assert.equal(r.unresolved_raised_in, 'https://example.test/pr/1#discussion_r404');
});

test('raised_in: with no context nothing resolves, so nothing is suppressed', () => {
  const [r] = classify([finding({ raised_in: CONVO_URL })], undefined);
  assert.equal(r.disposition, 'post');
  assert.equal(r.unresolved_raised_in, CONVO_URL);
});

test('evidenceIndex: thread comments, reviews and conversation comments, each with its author and thread', () => {
  const ix = evidenceIndex(withConversation(context()));
  const reply = ix.resolve('https://example.test/pr/1#discussion_r10');
  assert.deepEqual([reply.kind, reply.login, reply.thread.url, reply.thread.starter], ['thread', 'pr-author', 'https://example.test/pr/1#discussion_r9', 'reviewer-two']);
  assert.equal(ix.resolve(CONVO_URL).kind, 'comment');
  assert.equal(ix.resolve(REVIEW_URL).login, 'reviewer-two');
  assert.equal(ix.resolve('https://example.test/pr/1#discussion_r404'), null);
  assert.equal(ix.resolve(''), null);
});

test('evidenceIndex: commits resolve by full sha or an unambiguous prefix of at least 7', () => {
  const ix = evidenceIndex(undefined, { commits: ['abcdef0123456789abcdef0123456789abcdef01 2026-01-01T00:00:00Z fix it', 'abcdef0999999999999999999999999999999999'] });
  assert.equal(ix.commit('abcdef0123'), 'abcdef0123456789abcdef0123456789abcdef01');
  assert.equal(ix.commit('ABCDEF0123456789ABCDEF0123456789ABCDEF01'), 'abcdef0123456789abcdef0123456789abcdef01');
  assert.equal(ix.commit('abcdef'), null, 'shorter than 7');
  assert.equal(ix.commit('abcdef0'), null, 'ambiguous');
  assert.equal(ix.commit('1234567'), null);
});

test('postable.mjs lists unresolved raised_in references in work/postable.json and says so', () => {
  const fake = { ...okFinding, raised_in: 'https://example.test/pr/1#discussion_r404' };
  const dir = runWith({ findings: [fake], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [] });
  const r = spawnSync('node', [postableCli, dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'work', 'postable.json'), 'utf8'));
  assert.deepEqual(doc.post.map((f) => f.title), ['swap the calls']);
  assert.deepEqual(doc.unresolved_raised_in, [{ title: 'swap the calls', raised_in: 'https://example.test/pr/1#discussion_r404' }]);
  assert.match(r.stdout, /1 unresolved raised_in/);
});

// ---- a thread that appeared between the review and the recheck

test('reclassify: a thread on the finding\'s exact lines that appears only in the recheck is reported', () => {
  const original = context([]);
  const late = thread({ id: 't20', line: 88, path: 'handler.go', comments: [{ author: 'reviewer-four', at: '2026-01-09T00:00:00Z', url: 'https://example.test/pr/1#discussion_r20', body: 'these calls are in the wrong order' }] });
  const recheck = context([late]);
  const out = reclassify([okFinding, finding({ title: 'elsewhere', file_line: 'svc/other.go:5' })], original, recheck);
  assert.equal(out.length, 1);
  assert.equal(out[0].finding.title, 'swap the calls');
  assert.deepEqual(out[0].threads.map((t) => [t.id, t.url, t.where, t.login, t.open]), [['t20', 'https://example.test/pr/1#discussion_r20', 'handler.go:88', 'reviewer-four', true]]);
});

test('reclassify: a thread present at review time is not new; held-back findings are not reported', () => {
  const t = thread({ line: 88, path: 'handler.go' });
  assert.deepEqual(reclassify([okFinding], context([t]), context([t])), [], 'same thread in both');
  const late = thread({ id: 't21', line: 88, path: 'handler.go' });
  assert.deepEqual(reclassify([{ ...okFinding, audience: 'reviewer' }], context([]), context([late])), []);
  assert.deepEqual(reclassify([okFinding], context([]), undefined), [], 'no recheck, nothing new');
});

test('reclassify: a thread identified only by its first comment url still counts as the same thread', () => {
  const noId = (over) => { const t = thread({ line: 88, path: 'handler.go', ...over }); delete t.id; return t; };
  assert.deepEqual(reclassify([okFinding], context([noId()]), context([noId()])), []);
});

test('runEvidenceIndex: a run\'s context, the recheck\'s, objections.json and the PR\'s commits', () => {
  const dir = runWith({ findings: [okFinding], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [thread()] });
  const late = thread({ id: 't30', comments: [{ author: 'reviewer-five', at: '2026-01-09T00:00:00Z', url: 'https://example.test/pr/1#discussion_r30', body: 'new' }] });
  fs.mkdirSync(path.join(dir, 'recheck', 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'recheck', 'evidence', 'pr', 'context.json'), JSON.stringify(context([late])));
  fs.writeFileSync(path.join(dir, 'evidence', 'pr', 'objections.json'), JSON.stringify({ objections: [{ login: 'reviewer-six', kind: 'changes_requested', url: 'https://example.test/pr/1#pullrequestreview-40' }] }));
  fs.mkdirSync(path.join(dir, 'evidence', 'probes', 'core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'probes', 'core', 'commits.out'), '1111111111111111111111111111111111111111 2026-01-01T00:00:00Z first\n');
  const ix = runEvidenceIndex(dir);
  assert.equal(ix.resolve('https://example.test/pr/1#discussion_r9').kind, 'thread');
  assert.equal(ix.resolve('https://example.test/pr/1#discussion_r30').login, 'reviewer-five');
  assert.equal(ix.resolve('https://example.test/pr/1#pullrequestreview-40').kind, 'review');
  assert.equal(ix.commit('1111111'), '1111111111111111111111111111111111111111');
});
