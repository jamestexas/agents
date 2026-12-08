// check.mjs gate 6 (taxonomy) and the closed sets it checks. Fixtures are
// synthetic, built from fixtures/good.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIMENSIONS, diffStat } from '../scripts/taxonomy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const check = path.join(here, '..', 'scripts', 'check.mjs');

function runWith({ dimension, dims, shape } = {}) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-tax-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  const f = path.join(dir, 'work', 'findings.json');
  if (dimension !== undefined) fs.writeFileSync(f, JSON.stringify(JSON.parse(fs.readFileSync(f, 'utf8')).map((x) => ({ ...x, dimension }))));
  if (dims !== undefined) fs.writeFileSync(path.join(dir, 'work', 'dimensions.json'), JSON.stringify(dims));
  if (shape !== undefined) fs.writeFileSync(path.join(dir, 'work', 'shape.json'), JSON.stringify({ shape }));
  return spawnSync('node', [check, dir], { encoding: 'utf8' }).stdout;
}
const sweep = (over = {}) => DIMENSIONS.map((d) => ({ dimension: d, result: 'CLEAR', evidence: 'ledger row 1', ...(over[d] ?? {}) }));

test('a run with none of the taxonomy files has no taxonomy line', () => {
  assert.doesNotMatch(runWith(), /taxonomy/);
});

test('valid values pass', () => {
  const out = runWith({ dimension: 'correctness', dims: sweep({ correctness: { result: 'FINDING' } }), shape: 'fix' });
  assert.match(out, /taxonomy: 1 finding dimension\(s\), 8 dimensions swept, shape fix — ok/);
});

test('a value outside its set fails, naming it', () => {
  assert.match(runWith({ dimension: 'style' }), /dimension "style", not one of/);
  assert.match(runWith({ shape: 'bugfix' }), /shape "bugfix", not one of/);
  assert.match(runWith({ dims: sweep({ security: { result: 'MAYBE' } }) }), /security: result "MAYBE"/);
});

test('the sweep names every dimension once, each with evidence, none a finding carries as CLEAR', () => {
  assert.match(runWith({ dims: sweep().slice(1) }), /does not sweep correctness/);
  assert.match(runWith({ dims: [...sweep(), sweep()[0]] }), /unknown or repeated correctness/);
  assert.match(runWith({ dims: sweep({ testing: { evidence: ' ' } }) }), /testing: CLEAR with no evidence line/);
  assert.match(runWith({ dimension: 'security', dims: sweep() }), /calls security CLEAR, but a finding carries it/);
});

test('diffStat counts files and changed lines, not headers', () => {
  assert.deepEqual(diffStat('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/y b/y\n--- /dev/null\n+++ b/y\n@@ -0,0 +1 @@\n+c\n'), { files: 2, additions: 2, deletions: 1 });
});
