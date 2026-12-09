// A prior-only re-review answers "is my blocker fixed?" and is notify-only:
// check.mjs refuses an APPROVE unless every earlier Blocking finding is
// fixed, and post.mjs never posts the run. Fixtures are synthetic, built
// from fixtures/good.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stage } from '../scripts/post.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const check = path.join(here, '..', 'scripts', 'check.mjs');

function runWith({ verdict, table, mode = 'prior-only', blockers = 1 }) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-prior-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 1, head: 'h', phase: 'rendered', verdict, mode, viewer: 'me', posted: null }));
  fs.mkdirSync(path.join(dir, 'evidence', 'prior'), { recursive: true });
  const prior = Array.from({ length: blockers }, (_, i) => ({ tag: 'Blocking', title: `blocker ${i + 1}`, file_line: `a.go:${i + 1}` }));
  fs.writeFileSync(path.join(dir, 'evidence', 'prior', 'findings.json'), JSON.stringify([...prior, { tag: 'Question', title: 'a question', file_line: 'b.go:1' }]));
  const summary = path.join(dir, 'work', 'summary.md');
  const body = fs.readFileSync(summary, 'utf8').replace(/\*\*Verdict\*\*[^\n]*/, `**Verdict** — ${verdict}. Turned on ledger row 1.`);
  fs.writeFileSync(summary, `${body}\n**Since the last review**\n\n| Finding | Tag | Status | Settled by |\n|---|---|---|---|\n${table}\n`);
  return dir;
}
const gate = (dir) => spawnSync('node', [check, dir], { encoding: 'utf8' }).stdout.split('\n').find((l) => l.startsWith('prior-only:')) ?? '';
const fixed = '| blocker 1 | Blocking | fixed | abc1234 moved the check |\n| a question | Question | open | — |';

test('check: a prior-only APPROVE passes when every earlier Blocking finding is fixed', () => {
  assert.match(gate(runWith({ verdict: 'APPROVE', table: fixed })), /^prior-only: 1 Blocking finding\(s\) fixed — ok/);
});

test('check: an answered or open blocker caps a prior-only run at COMMENT', () => {
  for (const status of ['answered', 'open']) {
    const g = gate(runWith({ verdict: 'APPROVE', table: `| blocker 1 | Blocking | ${status} | a reply |` }));
    assert.match(g, new RegExp(`blocker 1.*is ${status}; a prior-only run approves only when every earlier blocker is fixed`), g);
  }
  assert.match(gate(runWith({ verdict: 'COMMENT', table: '| blocker 1 | Blocking | answered | a reply |' })), /— ok/);
});

test('check: every earlier Blocking finding must have a row', () => {
  assert.match(gate(runWith({ verdict: 'APPROVE', table: fixed, blockers: 2 })), /blocker 2.* has no row in the Since the last review table/);
});

test('check: the gate is silent outside prior-only', () => {
  assert.equal(gate(runWith({ verdict: 'APPROVE', table: '', mode: 'default' })), '');
});

test('post: a prior-only run is never staged', () => {
  const dir = runWith({ verdict: 'APPROVE', table: fixed });
  fs.writeFileSync(path.join(dir, 'work', 'post.md'), 'body');
  fs.writeFileSync(path.join(dir, 'work', 'freshness.json'), JSON.stringify({ state: { open: true }, head: { moved: false } }));
  const r = stage(dir, { root: os.tmpdir(), runCheck: () => true });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /a prior-only check is notify-only: it is shown to the operator, never posted/);
});
