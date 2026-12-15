// still-waiting: the live check behind `hud loop pending`. A rendered review
// stops waiting once it is posted at its head, the pull request closes, or
// the head moves on; anything it cannot read is "can't tell", never "done".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stillWaiting, HANDLED } from '../scripts/still-waiting.mjs';

const HEAD = 'a'.repeat(40);
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'still-waiting.mjs');

function run(t, state = { repo: 'owner/repo', pr: 123, head: HEAD, viewer: 'me' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'still-waiting-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  return dir;
}

/** A gh that answers `pr view` and the reviews call from the given values. */
function fakeGh({ state = 'OPEN', headRefOid = HEAD, reviews = [], viewFails = false } = {}) {
  const calls = [];
  const runGh = (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'pr') return viewFails ? { status: 1, stdout: '', stderr: 'HTTP 502' } : { status: 0, stdout: JSON.stringify({ state, headRefOid }), stderr: '' };
    return { status: 0, stdout: JSON.stringify([reviews]), stderr: '' };
  };
  return { calls, runGh };
}

test('an open pull request at the run head with nothing posted still waits', (t) => {
  const gh = fakeGh();
  assert.deepEqual(stillWaiting(run(t), { runGh: gh.runGh }), { waiting: true });
  assert.ok(gh.calls[0].startsWith('pr view 123 -R owner/repo'));
});

test('posted by hand at the head ends the wait, in whatever state it was posted', (t) => {
  const gh = fakeGh({ reviews: [{ user: { login: 'me' }, state: 'CHANGES_REQUESTED', commit_id: HEAD, submitted_at: 't', html_url: 'u' }] });
  const r = stillWaiting(run(t), { runGh: gh.runGh });
  assert.equal(r.waiting, false);
  assert.match(r.why, /posted CHANGES_REQUESTED/);
});

test('a closed or merged pull request, or a head that moved, ends the wait without asking for reviews', (t) => {
  for (const [opts, why] of [
    [{ state: 'MERGED' }, /merged/],
    [{ state: 'CLOSED' }, /closed/],
    [{ headRefOid: 'b'.repeat(40) }, /head moved to bbbbbbbb/],
  ]) {
    const gh = fakeGh(opts);
    const r = stillWaiting(run(t), { runGh: gh.runGh });
    assert.equal(r.waiting, false);
    assert.match(r.why, why);
    assert.equal(gh.calls.length, 1, 'no reviews call once the pull request says enough');
  }
});

test('a review posted at an older head, or by someone else, does not end the wait', (t) => {
  const gh = fakeGh({ reviews: [{ user: { login: 'me' }, state: 'APPROVED', commit_id: 'old' }, { user: { login: 'other' }, state: 'APPROVED', commit_id: HEAD }] });
  assert.deepEqual(stillWaiting(run(t), { runGh: gh.runGh }), { waiting: true });
});

test('GitHub unreadable, or a run that names no pull request, cannot tell', (t) => {
  assert.match(stillWaiting(run(t), { runGh: fakeGh({ viewFails: true }).runGh }).error, /HTTP 502/);
  assert.match(stillWaiting(run(t, {}), { runGh: fakeGh().runGh }).error, /names no repo/);
});

test('the CLI exits 1 when it cannot tell, and 2 on bad usage; it writes nothing to the run', (t) => {
  const dir = run(t, {});
  const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  const r = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /names no repo/);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before);
  assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 2);
  assert.equal(HANDLED, 3);
});
