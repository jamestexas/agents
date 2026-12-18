import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { buildPassthrough, parseCandidates } from '../scripts/passthrough.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'scripts', 'passthrough.mjs');
const check = path.join(here, '..', 'scripts', 'check.mjs');

// A copy of a fixture with the files a pass-through writes taken away, so the
// test proves the generated ones are what check.mjs reads.
const strip = (fixture, extra = []) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-pt-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', fixture), dir, { recursive: true });
  for (const f of ['triage.md', 'findings.json', 'refutations.md', ...extra]) fs.rmSync(path.join(dir, 'work', f), { force: true });
  return dir;
};
const pt = (dir, kind) => spawnSync('node', [cli, dir, kind], { encoding: 'utf8' });
const checkRun = (dir) => spawnSync('node', [check, dir], { encoding: 'utf8' });
// The fixture's summary states its own verdict; the gate computes one from the
// generated findings, so give the summary the verdict those findings yield.
const setVerdict = (dir, v) => {
  const f = path.join(dir, 'work', 'summary.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^\*\*Verdict\*\*.*$/m, `**Verdict** ${v}`));
};
const readJSON = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, 'work', f), 'utf8'));

test('light pass-through passes check.mjs, and every finding is a Question', () => {
  const dir = strip('good');
  const r = pt(dir, 'light');
  assert.equal(r.status, 0, r.stderr);
  setVerdict(dir, 'COMMENT — three unassessed questions (light).');
  const c = checkRun(dir);
  assert.equal(c.status, 0, c.stdout);
  assert.match(c.stdout, /triage: 3 in, 3 out — ok/);
  assert.match(c.stdout, /blocking: 0 finding\(s\), evidence-backed — ok/);
  const findings = readJSON(dir, 'findings.json');
  assert.equal(findings.length, 3);
  assert.ok(findings.every((f) => f.tag === 'Question'), JSON.stringify(findings));
  assert.deepEqual(findings[0], { tag: 'Question', title: 'parse before signature check', file_line: '?', blast: 'not assessed (light)', could_block: true, rows: [1], claims: ['c1', 'c2'] });
  assert.deepEqual(findings.map((f) => f.rows[0]), [1, 3, 3]);
  const triage = fs.readFileSync(path.join(dir, 'work', 'triage.md'), 'utf8');
  assert.match(triage, /^## Triage — 3 candidates in, 3 dispositions out$/m);
  assert.match(triage, /^\| 2 \| helper could be generic \| question \(light\) \| row 3 \|$/m);
  assert.match(triage, /^\*\*Confirmed: 3\. Dropped: 0\. Already raised: 0\. Already addressed: 0\. Revised: 0\.\*\*$/m);
});

test('fast pass-through passes every gate and is refused only as PRELIMINARY', () => {
  const dir = strip('fast-run', ['summary.md']);
  const r = pt(dir, 'fast');
  assert.equal(r.status, 0, r.stderr);
  const summary = fs.readFileSync(path.join(dir, 'work', 'summary.md'), 'utf8');
  assert.match(summary, /^\*\*Verdict\*\* PRELIMINARY — 1 early signal, 3 candidates unrefuted$/m);
  assert.match(summary, /refute and triage did not run/);
  const c = checkRun(dir);
  assert.equal(c.status, 1);
  assert.match(c.stdout, /ledger: .* — ok/);
  assert.match(c.stdout, /triage: 3 in, 3 out — ok/);
  assert.match(c.stdout, /blocking: 0 finding\(s\), evidence-backed — ok/);
  assert.match(c.stdout, /^fast: PRELIMINARY — not postable$/m);
  // the PRELIMINARY line is the only refusal
  const failing = c.stdout.split('\n').filter((l) => l && !/ — ok$/.test(l));
  assert.deepEqual(failing, ['fast: PRELIMINARY — not postable']);
  const findings = readJSON(dir, 'findings.json');
  assert.ok(findings.every((f) => f.tag === 'Question' && f.blast === 'not assessed (fast)'));
  assert.match(fs.readFileSync(path.join(dir, 'work', 'triage.md'), 'utf8'), /\| question \(fast\) \|/);
});

test('zero candidates: the empty triage and findings pass the gates', () => {
  const dir = strip('good');
  fs.writeFileSync(path.join(dir, 'work', 'candidates.md'), '');
  const r = pt(dir, 'zero');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readJSON(dir, 'findings.json'), []);
  assert.match(fs.readFileSync(path.join(dir, 'work', 'triage.md'), 'utf8'), /0 candidates in, 0 dispositions out/);
  setVerdict(dir, 'APPROVE — nothing survived to triage.');
  const c = checkRun(dir);
  assert.equal(c.status, 0, c.stdout);
  assert.match(c.stdout, /triage: 0 in, 0 out — ok/);
});

test('zero is refused when there are candidates; a mode pass-through is refused on a run of another mode', () => {
  const dir = strip('good');
  const z = pt(dir, 'zero');
  assert.equal(z.status, 1);
  assert.match(z.stderr, /3 candidate\(s\)/);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ mode: 'default' }));
  const l = pt(dir, 'light');
  assert.equal(l.status, 1);
  assert.match(l.stderr, /mode default/);
  assert.equal(fs.existsSync(path.join(dir, 'work', 'triage.md')), false, 'nothing written on refusal');
});

test('a light finding takes file:line from its row decision, escapes pipes, and never becomes Blocking', () => {
  const ledger = [
    '| # | Question | Settled by | Decision |', '|---|---|---|---|',
    '| 1 | q | s | No — `pkg/handler.go:88` parses first. [Blocking] → candidate: parse \\| verify order |',
  ].join('\n');
  const out = buildPassthrough('light', {
    candidatesText: '- row 1: parse | verify order\n',
    ledgerText: ledger,
    claimsText: '{"id":"r1","class":"RAN","row":1}\n{"id":"x","class":"READ","row":2}\n',
  });
  const f = JSON.parse(out['work/findings.json']);
  assert.deepEqual(f, [{ tag: 'Question', title: 'parse | verify order', file_line: 'pkg/handler.go:88', blast: 'not assessed (light)', could_block: true, rows: [1], claims: ['r1'] }]);
  assert.match(out['work/triage.md'], /\| 1 \| parse \\\| verify order \| question \(light\) \| row 1 \|/);
  assert.equal(out['work/summary.md'], undefined);
});

test('parseCandidates reads merge-decisions lines and names any it cannot read', () => {
  assert.deepEqual(parseCandidates('- row 2: a\n\n- row 10: b c\n'), [{ row: 2, text: 'a' }, { row: 10, text: 'b c' }]);
  assert.throws(() => parseCandidates('- row 2: a\nfree text\n'), /line 2/);
});
