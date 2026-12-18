// verdict.mjs: the verdict is computed from the classified findings, and one
// strict parser reads the verdict a summary states.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { expectedVerdict, parseVerdict, verdictLine, checkVerdict, inputsDigest, runInputs, couldBlock } from '../scripts/verdict.mjs';
import { classify } from '../scripts/postable.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'scripts', 'verdict.mjs');

const f = (over = {}) => ({ tag: 'Non-blocking', title: 'a nit', file_line: 'svc/a.go:10', blast: 'one path', rows: [1], claims: ['c1'], ...over });
const thread = (over = {}) => ({ path: 'svc/oauth.go', line: 13, state: 'open', comments: [{ author: 'octo-peer', url: 'https://example.test/o/r/pull/123#discussion_r9', body: 'this list misses a file' }], ...over });
const ctx = (threads = [thread()]) => ({ pr: { author: 'octo-cat' }, threads: { status: 'ok', items: threads } });
const rawBlocker = f({ tag: 'Blocking', title: 'the list misses a file', file_line: 'svc/oauth.go:13', rows: [3] });

// ---- the rule

test('a posted Blocking finding gives REQUEST_CHANGES and names it', () => {
  const e = expectedVerdict({ classified: classify([f(), f({ tag: 'Blocking', title: 'parse before verify', rows: [2] })], ctx([])) });
  assert.equal(e.verdict, 'REQUEST_CHANGES');
  assert.deepEqual(e.blockers.map((b) => b.title), ['parse before verify']);
  assert.match(e.reasons.join('\n'), /"parse before verify".*posted Blocking finding/);
});

test('no posted Blocking, no open raised blocker, no Question that could block: APPROVE', () => {
  const e = expectedVerdict({ classified: classify([f(), f({ tag: 'Question', could_block: false }), f({ tag: 'Observation' })], ctx([])) });
  assert.equal(e.verdict, 'APPROVE');
  assert.deepEqual(e.blockers, []);
  assert.deepEqual(e.open_raised, []);
});

test('an empty findings list approves', () => {
  assert.equal(expectedVerdict({ classified: [] }).verdict, 'APPROVE');
});

test('an open already-raised blocker alone gives COMMENT, never REQUEST_CHANGES, and is listed', () => {
  const e = expectedVerdict({ classified: classify([f(), rawBlocker], ctx()) });
  assert.equal(e.verdict, 'COMMENT');
  assert.deepEqual(e.open_raised.map((b) => [b.title, b.url]), [['the list misses a file', 'https://example.test/o/r/pull/123#discussion_r9']]);
  assert.match(e.reasons.join('\n'), /still open in https:\/\/example\.test\/o\/r\/pull\/123#discussion_r9/);
});

test('a resolved already-raised blocker does not hold the verdict', () => {
  assert.equal(expectedVerdict({ classified: classify([rawBlocker], ctx([thread({ state: 'resolved' })])) }).verdict, 'APPROVE');
});

test('a posted blocker outranks an open raised one; both are reported', () => {
  const e = expectedVerdict({ classified: classify([rawBlocker, f({ tag: 'Blocking', title: 'mine', file_line: 'svc/b.go:1' })], ctx()) });
  assert.equal(e.verdict, 'REQUEST_CHANGES');
  assert.equal(e.open_raised.length, 1);
});

test('a posted Question with could_block true gives COMMENT; false approves', () => {
  assert.equal(expectedVerdict({ classified: classify([f({ tag: 'Question', could_block: true })], ctx([])) }).verdict, 'COMMENT');
  assert.equal(expectedVerdict({ classified: classify([f({ tag: 'Question', could_block: false })], ctx([])) }).verdict, 'APPROVE');
});

test('a Question with no recorded could_block counts as one that could block, and the reason says so', () => {
  for (const v of [undefined, 'yes', 1]) {
    const e = expectedVerdict({ classified: classify([f({ tag: 'Question', could_block: v })], ctx([])) });
    assert.equal(e.verdict, 'COMMENT', String(v));
    assert.match(e.reasons.join('\n'), /records no could_block/);
  }
  assert.equal(couldBlock({ could_block: true }), true);
  assert.equal(couldBlock({ could_block: false }), false);
  assert.equal(couldBlock({}), null);
});

test('held-back Questions and reviewer-only findings never decide the verdict', () => {
  const raisedQ = f({ tag: 'Question', could_block: true, file_line: 'svc/oauth.go:13' });
  const reviewerQ = f({ tag: 'Question', could_block: true, audience: 'reviewer' });
  assert.equal(expectedVerdict({ classified: classify([raisedQ, reviewerQ], ctx()) }).verdict, 'APPROVE');
});

test('an unsettled standing objection holds an approval at COMMENT, never REQUEST_CHANGES', () => {
  const e = expectedVerdict({ classified: [], objections: [{ login: 'octo-peer', kind: 'thread', url: 'https://example.test/t' }] });
  assert.equal(e.verdict, 'COMMENT');
  assert.match(e.reasons.join('\n'), /@octo-peer/);
  const rc = expectedVerdict({ classified: classify([f({ tag: 'Blocking' })], ctx([])), objections: [{ login: 'octo-peer', kind: 'thread' }] });
  assert.equal(rc.verdict, 'REQUEST_CHANGES');
});

test('fast runs are PRELIMINARY; prior-only runs are left to their own gate', () => {
  assert.equal(expectedVerdict({ classified: [], mode: 'fast' }).verdict, 'PRELIMINARY');
  const p = expectedVerdict({ classified: [f({ tag: 'Blocking' })], mode: 'prior-only' });
  assert.equal(p.verdict, null);
  assert.match(p.reasons.join(), /prior-only/);
});

// ---- the parser

test('parseVerdict: the first recognized token after **Verdict** on its line', () => {
  assert.equal(parseVerdict('**TL;DR** x\n\n**Verdict** — REQUEST_CHANGES. Turned on row 1.\n'), 'REQUEST_CHANGES');
  assert.equal(parseVerdict('**Verdict** APPROVE'), 'APPROVE');
  assert.equal(parseVerdict('**Verdict**: COMMENT, not APPROVE'), 'COMMENT');
  assert.equal(parseVerdict('**Verdict** PRELIMINARY — 1 early signal'), 'PRELIMINARY');
  assert.equal(parseVerdict('**TL;DR** APPROVE-worthy\n**Verdict** — COMMENT'), 'COMMENT', 'tokens before the marker do not count');
});

test('parseVerdict: strict tokens only; nothing recognized is null', () => {
  assert.equal(parseVerdict('**Verdict** — approve'), null, 'lowercase is not the token');
  assert.equal(parseVerdict('**Verdict** — REQUEST CHANGES'), null);
  assert.equal(parseVerdict('**Verdict** — COMMENTS'), null);
  assert.equal(parseVerdict('**Verdict** — NOT_APPROVE'), null);
  assert.equal(parseVerdict('**Verdict**\n\nAPPROVE'), null, 'the token is on the verdict line');
  assert.equal(parseVerdict('no verdict here'), null);
  assert.equal(parseVerdict(null), null);
});

test('verdictLine: the first line carrying **Verdict**', () => {
  assert.equal(verdictLine('a\n**Verdict** — COMMENT. row 2\n**Verdict** APPROVE'), '**Verdict** — COMMENT. row 2');
  assert.equal(verdictLine('nothing'), null);
});

// ---- the check

test('checkVerdict: a posted Blocking finding under an APPROVE summary fails, naming the reason', () => {
  const r = checkVerdict({ summary: '**Verdict** — APPROVE. Turned on row 1.', classified: classify([f({ tag: 'Blocking', title: 'parse before verify' })], ctx([])) });
  assert.equal(r.ok, false);
  assert.equal(r.actual, 'APPROVE');
  assert.equal(r.expected.verdict, 'REQUEST_CHANGES');
  assert.match(r.problems.join('\n'), /summary\.md says APPROVE, but the findings give REQUEST_CHANGES.*"parse before verify"/);
});

test('checkVerdict: REQUEST_CHANGES with no posted Blocking finding fails', () => {
  const r = checkVerdict({ summary: '**Verdict** — REQUEST_CHANGES. Turned on row 1.', classified: classify([f()], ctx([])) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /no posted finding is Blocking/);
});

test('checkVerdict: only an open already-raised blocker: APPROVE and REQUEST_CHANGES fail, COMMENT with a reference passes', () => {
  const classified = classify([f(), rawBlocker], ctx());
  const approve = checkVerdict({ summary: '**Verdict** — APPROVE. Turned on row 1.', classified });
  assert.equal(approve.ok, false);
  const rc = checkVerdict({ summary: '**Verdict** — REQUEST_CHANGES. Turned on row 3.', classified });
  assert.equal(rc.ok, false);
  assert.match(rc.problems.join('\n'), /already-raised blocker never justifies REQUEST_CHANGES/);
  const byRow = checkVerdict({ summary: '**Verdict** — COMMENT. Turned on row 3, raised in its thread.', classified });
  assert.equal(byRow.ok, true, byRow.problems.join('\n'));
  const byUrl = checkVerdict({ summary: '**Verdict** — COMMENT, held by https://example.test/o/r/pull/123#discussion_r9.', classified });
  assert.equal(byUrl.ok, true, byUrl.problems.join('\n'));
  const bare = checkVerdict({ summary: '**Verdict** — COMMENT. Turned on row 1.', classified });
  assert.equal(bare.ok, false);
  assert.match(bare.problems.join('\n'), /does not reference "the list misses a file".*row 3.*discussion_r9/);
});

test('checkVerdict: a summary with no recognizable verdict fails and says what was expected', () => {
  const r = checkVerdict({ summary: '**Verdict** — looks fine', classified: [] });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /no verdict.*expected APPROVE/);
  const missing = checkVerdict({ summary: null, classified: [] });
  assert.equal(missing.ok, false);
});

// ---- the digest and the run reader

const runDir = ({ findings, threads = [], post, viewer = 'octo-me', reviews = [] }) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-verdict-')), 'run');
  fs.mkdirSync(path.join(dir, 'work'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'work', 'findings.json'), JSON.stringify(findings));
  fs.writeFileSync(path.join(dir, 'evidence', 'pr', 'context.json'), JSON.stringify({ ...ctx(threads), reviews: { status: 'ok', items: reviews } }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ mode: 'default', viewer }));
  if (post !== undefined) fs.writeFileSync(path.join(dir, 'work', 'post.md'), post);
  return dir;
};

test('inputsDigest changes with the findings and with the thread state, not with unrelated context', () => {
  const a = inputsDigest({ findingsText: '[]', context: ctx() });
  assert.match(a, /^sha256:[0-9a-f]{64}$/);
  assert.equal(inputsDigest({ findingsText: '[]', context: { ...ctx(), title: 'other' } }), a);
  assert.notEqual(inputsDigest({ findingsText: '[ ]', context: ctx() }), a);
  assert.notEqual(inputsDigest({ findingsText: '[]', context: ctx([thread({ state: 'resolved' })]) }), a);
  assert.notEqual(inputsDigest({ findingsText: null, context: ctx() }), a);
});

test('runInputs: classifies the run and counts objections no settlement record settles', () => {
  const objecting = [{ path: 'svc/x.go', line: 1, state: 'open', resolved: false, comments: [{ author: 'octo-peer', url: 'https://example.test/t1' }] }];
  const unsettled = runInputs(runDir({ findings: [f()], threads: objecting, post: 'Looks good.' }));
  assert.equal(unsettled.classified.length, 1);
  assert.deepEqual(unsettled.objections.map((o) => o.login), ['octo-peer']);
  assert.equal(expectedVerdict(unsettled).verdict, 'COMMENT');
  // A hand-written Settles line no longer counts: only a settlement record
  // whose evidence belongs to the objection settles it, as at stage.
  const lineOnly = runInputs(runDir({ findings: [f()], threads: objecting, post: 'Looks good.\nSettles @octo-peer: the file is in the list now' }));
  assert.deepEqual(lineOnly.objections.map((o) => o.login), ['octo-peer']);
  const replied = [{ ...objecting[0], comments: [...objecting[0].comments, { author: 'octo-author', url: 'https://example.test/t1r', body: 'added it' }] }];
  const dir = runDir({ findings: [f()], threads: replied, post: 'Looks good.' });
  fs.writeFileSync(path.join(dir, 'work', 'settlements.json'), JSON.stringify([{ login: 'octo-peer', objection_id: 'https://example.test/t1', evidence: { kind: 'thread', ref: 'https://example.test/t1r' } }]));
  const settled = runInputs(dir);
  assert.deepEqual(settled.objections, []);
  assert.equal(expectedVerdict(settled).verdict, 'APPROVE');
  assert.match(settled.inputs_digest, /^sha256:/);
});

test('verdict.mjs <run> prints the expected verdict as JSON', () => {
  const r = spawnSync(process.execPath, [cli, runDir({ findings: [f({ tag: 'Blocking', title: 'x' })] })], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.verdict, 'REQUEST_CHANGES');
  assert.match(doc.inputs_digest, /^sha256:/);
});
