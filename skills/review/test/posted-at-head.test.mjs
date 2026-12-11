// posted-at-head: GitHub is the record of what was posted, whichever way it
// was posted. One check, shared by post.mjs and the HUD's preview.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, postedAtHead } from '../scripts/posted-at-head.mjs';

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
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 3, head: HEAD, viewer: 'me' }));
  const calls = [];
  const runGh = (args) => {
    calls.push(args);
    return { status: 0, stdout: JSON.stringify([[{ user: { login: 'me' }, state: 'APPROVED', commit_id: HEAD, submitted_at: 't', html_url: 'u' }]]), stderr: '' };
  };
  assert.deepEqual(check(run, { runGh }), { ok: true, posted: { url: 'u', state: 'APPROVED', at: 't' } });
  assert.deepEqual(calls[0].slice(-1), ['repos/o/r/pulls/3/reviews?per_page=100']);
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 3, head: HEAD, viewer: 'me', pinned: HEAD }));
  assert.equal(check(run, { runGh }).ok, false);
  const failing = () => ({ status: 1, stdout: '', stderr: 'HTTP 404' });
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 3, head: HEAD, viewer: 'me' }));
  assert.match(check(run, { runGh: failing }).reason, /could not read the reviews: HTTP 404/);
});
