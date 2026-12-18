// posted-at-head: GitHub is the record of what was posted, whichever way it
// was posted. One check, shared by post.mjs and the HUD's preview.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, main, postedAtHead } from '../scripts/posted-at-head.mjs';

const HEAD = 'a'.repeat(40);

test('postedAtHead: my latest submitted review at the head, in either shape GitHub returns', () => {
  const rest = [
    { user: { login: 'me' }, state: 'COMMENTED', commit_id: HEAD, submitted_at: '2026-01-01T00:00:00Z', html_url: 'u1' },
    { user: { login: 'me' }, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-01-02T00:00:00Z', html_url: 'u2' },
  ];
  assert.deepEqual(postedAtHead(rest, 'me', HEAD), { url: 'u2', state: 'APPROVED', at: '2026-01-02T00:00:00Z' });
  const view = [{ author: { login: 'me' }, state: 'CHANGES_REQUESTED', commit: { oid: HEAD }, submittedAt: '2026-01-03T00:00:00Z' }];
  assert.deepEqual(postedAtHead(view, 'me', HEAD), { url: null, state: 'CHANGES_REQUESTED', at: '2026-01-03T00:00:00Z' });
});

test('postedAtHead: an older head, someone else, or a pending draft is not posted', () => {
  assert.equal(postedAtHead([{ user: { login: 'me' }, state: 'APPROVED', commit_id: 'older' }], 'me', HEAD), null);
  assert.equal(postedAtHead([{ user: { login: 'other' }, state: 'APPROVED', commit_id: HEAD }], 'me', HEAD), null);
  assert.equal(postedAtHead([{ user: { login: 'me' }, state: 'PENDING', commit_id: HEAD }], 'me', HEAD), null);
  assert.equal(postedAtHead(undefined, 'me', HEAD), null);
});

test('check: reads the run and GitHub; a pinned replay is never posted', () => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'pah-'));
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 3, head: HEAD, viewer: 'me', started: '2026-01-01T00:00:00Z' }));
  const calls = [];
  const runGh = (args) => {
    calls.push(args);
    return { status: 0, stdout: JSON.stringify([[{ user: { login: 'me' }, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-01-02T00:00:00Z', html_url: 'u' }]]), stderr: '' };
  };
  assert.deepEqual(check(run, { runGh }), { ok: true, posted: { url: 'u', state: 'APPROVED', at: '2026-01-02T00:00:00Z' }, earlier: null, start: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(calls[0].slice(-1), ['repos/o/r/pulls/3/reviews?per_page=100']);
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 3, head: HEAD, viewer: 'me', pinned: HEAD }));
  assert.equal(check(run, { runGh }).ok, false);
  const failing = () => ({ status: 1, stdout: '', stderr: 'HTTP 404' });
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 3, head: HEAD, viewer: 'me' }));
  assert.match(check(run, { runGh: failing }).reason, /could not read the reviews: HTTP 404/);
});

// A fresh run at an unchanged head (--fresh, an escalated follow-up) shares
// its head with every earlier review of it. Only a review submitted after
// the run started can be this run's post; an earlier one is the operator's
// answer to an earlier run.
const STARTED = '2026-03-10T12:00:00.000Z';
const OLD = { user: { login: 'me' }, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-03-07T09:00:00Z', html_url: 'u-old' };
const NEW = { user: { login: 'me' }, state: 'COMMENTED', commit_id: HEAD, submitted_at: '2026-03-10T12:15:00Z', html_url: 'u-new' };
const ghWith = (reviews) => () => ({ status: 0, stdout: JSON.stringify([reviews]), stderr: '' });
const runWith = (state) => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'pah-cut-'));
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 3, head: HEAD, viewer: 'me', phase: 'rendered', posted: null, ...state }));
  return run;
};

test('postedAtHead: with a cutoff, only a review submitted at or after it counts', () => {
  assert.equal(postedAtHead([OLD], 'me', HEAD, { after: STARTED }), null);
  assert.deepEqual(postedAtHead([OLD, NEW], 'me', HEAD, { after: STARTED }), { url: 'u-new', state: 'COMMENTED', at: NEW.submitted_at });
  assert.equal(postedAtHead([{ ...NEW, submitted_at: null }], 'me', HEAD, { after: STARTED }), null, 'a review with no time cannot be placed after the start');
});

test('check: a review at the head from before the run started is not this run\'s post', () => {
  const r = check(runWith({ started: STARTED }), { runGh: ghWith([OLD]) });
  assert.equal(r.ok, true);
  assert.equal(r.posted, null);
  assert.equal(r.earlier.url, 'u-old', 'the earlier review is reported, not adopted');
});

test('check: a review submitted after the run started is this run\'s post', () => {
  const r = check(runWith({ started: STARTED }), { runGh: ghWith([OLD, NEW]) });
  assert.deepEqual(r.posted, { url: 'u-new', state: 'COMMENTED', at: NEW.submitted_at });
});

test('check: a run with no parsable start adopts nothing from GitHub, and says why', () => {
  for (const started of [undefined, null, 'not a date']) {
    const r = check(runWith({ started }), { runGh: ghWith([OLD, NEW]) });
    assert.equal(r.ok, true);
    assert.equal(r.posted, null, `started=${started}`);
    assert.equal(r.start, null);
    assert.equal(r.earlier.url, 'u-new', 'the review it could not place is reported');
  }
});

test('check anyAtHead: the loop\'s question, any review of yours at the head, ignores the start', () => {
  const r = check(runWith({ started: STARTED }), { runGh: ghWith([OLD]), anyAtHead: true });
  assert.equal(r.posted.url, 'u-old');
});

test('--record: an earlier same-head review is never written onto a fresh run; a later one is', () => {
  const recorded = [];
  const record = (...a) => recorded.push(a);
  const quiet = { log: () => {}, error: () => {} };
  const fresh = runWith({ started: STARTED });
  assert.equal(main([fresh, '--record'], { runGh: ghWith([OLD]), record, ...quiet }), 0);
  assert.deepEqual(recorded, []);
  const unknown = runWith({ started: null });
  assert.equal(main([unknown, '--record'], { runGh: ghWith([OLD]), record, ...quiet }), 0);
  assert.deepEqual(recorded, [], 'no start: nothing adopted');
  const handPosted = runWith({ started: STARTED });
  assert.equal(main([handPosted, '--record'], { runGh: ghWith([OLD, NEW]), record, ...quiet }), 0);
  assert.deepEqual(recorded, [[handPosted, 'u-new', 'COMMENTED']]);
});
