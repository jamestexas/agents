import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { resolveMode, readEvidence } from '../scripts/mode.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'scripts', 'mode.mjs');
const packs = (...names) => ({ files: [], all: [], matched: names.map((name) => ({ name })) });
const ev = (files, extra = {}) => ({ packs: packs(), files, packFiles: files, rereview: false, ...extra });
const three = ['README.md', 'web/app.ts', 'scripts/run.py'];

test('three files, none .go or .tf, select light by auto-light', () => {
  const r = resolveMode({ flags: [], evidence: ev(three) });
  assert.equal(r.mode, 'light');
  assert.equal(r.auto, true);
  assert.match(r.reason, /auto-light: 3 file\(s\) in the PR, none \.go or \.tf/);
});

test('--default overrides auto-light without going deep', () => {
  const r = resolveMode({ flags: ['--default'], evidence: ev(three) });
  assert.equal(r.mode, 'default');
  assert.equal(r.auto, false);
  assert.match(r.reason, /--default/);
});

test('--deep wins over auto-light', () => {
  assert.equal(resolveMode({ flags: ['--deep'], evidence: ev(three) }).mode, 'deep');
});

test('four files is past the auto-light file limit', () => {
  const r = resolveMode({ flags: [], evidence: ev([...three, 'a.rb']) });
  assert.equal(r.mode, 'default');
  assert.equal(r.auto, false);
  assert.match(r.reason, /4 file\(s\)/);
});

test('one .go or .tf file among three turns auto-light off', () => {
  for (const f of ['pkg/x.go', 'infra/main.tf']) {
    const r = resolveMode({ flags: [], evidence: ev(['README.md', f]) });
    assert.equal(r.mode, 'default', f);
    assert.match(r.reason, new RegExp(f.replace('.', '\\.')));
  }
});

test('packs.json matching only docs-only selects light at any file count', () => {
  const files = Array.from({ length: 12 }, (_, i) => `docs/p${i}.md`);
  const r = resolveMode({ flags: [], evidence: ev(files, { packs: packs('docs-only') }) });
  assert.equal(r.mode, 'light');
  assert.equal(r.auto, true);
  assert.match(r.reason, /only docs-only/);
  // docs-only beside another pack is not "only docs-only": the file test decides
  const mixed = resolveMode({ flags: [], evidence: ev(files, { packs: packs('docs-only', 'ci') }) });
  assert.equal(mixed.mode, 'default');
});

test('an explicit --light or --fast is taken as given', () => {
  const big = ev(Array.from({ length: 40 }, (_, i) => `x${i}.go`));
  assert.deepEqual(resolveMode({ flags: ['--light'], evidence: big }).mode, 'light');
  assert.deepEqual(resolveMode({ flags: ['fast'], evidence: big }).mode, 'fast');
  assert.equal(resolveMode({ flags: ['--light'], evidence: big }).auto, false);
});

test('two mode flags are refused, not resolved by a hidden precedence', () => {
  assert.throws(() => resolveMode({ flags: ['--light', '--deep'], evidence: ev(three) }), /one of --fast, --light, --default, --deep/);
  assert.throws(() => resolveMode({ flags: ['--loud'], evidence: ev(three) }), /unknown mode flag --loud/);
});

test('a re-review tests the files since the last review, not the whole PR', () => {
  const whole = Array.from({ length: 9 }, (_, i) => `pkg/f${i}.go`);
  const r = resolveMode({ flags: [], evidence: { packs: packs(), files: whole, packFiles: ['CHANGELOG.md'], rereview: true } });
  assert.equal(r.mode, 'light');
  assert.match(r.reason, /since the last review/);
});

test('missing file evidence never selects light', () => {
  const r = resolveMode({ flags: [], evidence: { packs: null, files: null, packFiles: null, rereview: false } });
  assert.equal(r.mode, 'default');
  assert.match(r.reason, /git\/files missing/);
});

test('readEvidence and the CLI read a run directory', () => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-mode-'));
  fs.mkdirSync(path.join(run, 'evidence', 'git'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'git', 'files'), 'pkg/a.go\npkg/b.go\npkg/c.go\npkg/d.go\n');
  fs.writeFileSync(path.join(run, 'evidence', 'git', 'pack-files'), 'docs/guide.md\n');
  fs.writeFileSync(path.join(run, 'evidence', 'packs.json'), JSON.stringify(packs('docs-only')));
  fs.writeFileSync(path.join(run, 'evidence', 'manifest.json'), JSON.stringify({ probes: [{ name: 'core/since-last-review', status: 'RAN' }] }));
  const e = readEvidence(run);
  assert.deepEqual(e.files, ['pkg/a.go', 'pkg/b.go', 'pkg/c.go', 'pkg/d.go']);
  assert.deepEqual(e.packFiles, ['docs/guide.md']);
  assert.equal(e.rereview, true);
  const out = spawnSync('node', [cli, run], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).mode, 'light');
  const forced = spawnSync('node', [cli, run, '--default'], { encoding: 'utf8' });
  assert.equal(JSON.parse(forced.stdout).mode, 'default');
  const bad = spawnSync('node', [cli, run, '--light', '--fast'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /one of/);
});
