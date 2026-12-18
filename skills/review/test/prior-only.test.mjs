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

// A copy of fixtures/good set up as a prior-only re-review: the last run
// archived with its posted blocking review, the operator's review on GitHub
// at the old head, someone else's approval at this one, and a trusted delta,
// so prior-context.mjs's plan says prior-only. `plan: false` leaves the
// peer's approval out, so the plan says full.
function runWith({ verdict, table, mode = 'prior-only', blockers = 1, header = '| Finding | Tag | Status | Settled by |\n|---|---|---|---|', plan = true }) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-prior-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  const live = 'abc123';
  const posted = { url: 'https://example.test/pull/1#pullrequestreview-9', state: 'CHANGES_REQUESTED' };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 1, head: live, phase: 'rendered', verdict, mode, viewer: 'me', posted: null }));
  fs.mkdirSync(path.join(dir, 'evidence', 'prior'), { recursive: true });
  const prior = Array.from({ length: blockers }, (_, i) => ({ tag: 'Blocking', title: `blocker ${i + 1}`, file_line: `a.go:${i + 1}` }));
  const priorFindings = [...prior, { tag: 'Question', title: 'a question', file_line: 'b.go:1' }];
  fs.writeFileSync(path.join(dir, 'evidence', 'prior', 'findings.json'), JSON.stringify(priorFindings));
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-prior-stage-'));
  fs.mkdirSync(path.join(stage, 'work'));
  fs.writeFileSync(path.join(stage, 'work', 'findings.json'), JSON.stringify(priorFindings));
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
  assert.equal(spawnSync('tar', ['-czf', path.join(dir, 'runs', 'r1.tar.gz'), '-C', stage, 'work']).status, 0);
  fs.writeFileSync(path.join(dir, 'runs', 'history.jsonl'), `${JSON.stringify({ archive: 'runs/r1.tar.gz', head: 'old0000', mode: 'default', verdict: 'REQUEST_CHANGES', posted })}\n`);
  const reviews = [
    { kind: 'review', author: 'me', state: 'CHANGES_REQUESTED', at: '2026-11-24T01:00:00Z', url: posted.url, commit: 'old0000', body: 'blocked', is_bot: false },
    ...(plan ? [{ kind: 'review', author: 'peer', state: 'APPROVED', at: '2026-11-25T01:00:00Z', url: 'https://example.test/r2', commit: live, body: '', is_bot: false }] : []),
  ];
  fs.mkdirSync(path.join(dir, 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'pr', 'context.json'), JSON.stringify({ pr: { author: 'dev' }, reviews: { status: 'ok', items: reviews }, threads: { status: 'ok', items: [] } }));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'evidence', 'manifest.json'), 'utf8'));
  manifest.probes.push({ name: 'core/since-last-review', status: 'RAN', file: 'probes/core/since-last-review.out' });
  fs.writeFileSync(path.join(dir, 'evidence', 'manifest.json'), JSON.stringify(manifest));
  fs.mkdirSync(path.join(dir, 'evidence', 'probes', 'core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'probes', 'core', 'since-last-review.out'), '## commits since the last review (old..new)\nabc fix\n');
  fs.writeFileSync(path.join(dir, 'evidence', 'probes', 'core', 'since-last-review.meta.json'), JSON.stringify({ truncated: false, limit: 3000 }));
  const summary = path.join(dir, 'work', 'summary.md');
  const body = fs.readFileSync(summary, 'utf8').replace(/\*\*Verdict\*\*[^\n]*/, `**Verdict** — ${verdict}. Turned on ledger row 1.`);
  fs.writeFileSync(summary, `${body}\n**Since the last review**\n\n${header}\n${table}\n`);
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

// teach.md's table is | Finding | Status | Settled by |: Status is the second
// column, and the gate finds it by its header rather than by position.
const TEACH = '| Finding | Status | Settled by |\n|---|---|---|';

test('check: "open" settled by "not fixed" cannot pass an APPROVE; "fixed" with a bare commit passes', () => {
  const open = gate(runWith({ verdict: 'APPROVE', header: TEACH, table: '| blocker 1 | open | not fixed |' }));
  assert.match(open, /"blocker 1" is open; a prior-only run approves only when every earlier blocker is fixed/, open);
  const fixed = gate(runWith({ verdict: 'APPROVE', header: TEACH, table: '| blocker 1 | fixed | abc1234 |' }));
  assert.match(fixed, /^prior-only: 1 Blocking finding\(s\) fixed — ok/, fixed);
});

test('check: each earlier blocker has exactly one row, matched by its whole title', () => {
  const twice = gate(runWith({ verdict: 'APPROVE', header: TEACH, table: '| blocker 1 | fixed | abc1234 |\n| blocker 1 | open | still there |' }));
  assert.match(twice, /"blocker 1" has 2 rows in the Since the last review table; one each/, twice);
  const prefix = gate(runWith({ verdict: 'APPROVE', header: TEACH, table: '| blocker 10 | fixed | abc1234 |' }));
  assert.match(prefix, /"blocker 1" \(a\.go:1\) has no row in the Since the last review table/, prefix);
});

test('check: a prior-only run whose plan says full fails', () => {
  const g = gate(runWith({ verdict: 'APPROVE', table: fixed, plan: false }));
  assert.match(g, /^prior-only: the run is prior-only, but prior-context\.mjs plan says full: nobody else approved abc123$/, g);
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
