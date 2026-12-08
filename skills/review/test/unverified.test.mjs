// check.mjs gate 3c: a ledger row resting on behavior that was not run here is
// listed under **Unverified**, never presented as checked. Fixtures are
// synthetic, built from fixtures/good.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const check = path.join(here, '..', 'scripts', 'check.mjs');

function runWith(extraClaims, summaryAddition = '') {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-unv-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  const claims = path.join(dir, 'work', 'claims.jsonl');
  fs.appendFileSync(claims, extraClaims.map((c) => JSON.stringify(c)).join('\n') + '\n');
  const summary = path.join(dir, 'work', 'summary.md');
  fs.writeFileSync(summary, fs.readFileSync(summary, 'utf8').replace(/(\*\*Verdict\*\*[^\n]*\n)/, `$1${summaryAddition}`));
  return spawnSync('node', [check, dir], { encoding: 'utf8' }).stdout;
}
const behavior = (id, row, over) => ({ id, class: 'READ', kind: 'behavior', text: 't', source: 'git/diff.patch', row, ...over });

test('a row resting on behavior this machine could not run must be listed as unverified', () => {
  const out = runWith([behavior('u1', 2, { unavailable: 'no MySQL on this machine' })]);
  assert.match(out, /unverified: summary\.md has no \*\*Unverified\*\* section, but row 2 rests on behavior not run here/);
});

test('an "unobservable" that only says the machine lacked something counts as not run here', () => {
  const out = runWith([behavior('u1', 2, { unobservable: 'no MySQL available and all *_MySQL tests skipped' })]);
  assert.match(out, /unverified: .*row 2/);
});

test('a truly unobservable claim, or a row with a RAN behavior claim beside it, needs no listing', () => {
  const out = runWith([
    behavior('u1', 2, { unobservable: 'needs production traffic' }),
    behavior('u2', 1, { unavailable: 'no MySQL' }),
    { ...behavior('u3', 1, {}), class: 'RAN', source: 'probes/go-graph/modmap-impact.out' },
  ]);
  assert.doesNotMatch(out, /unverified/);
});

test('the section must name every such row; naming them passes', () => {
  const claims = [behavior('u1', 2, { unavailable: 'no MySQL' }), behavior('u2', 3, {})];
  assert.match(runWith(claims, '\n**Unverified**\n- row 2: the lock scope — a _MySQL run\n\n'), /does not name row 3/);
  assert.match(runWith(claims, '\n**Unverified**\n- row 2: lock scope — a _MySQL run\n- row 3: retry — a scratch test\n\n'), /unverified: 2 row\(s\) listed as unverified — ok/);
});
