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
import { classify, lineRange, openBlockers } from '../scripts/postable.mjs';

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

test('triage can mark a semantic match itself with raised_in', () => {
  const [r] = classify([finding({ raised_in: 'https://example.test/pr/1#discussion_r77' })], context([]));
  assert.equal(r.disposition, 'already-raised');
  assert.equal(r.raised.url, 'https://example.test/pr/1#discussion_r77');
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
  assert.equal(classify([finding({ raised_in: 'https://example.test/elsewhere' })], context())[0].raised.open, null, 'unknown thread: unknown state');
});

test('openBlockers: already-raised Blocking findings not known to be resolved', () => {
  const rs = classify([
    finding({ tag: 'Blocking', title: 'open', file_line: 'svc/oauth.go:13' }),
    finding({ tag: 'Blocking', title: 'unknown', raised_in: 'https://example.test/elsewhere' }),
    finding({ tag: 'Non-blocking', title: 'not a blocker', file_line: 'svc/oauth.go:13' }),
    finding({ tag: 'Blocking', title: 'posted' }),
  ], context());
  assert.deepEqual(openBlockers(rs).map((r) => r.title), ['open', 'unknown']);
  const resolved = classify([finding({ tag: 'Blocking', file_line: 'svc/oauth.go:13' })], context([thread({ state: 'resolved' })]));
  assert.deepEqual(openBlockers(resolved), []);
});

const raisedBlocker = { tag: 'Blocking', title: 'the list misses a file', file_line: 'svc/oauth.go:13', blast: 'test fails once merged', rows: [3], claims: ['c1'] };

test('check: APPROVE over a blocker still open in someone else\'s thread fails the audience gate', () => {
  const dir = runWith({ findings: [okFinding, raisedBlocker], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.', threads: [thread()] });
  const r = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /audience: the verdict approves over "the list misses a file", a Blocking finding still open in https:\/\/example\.test\/pr\/1#discussion_r9; cap it at COMMENT/);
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
