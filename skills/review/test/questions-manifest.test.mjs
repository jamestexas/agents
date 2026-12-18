// questions-manifest.mjs lists the ledger rows the evidence makes mandatory,
// each with a source id and whether it spends the question budget, so the
// budget and its overflow are arithmetic rather than a model's count.
// Fixtures are synthetic: made-up logins, repos and checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, budgetFor } from '../scripts/questions-manifest.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'scripts', 'questions-manifest.mjs');

const SIBLINGS = '## #7 tidy the parser (head 0123456789ab, base main)\nshared: a.go\ndiff --git a/a.go b/a.go\n\n## #9 rename flags (head ba9876543210, base main)\nshared: b.go\n\n';

function runDir({
  probes = [], sibling = SIBLINGS, drift = 'abc1234 2026-11-20T00:00:00Z move the helper\n',
  checks = [{ name: 'build', state: 'FAILURE' }, { name: 'lint', state: 'SUCCESS' }, { name: 'codeowners-approval', state: 'FAILURE' }, { name: 'e2e', state: 'PENDING' }],
  rules = [{ path: 'AGENTS.md', changed_in_pr: true }, { path: 'pkg/CLAUDE.md', changed_in_pr: false }],
  operator = 'check that the retry is bounded\n', threads = 1, mode = 'default',
} = {}) {
  const pr = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-'));
  const run = path.join(pr, 'raw');
  const ev = path.join(run, 'evidence');
  fs.mkdirSync(path.join(ev, 'probes', 'core'), { recursive: true });
  fs.mkdirSync(path.join(ev, 'pr'), { recursive: true });
  const all = [
    { name: 'core/diff', status: 'RAN' },
    { name: 'core/sibling-prs', status: 'RAN' },
    { name: 'core/base-drift', status: 'RAN' },
    { name: 'core/pr-checks', status: 'RAN' },
    ...probes,
  ];
  fs.writeFileSync(path.join(ev, 'manifest.json'), JSON.stringify({ version: 1, probes: all }));
  fs.writeFileSync(path.join(ev, 'probes', 'core', 'sibling-prs.out'), sibling);
  fs.writeFileSync(path.join(ev, 'probes', 'core', 'base-drift.out'), drift);
  fs.writeFileSync(path.join(ev, 'probes', 'core', 'pr-checks.out'), JSON.stringify(checks));
  fs.writeFileSync(path.join(ev, 'rules.json'), JSON.stringify({ rules }));
  fs.writeFileSync(path.join(run, 'operator.md'), operator);
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ mode }));
  fs.writeFileSync(path.join(ev, 'pr', 'context.json'), JSON.stringify({
    pr: { author: 'dev' },
    threads: { items: Array.from({ length: threads }, (_, i) => ({ path: 'a.go', line: i + 1, state: 'unresolved', resolved: false, comments: [{ url: `https://example/t${i}`, author: 'peer', body: `ask ${i}` }] })) },
    reviews: { items: [] },
  }));
  return run;
}
const ids = (m) => m.rows.map((r) => r.source_id);
const row = (m, id) => m.rows.find((r) => r.source_id === id);

test('budget: 8 light, unbounded deep, 14 otherwise', () => {
  assert.equal(budgetFor('light'), 8);
  assert.equal(budgetFor('deep'), null);
  assert.equal(budgetFor('default'), 14);
  assert.equal(budgetFor('prior-only'), 14);
});

test('a FAILED and an UNAVAILABLE probe, each sibling, base drift, a failing check and a changed rule file are rows', () => {
  const m = buildManifest(runDir({ probes: [{ name: 'core/vet', status: 'FAILED' }, { name: 'site/x', status: 'UNAVAILABLE' }] }), { engage: true });
  for (const id of ['probe:core/vet', 'probe:site/x', 'sibling:#7', 'sibling:#9', 'base-drift', 'check:build', 'rule:AGENTS.md', 'operator', 'deep-skip']) {
    assert.ok(ids(m).includes(id), `${id} missing from ${ids(m).join(', ')}`);
  }
  assert.equal(row(m, 'probe:core/vet').kind, 'probe-failed');
  assert.equal(row(m, 'probe:site/x').kind, 'probe-unavailable');
  assert.equal(row(m, 'sibling:#7').kind, 'sibling');
  assert.ok(!ids(m).includes('check:lint') && !ids(m).includes('check:e2e'), 'passing and pending checks are no rows');
  assert.ok(!ids(m).includes('check:codeowners-approval'), 'a check waiting on a review is not a failure');
  assert.ok(!ids(m).includes('rule:pkg/CLAUDE.md'), 'an unchanged rule file is a judgment row, not a mandatory one');
  assert.ok(!ids(m).some((i) => i.startsWith('probe:core/diff')), 'a probe that ran is no row');
});

test('thread and operator rows are exempt and do not count toward the budget', () => {
  const m = buildManifest(runDir({ threads: 3 }), { engage: true });
  const exempt = m.rows.filter((r) => r.budget_exempt).map((r) => r.kind).sort();
  assert.deepEqual(exempt, ['operator', 'thread', 'thread', 'thread']);
  assert.equal(m.counted, m.rows.length - 4);
  assert.equal(m.exempt, 4);
  for (const r of m.rows.filter((x) => !x.budget_exempt)) assert.equal(r.budget_exempt, false);
});

test('many exempt rows never overflow the light budget', () => {
  const m = buildManifest(runDir({ threads: 20, mode: 'light' }), { engage: true });
  assert.equal(m.budget, 8);
  assert.equal(m.overflow.over, false, JSON.stringify(m.overflow));
  assert.equal(m.remaining, 8 - m.counted);
});

test('mandatory rows past the light budget report an explicit overflow', () => {
  const probes = Array.from({ length: 4 }, (_, i) => ({ name: `core/p${i}`, status: 'FAILED' }));
  const m = buildManifest(runDir({ probes, mode: 'light' }), { engage: true });
  // 4 probes + 2 siblings + base drift + 1 check + 1 rule + deep-skip = 10
  assert.equal(m.counted, 10);
  assert.deepEqual(m.overflow, { over: true, counted: 10, budget: 8, excess: 2 });
  assert.equal(m.remaining, 0);
});

test('deep: no budget, no deep-skip row, never an overflow', () => {
  const probes = Array.from({ length: 30 }, (_, i) => ({ name: `core/p${i}`, status: 'UNAVAILABLE' }));
  const m = buildManifest(runDir({ probes, mode: 'deep' }), {});
  assert.equal(m.budget, null);
  assert.ok(!ids(m).includes('deep-skip'));
  assert.equal(m.overflow.over, false);
});

test('none: lines, no failing check and empty operator input make no rows', () => {
  const run = runDir({ sibling: 'none: no other open PR by dev touches a file this PR touches\n', drift: 'none: 3 base commit(s) since the merge-base, none touch a changed file\n', operator: '(none)\n', checks: [] });
  const m = buildManifest(run, {});
  assert.ok(!ids(m).some((i) => /^(sibling|base-drift|operator|check)/.test(i)), ids(m).join(', '));
  assert.ok(!ids(m).some((i) => i.startsWith('thread:')), 'a first review lists threads only under --engage');
});

test('prior findings from the archived last run are exempt rows', () => {
  const run = runDir({});
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-stage-'));
  fs.mkdirSync(path.join(stage, 'work'));
  fs.writeFileSync(path.join(stage, 'work', 'findings.json'), JSON.stringify([{ tag: 'Blocking', title: 'b', file_line: 'a.go:1' }]));
  fs.mkdirSync(path.join(run, 'runs'));
  assert.equal(spawnSync('tar', ['-czf', path.join(run, 'runs', 'a.tar.gz'), '-C', stage, 'work']).status, 0);
  fs.writeFileSync(path.join(run, 'runs', 'history.jsonl'), `${JSON.stringify({ archive: 'runs/a.tar.gz', head: 'h0', posted: null })}\n`);
  const m = buildManifest(run, {});
  assert.equal(row(m, 'prior:1')?.kind, 'prior-finding');
  assert.equal(row(m, 'prior:1').budget_exempt, true);
  assert.ok(ids(m).includes('thread:https://example/t0'), 'a re-review lists threads without --engage');
});

test('CLI: writes work/questions-manifest.json and names the overflow', () => {
  const probes = Array.from({ length: 4 }, (_, i) => ({ name: `core/p${i}`, status: 'FAILED' }));
  const run = runDir({ probes, mode: 'light' });
  const r = spawnSync(process.execPath, [script, run, '--engage'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /overflow: 10 budgeted rows are required, the light budget is 8/);
  const doc = JSON.parse(fs.readFileSync(path.join(run, 'work', 'questions-manifest.json'), 'utf8'));
  assert.equal(doc.mode, 'light');
  assert.equal(doc.overflow.excess, 2);
});

test('CLI: no evidence manifest is an error, not an empty list', () => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-none-'));
  const r = spawnSync(process.execPath, [script, run], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /manifest\.json/);
});
