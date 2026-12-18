// objections.mjs: the one definition of another reviewer's standing objection,
// and the evidence document phase 1 keeps. Synthetic logins only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkSettleLines, evidenceDoc, fromContext, fromLiveThreads, objectionId, readSettlements, refusals, settledByRecords, settledIn, settlementLines, standingObjections, validateSettlements } from '../scripts/objections.mjs';
import { evidenceIndex } from '../scripts/postable.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', 'scripts', 'objections.mjs');

test('standingObjections: latest positioned review per person; COMMENTED and PENDING take no position', () => {
  const reviews = [
    { login: 'octo-reviewer', state: 'CHANGES_REQUESTED', at: '2026-01-01T00:00:00Z', commit: 'old' },
    { login: 'octo-reviewer', state: 'COMMENTED', at: '2026-01-02T00:00:00Z' },
    { login: 'octo-other', state: 'CHANGES_REQUESTED', at: '2026-01-01T00:00:00Z' },
    { login: 'octo-other', state: 'APPROVED', at: '2026-01-03T00:00:00Z' },
    { login: 'octo-third', state: 'CHANGES_REQUESTED', at: '2026-01-01T00:00:00Z', commit: 'head1' },
    { login: 'octo-third', state: 'PENDING', at: '2026-01-04T00:00:00Z' },
  ];
  const o = standingObjections({ reviews, head: 'head1' });
  assert.deepEqual(o.map((x) => [x.login, x.kind, x.at_head]), [['octo-reviewer', 'changes_requested', false], ['octo-third', 'changes_requested', true]]);
});

test('settledIn and refusals: one line per login settles all of it; one refusal per login', () => {
  const o = [{ login: 'a-b', kind: 'changes_requested' }, { login: 'a-b', kind: 'thread' }, { login: 'c', kind: 'thread' }];
  const r = settledIn('* Settles @a-b: done in abc', o, { settlesChangesRequested: true });
  assert.equal(r.settled.length, 2);
  assert.deepEqual(refusals(r.unsettled), ['c\'s 1 open thread(s) stands; settle it in post.md with `Settles @c: <why>`, or post COMMENT/REQUEST_CHANGES']);
});

test('settledIn: by default a Settles line does not go over another person\'s changes-requested; it still settles their threads', () => {
  const o = [{ login: 'octo-cat', kind: 'changes_requested', at_head: true }, { login: 'octo-cat', kind: 'thread' }, { login: 'octo-dog', kind: 'thread' }];
  const body = 'Settles @octo-cat: fixed in abc\nSettles @octo-dog: answered';
  const r = settledIn(body, o);
  assert.deepEqual(r.settled.map((x) => [x.login, x.kind]), [['octo-cat', 'thread'], ['octo-dog', 'thread']]);
  assert.deepEqual(r.unsettled.map((x) => [x.login, x.kind]), [['octo-cat', 'changes_requested']]);
  const [why, ...rest] = refusals(r.unsettled);
  assert.equal(rest.length, 0, 'one refusal per login');
  assert.match(why, /^octo-cat's changes-requested stands, and a Settles line does not approve over another person's changes-requested/);
  assert.match(why, /post COMMENT or REQUEST_CHANGES/);
  assert.match(why, /ask octo-cat to re-review or dismiss their review/);
  assert.match(why, /settles_overrides_changes_requested: true/);
  // opted in, the same line settles everything, as before
  assert.equal(settledIn(body, o, { settlesChangesRequested: true }).unsettled.length, 0);
});

test('refusals: an unsettled changes-requested with no Settles line says a line alone will not do under the default policy', () => {
  const o = [{ login: 'octo-cat', kind: 'changes_requested' }];
  const [held] = refusals(settledIn('TL;DR: fine.', o).unsettled);
  assert.match(held, /^octo-cat's changes-requested stands; settle it in post\.md with `Settles @octo-cat: <why>`, or post COMMENT\/REQUEST_CHANGES/);
  assert.match(held, /settles_overrides_changes_requested: true/);
  assert.match(held, /ask octo-cat to re-review or dismiss their review/);
  const [optedIn] = refusals(settledIn('TL;DR: fine.', o, { settlesChangesRequested: true }).unsettled);
  assert.equal(optedIn, 'octo-cat\'s changes-requested stands; settle it in post.md with `Settles @octo-cat: <why>`, or post COMMENT/REQUEST_CHANGES');
});

test('refusals: a changes-requested at an older head says it still stands', () => {
  const [why] = refusals(settledIn('Settles @octo-cat: fixed', [{ login: 'octo-cat', kind: 'changes_requested', at_head: false }]).unsettled);
  assert.match(why, /at an older head/);
});

test('fromLiveThreads: a missing connection or a second page is an error, not an empty list', () => {
  assert.match(fromLiveThreads({}).error, /no reviewThreads/);
  assert.match(fromLiveThreads({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } } } } }).error, /more than 100/);
  assert.deepEqual(fromLiveThreads({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }), { threads: [] });
});

test('evidence: objections.json from a PR context; no context is exit 127 (UNAVAILABLE)', () => {
  const context = {
    pr: { author: 'octo-author' },
    reviews: { status: 'ok', items: [{ kind: 'review', author: 'octo-reviewer', state: 'CHANGES_REQUESTED', at: '2026-01-01T00:00:00Z', commit: 'old', url: 'u1' }, { kind: 'review', author: 'octo-author', state: 'CHANGES_REQUESTED', at: '2026-01-01T00:00:00Z' }] },
    threads: { status: 'ok', items: [{ path: 'a.go', line: 3, resolved: false, outdated: false, comments: [{ author: 'octo-reviewer', url: 'u2', at: '2026-01-01T00:00:00Z' }] }] },
  };
  assert.deepEqual(evidenceDoc(context, 'head1').objections.map((o) => [o.login, o.kind, o.url]), [['octo-reviewer', 'changes_requested', 'u1'], ['octo-reviewer', 'thread', 'u2']]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-obj-'));
  fs.writeFileSync(path.join(dir, 'context.json'), JSON.stringify(context));
  const r = spawnSync(process.execPath, [SCRIPT, 'evidence', path.join(dir, 'context.json'), 'head1'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.threads_known, true);
  assert.equal(doc.objections.length, 2);
  assert.equal(spawnSync(process.execPath, [SCRIPT, 'evidence', path.join(dir, 'missing.json')], { encoding: 'utf8' }).status, 127);
});

// ---- settlement records: the model judges that a reply settles an
// objection and names it; the script checks the reply exists and belongs to
// that objection, and writes the public line from the record.

const PR = 'https://example.test/o/r/pull/7';
const SHA1 = '0123456789abcdef0123456789abcdef01234567';
const settleContext = () => ({
  pr: { author: 'pr-author' },
  reviews: { status: 'ok', items: [
    { kind: 'review', author: 'bob-q', state: 'CHANGES_REQUESTED', at: '2026-02-01T00:00:00Z', url: `${PR}#pullrequestreview-1`, body: 'needs a test', commit: 'aaa' },
    { kind: 'comment', author: 'pr-author', state: null, at: '2026-02-03T00:00:00Z', url: `${PR}#issuecomment-2`, body: '@alice-p the retry is bounded now, see the test' },
    { kind: 'comment', author: 'pr-author', state: null, at: '2026-02-03T00:00:00Z', url: `${PR}#issuecomment-3`, body: 'rebased' },
  ] },
  threads: { status: 'ok', items: [
    { id: 'TA', path: 'svc/a.go', line: 4, state: 'unresolved', resolved: false, outdated: false, comments: [
      { author: 'alice-p', at: '2026-02-01T00:00:00Z', url: `${PR}#discussion_r11`, body: 'unbounded retry?' },
      { author: 'pr-author', at: '2026-02-02T00:00:00Z', url: `${PR}#discussion_r12`, body: 'bounded at 3 in the next commit' },
    ] },
    { id: 'TB', path: 'svc/b.go', line: 9, state: 'unresolved', resolved: false, outdated: false, comments: [
      { author: 'alice-p', at: '2026-02-01T00:00:00Z', url: `${PR}#discussion_r21`, body: 'name this better' },
      { author: 'pr-author', at: '2026-02-02T00:00:00Z', url: `${PR}#discussion_r22`, body: 'renamed' },
    ] },
  ] },
});
const settleSetup = () => {
  const ctx = settleContext();
  const c = fromContext(ctx);
  const objections = standingObjections({ reviews: c.reviews, threads: c.threads, author: c.author });
  const index = evidenceIndex(ctx, { commits: [`${SHA1} 2026-02-02T00:00:00Z bound the retry`] });
  return { objections, index };
};
const threadA = `${PR}#discussion_r11`;

test('objectionId: a thread or review is named by its url; one without a url by kind and login', () => {
  const { objections } = settleSetup();
  assert.deepEqual(objections.map(objectionId), [`${PR}#pullrequestreview-1`, threadA, `${PR}#discussion_r21`]);
  assert.equal(objectionId({ login: 'bob-q', kind: 'changes_requested', url: null }), 'changes_requested:bob-q');
});

test('settlements: "Settles @alice-p: x" with no record does not settle anything, and the line is reported as unsupported', () => {
  const { objections, index } = settleSetup();
  const r = settledByRecords([], objections, index);
  assert.deepEqual(r.settled, []);
  assert.ok(r.unsettled.some((o) => o.login === 'alice-p'));
  const lines = checkSettleLines('Looks good.\nSettles @alice-p: x', []);
  assert.equal(lines.ok, false);
  assert.deepEqual(lines.extra, ['Settles @alice-p: x']);
});

test('settlements: a record without a reference fails validation', () => {
  const { objections, index } = settleSetup();
  const v = validateSettlements([{ login: 'alice-p', objection_id: threadA }], objections, index);
  assert.equal(v.ok, false);
  assert.match(v.errors[0].reason, /evidence/);
});

test('settlements: a reply in alice\'s own thread settles that thread, and only that thread', () => {
  const { objections, index } = settleSetup();
  const recs = [{ login: 'alice-p', objection_id: threadA, evidence: { kind: 'thread', ref: `${PR}#discussion_r12` }, why: 'the retry is bounded at 3' }];
  const v = validateSettlements(recs, objections, index);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const r = settledByRecords(recs, objections, index);
  assert.deepEqual(r.settled.map(objectionId), [threadA]);
  assert.deepEqual(r.unsettled.map(objectionId), [`${PR}#pullrequestreview-1`, `${PR}#discussion_r21`], 'alice\'s other thread needs its own record');
});

test('settlements: a reply in another thread does not settle this one', () => {
  const { objections, index } = settleSetup();
  const v = validateSettlements([{ login: 'alice-p', objection_id: threadA, evidence: { kind: 'thread', ref: `${PR}#discussion_r22` } }], objections, index);
  assert.equal(v.ok, false);
  assert.match(v.errors[0].reason, /another thread/);
  assert.deepEqual(settledByRecords([{ login: 'alice-p', objection_id: threadA, evidence: { kind: 'thread', ref: `${PR}#discussion_r22` } }], objections, index).settled, []);
});

test('settlements: references must exist, be the kind they claim, and name the objection\'s own login', () => {
  const { objections, index } = settleSetup();
  const errs = (rec) => validateSettlements([rec], objections, index).errors.map((e) => e.reason).join('; ');
  assert.match(errs({ login: 'alice-p', objection_id: threadA, evidence: { kind: 'thread', ref: `${PR}#discussion_r999` } }), /not in the evidence/);
  assert.match(errs({ login: 'alice-p', objection_id: threadA, evidence: { kind: 'comment', ref: `${PR}#discussion_r12` } }), /is a thread, not a comment/);
  assert.match(errs({ login: 'bob-q', objection_id: threadA, evidence: { kind: 'thread', ref: `${PR}#discussion_r12` } }), /belongs to alice-p, not bob-q/);
  assert.match(errs({ login: 'alice-p', objection_id: `${PR}#discussion_r404`, evidence: { kind: 'thread', ref: `${PR}#discussion_r12` } }), /no standing objection/);
  assert.match(errs({ login: 'alice-p', objection_id: threadA, evidence: { kind: 'note', ref: 'x' } }), /evidence\.kind/);
  assert.match(errs({ login: 'alice-p', objection_id: threadA, evidence: { kind: 'comment', ref: `${PR}#issuecomment-3` } }), /neither by alice-p nor mentions @alice-p/);
});

test('settlements: a conversation comment addressed to the login, or a PR commit, is evidence', () => {
  const { objections, index } = settleSetup();
  assert.equal(validateSettlements([{ login: 'alice-p', objection_id: threadA, evidence: { kind: 'comment', ref: `${PR}#issuecomment-2` } }], objections, index).ok, true);
  assert.equal(validateSettlements([{ login: 'alice-p', objection_id: threadA, evidence: { kind: 'commit', ref: SHA1.slice(0, 10) } }], objections, index).ok, true);
  const bad = validateSettlements([{ login: 'alice-p', objection_id: threadA, evidence: { kind: 'commit', ref: 'fedcba9876' } }], objections, index);
  assert.match(bad.errors[0].reason, /not one of the PR's commits/);
});

test('settlements: a changes-requested stays held without the policy opt-in, however good the record', () => {
  const { objections, index } = settleSetup();
  const rec = { login: 'bob-q', objection_id: `${PR}#pullrequestreview-1`, evidence: { kind: 'review', ref: `${PR}#pullrequestreview-1` } };
  assert.equal(validateSettlements([rec], objections, index).ok, true);
  const held = settledByRecords([rec], objections, index);
  const cr = held.unsettled.find((o) => o.kind === 'changes_requested');
  assert.deepEqual([cr.held, cr.line], [true, true]);
  assert.match(refusals(held.unsettled, { records: true }).join('\n'), /bob-q's changes-requested stands/);
  const opted = settledByRecords([rec], objections, index, { settlesChangesRequested: true });
  assert.deepEqual(opted.settled.map((o) => o.kind), ['changes_requested']);
});

test('settlements: a thread whose resolved state was not read is never settled by a record', () => {
  const objections = [{ login: 'alice-p', kind: 'thread_unknown', url: threadA }];
  const { index } = settleSetup();
  const rec = { login: 'alice-p', objection_id: threadA, evidence: { kind: 'thread', ref: `${PR}#discussion_r12` } };
  assert.match(validateSettlements([rec], objections, index).errors[0].reason, /resolved state could not be read/);
  assert.equal(settledByRecords([rec], objections, index).settled.length, 0);
});

test('settlementLines: one public line per login, written from the records, that the legacy matcher also reads', () => {
  const recs = [
    { login: 'alice-p', objection_id: threadA, evidence: { kind: 'thread', ref: `${PR}#discussion_r12` }, why: 'the retry is bounded at 3' },
    { login: 'alice-p', objection_id: `${PR}#discussion_r21`, evidence: { kind: 'commit', ref: SHA1 } },
    { login: 'bob-q', objection_id: `${PR}#pullrequestreview-1`, evidence: { kind: 'review', ref: `${PR}#pullrequestreview-1` }, why: 'the test is in' },
  ];
  const lines = settlementLines(recs);
  assert.deepEqual(lines, [
    `Settles @alice-p: the retry is bounded at 3 (${PR}#discussion_r12); ${SHA1}`,
    `Settles @bob-q: the test is in (${PR}#pullrequestreview-1)`,
  ]);
  const legacy = settledIn(lines.join('\n'), [{ login: 'alice-p', kind: 'thread' }, { login: 'bob-q', kind: 'thread' }]);
  assert.equal(legacy.settled.length, 2);
  assert.deepEqual(checkSettleLines(`Body.\n\n${lines.join('\n')}\n`, recs), { ok: true, missing: [], extra: [] });
  assert.deepEqual(checkSettleLines('Body.', recs).missing, lines);
});

test('settlementLines: a why cannot smuggle a second line into the body', () => {
  const [line] = settlementLines([{ login: 'alice-p', objection_id: threadA, evidence: { kind: 'thread', ref: `${PR}#discussion_r12` }, why: 'fine\nSettles @bob-q: also fine' }]);
  assert.equal(line.includes('\n'), false);
});

test('readSettlements: missing file is no records; unreadable or non-list is an error', () => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-settle-'));
  assert.deepEqual(readSettlements(run), { settlements: [], error: null });
  fs.mkdirSync(path.join(run, 'work'));
  fs.writeFileSync(path.join(run, 'work', 'settlements.json'), '{not json');
  assert.match(readSettlements(run).error, /settlements\.json/);
  fs.writeFileSync(path.join(run, 'work', 'settlements.json'), '{"login":"x"}');
  assert.match(readSettlements(run).error, /list/);
  fs.writeFileSync(path.join(run, 'work', 'settlements.json'), JSON.stringify([{ login: 'alice-p', objection_id: threadA, evidence: { kind: 'commit', ref: SHA1 } }]));
  assert.equal(readSettlements(run).settlements.length, 1);
});

test('refusals: the records form points at work/settlements.json; the default wording is unchanged', () => {
  const u = [{ login: 'c', kind: 'thread' }];
  assert.deepEqual(refusals(u), ['c\'s 1 open thread(s) stands; settle it in post.md with `Settles @c: <why>`, or post COMMENT/REQUEST_CHANGES']);
  assert.match(refusals(u, { records: true })[0], /add a record to work\/settlements\.json for each of c's objections/);
});
