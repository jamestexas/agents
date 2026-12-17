// objections.mjs: the one definition of another reviewer's standing objection,
// and the evidence document phase 1 keeps. Synthetic logins only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evidenceDoc, fromLiveThreads, refusals, settledIn, standingObjections } from '../scripts/objections.mjs';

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
