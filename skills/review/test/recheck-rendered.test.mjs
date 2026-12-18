import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'scripts', 'recheck-rendered.mjs');

// A runs root holding copies of fixtures/good, each under its own PR folder
// (the HUD layout: projects/<p>/prs/PR-N/raw/), with the given state.json.
// `stale` adds a checks probe and a post.md citing a review-gated check on a
// non-approving verdict, which today's check.mjs refuses.
const makeRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rv-recheck-'));
const addRun = (root, n, state, { stale = false } = {}) => {
  const dir = path.join(root, 'projects', 'p', 'prs', `PR-${n}`, 'raw');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ pr: `o/r#${n}`, ...state }, null, 2) + '\n');
  if (stale) {
    fs.mkdirSync(path.join(dir, 'evidence', 'probes', 'core'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'evidence', 'probes', 'core', 'pr-checks.out'), JSON.stringify([{ name: 'codeowners-gate', state: 'FAILURE' }]));
    const s = path.join(dir, 'work', 'summary.md');
    fs.writeFileSync(s, fs.readFileSync(s, 'utf8').replace(/^\*\*Verdict\*\*.*$/m, '**Verdict** — REQUEST_CHANGES. `codeowners-gate` is red. Turned on ledger row 1.'));
  }
  return dir;
};
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const recheck = (root) => spawnSync('node', [script, '--root', root], { encoding: 'utf8', env: { ...process.env, HUD_ROOT: root } });

test('recheck-rendered: a rendered run the current check.mjs refuses gets check_stale with its failing lines', () => {
  const root = makeRoot();
  const dir = addRun(root, 1, { phase: 'rendered' }, { stale: true });
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  const s = state(dir);
  assert.ok(s.check_stale, JSON.stringify(s));
  assert.match(s.check_stale.at, /^\d{4}-\d\d-\d\dT/);
  assert.ok(s.check_stale.lines.some((l) => /^checks: the verdict line names codeowners-gate/.test(l)), s.check_stale.lines.join('\n'));
  assert.ok(s.check_stale.lines.every((l) => !/— ok$/.test(l)));
  assert.equal(s.phase, 'rendered');
  assert.match(r.stdout, /o\/r#1/);
  assert.match(r.stdout, /1 rendered run\(s\), 1 stale/);
});

test('recheck-rendered: a rendered run that passes gets no check_stale, and a stale mark is cleared', () => {
  const root = makeRoot();
  const fresh = addRun(root, 2, { phase: 'rendered' });
  const cleared = addRun(root, 3, { phase: 'rendered', check_stale: { at: '2026-01-01T00:00:00Z', lines: ['checks: old'] } });
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal('check_stale' in state(fresh), false);
  assert.equal('check_stale' in state(cleared), false);
  assert.match(r.stdout, /2 rendered run\(s\), 0 stale/);
});

test('recheck-rendered: a posted run is skipped, even one the gates would refuse', () => {
  const root = makeRoot();
  const dir = addRun(root, 4, { phase: 'posted', posted: { url: 'u', state: 'COMMENTED', at: 't' } }, { stale: true });
  const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before);
  assert.match(r.stdout, /0 rendered run\(s\), 0 stale/);
});

test('recheck-rendered: fast and pinned runs are never postable, so they are skipped', () => {
  const root = makeRoot();
  const fast = addRun(root, 5, { phase: 'rendered', mode: 'fast' }, { stale: true });
  const pinned = addRun(root, 6, { phase: 'rendered', pinned: 'a'.repeat(40) }, { stale: true });
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal('check_stale' in state(fast), false);
  assert.equal('check_stale' in state(pinned), false);
});
