// Stage 0: only subprocess/file contracts; no imports from the harness or scripts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const here = import.meta.dirname;
const cassette = path.join(here, 'fixtures/cassettes/default');
const scripts = path.resolve(here, '../scripts');
const harness = path.join(here, 'harness');
const head = 'a'.repeat(40);
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-cassette-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = path.join(dir, 'pr/raw');
  const bin = path.join(dir, 'bin');
  for (const d of [run, bin, path.join(dir, 'home'), path.join(dir, 'hud')]) fs.mkdirSync(d, { recursive: true });
  // Fail closed: only the exact, read-only head query has a canned answer.
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\ncase "$*" in\n"pr view 1 -R example/replay --json headRefOid -q .headRefOid") echo "$FAKE_HEAD";;\n*) echo "unexpected gh: $*" >&2; exit 99;;\nesac\n', { mode: 0o755 });
  // An allowlisted environment keeps credentials, model overrides and policy out.
  const env = { PATH: bin, HOME: path.join(dir, 'home'), HUD_ROOT: path.join(dir, 'hud'), FAKE_HEAD: head };
  const invoke = (file, args = [], status = 0) => {
    const r = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env, cwd: dir, timeout: 15000 });
    assert.equal(r.status, status, `${file}: ${r.error ?? ''}\n${r.stdout}\n${r.stderr}`);
    return r;
  };
  const agent = (id, source = cassette) => JSON.parse(invoke(path.join(harness, 'fake-agent.mjs'), [id, source, run]).stdout);
  const evidence = (source = cassette, status = 0) => JSON.parse(invoke(path.join(harness, 'fake-evidence.mjs'), [source, run], status).stdout);
  const command = (name, args = [], status = 0) => invoke(path.join(scripts, name), [run, ...args], status);
  const read = (rel) => fs.readFileSync(path.join(run, rel), 'utf8');
  return { dir, run, invoke, agent, evidence, command, read };
}

test('agent replay writes only its declared files, verbatim and idempotently', (t) => {
  const { agent, read, run } = setup(t);
  const first = agent('questions');
  assert.deepEqual(first, { agent: 'questions', written: ['work/ledger.md'] });
  assert.equal(read('work/ledger.md'), fs.readFileSync(path.join(cassette, 'agents/questions/ledger.md'), 'utf8'));
  assert.equal(fs.existsSync(path.join(run, 'work/claims.jsonl')), false);
  assert.deepEqual(agent('questions'), first);
  assert.equal(read('work/ledger.md'), fs.readFileSync(path.join(cassette, 'agents/questions/ledger.md'), 'utf8'));
  assert.doesNotMatch(read('work/ledger.md'), /→ candidate:/);
});

test('a dead agent returns no writes, including on a second attempt', (t) => {
  const { agent, run } = setup(t);
  assert.deepEqual(agent('dead'), { agent: 'dead', written: [] });
  assert.deepEqual(agent('dead'), { agent: 'dead', written: [] });
  assert.deepEqual(fs.readdirSync(run), []);
});

test('unknown agents and bad usage fail instead of simulating a dead agent', (t) => {
  const { invoke, run } = setup(t);
  assert.match(invoke(path.join(harness, 'fake-agent.mjs'), ['typo', cassette, run], 1).stderr, /unknown agent/);
  invoke(path.join(harness, 'fake-agent.mjs'), [], 2);
  invoke(path.join(harness, 'fake-evidence.mjs'), [], 2);
  assert.deepEqual(fs.readdirSync(run), []);
});

test('evidence replay copies evidence and publishes its exit mark last', (t) => {
  const { evidence, read, run } = setup(t);
  const result = evidence();
  assert.equal(result.exit, 0);
  assert.equal(result.written.at(-1), 'evidence.exit');
  assert.equal(read('evidence.exit'), '0\n');
  assert.equal(read('evidence/manifest.json'), fs.readFileSync(path.join(cassette, 'evidence/manifest.json'), 'utf8'));
  assert.equal(fs.existsSync(path.join(run, 'work')), false);
  assert.deepEqual(evidence(), result);
});

test('an evidence failure is distinguishable from a missing completion mark', (t) => {
  const { dir, evidence, read } = setup(t);
  const source = path.join(dir, 'failure'); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'cassette.json'), JSON.stringify({ version: 1, evidence: { exit: 7, files: [] }, agents: {} }));
  assert.deepEqual(evidence(source, 7), { exit: 7, written: ['evidence.exit'] });
  assert.equal(read('evidence.exit'), '7\n');
});

test('bad cassettes fail before publishing any output', (t) => {
  const { dir, invoke, run } = setup(t);
  const source = path.join(dir, 'bad'); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'ok.txt'), 'ok\n');
  for (const files of [
    [{ source: 'ok.txt', target: 'work/ok.txt' }, { source: 'missing', target: 'work/missing' }],
    [{ source: 'ok.txt', target: '../escape' }],
    [{ source: '../outside', target: 'work/escape' }],
  ]) {
    fs.writeFileSync(path.join(source, 'cassette.json'), JSON.stringify({ version: 1, evidence: { exit: 0, files }, agents: { bad: { files } } }));
    invoke(path.join(harness, 'fake-agent.mjs'), ['bad', source, run], 1);
    invoke(path.join(harness, 'fake-evidence.mjs'), [source, run], 1);
    assert.deepEqual(fs.readdirSync(run), []);
  }
});

test('CLI entrypoints also run through an installed symlink', (t) => {
  const { dir, run, invoke } = setup(t);
  const link = path.join(dir, 'linked'); fs.symlinkSync(harness, link);
  assert.deepEqual(JSON.parse(invoke(path.join(link, 'fake-agent.mjs'), ['dead', cassette, run]).stdout), { agent: 'dead', written: [] });
  assert.equal(JSON.parse(invoke(path.join(link, 'fake-evidence.mjs'), [cassette, run]).stdout).exit, 0);
});

test('default cassette replays the real scripts to a rendered run with passing gates', (t) => {
  const { run, invoke, agent, evidence, command, read } = setup(t);
  command('state.mjs', ['init', '--pending', '--new', 'pr=example/replay#1', 'mode=default']);
  evidence();
  command('await.mjs', ['evidence.exit']); // already there; never sleeps
  fs.writeFileSync(path.join(run, 'operator.md'), '(none)\n');
  agent('explain');
  assert.equal(JSON.parse(command('mode.mjs').stdout).mode, 'default');
  command('state.mjs', ['init', 'mode=default', 'viewer=reviewer']);
  command('state.mjs', ['phase', 'questions']);
  command('questions-manifest.mjs');
  agent('questions');
  command('await.mjs', ['work/ledger.md', '--budget', '1800']);
  command('state.mjs', ['output', 'questions']);
  command('state.mjs', ['phase', 'settle']);
  for (const id of ['reader-git', 'reader-probes', 'reader-pr']) agent(id);
  command('await.mjs', ['work/decisions/reader-git.md', 'work/decisions/reader-probes.md', 'work/decisions/reader-pr.md', '--budget', '2700']);
  command('merge-decisions.mjs');
  assert.equal(read('work/candidates.md').trim().split('\n').length, 3);
  command('state.mjs', ['output', 'settle']);
  command('early-signal.mjs');
  command('state.mjs', ['phase', 'refute']);
  agent('refute');
  command('await.mjs', ['work/refutations.md', '--budget', '1800']);
  command('merge-decisions.mjs');
  command('state.mjs', ['output', 'refute']);
  command('state.mjs', ['phase', 'triage']);
  agent('triage');
  command('await.mjs', ['work/triage.md', 'work/findings.json', '--budget', '1800']);
  command('state.mjs', ['output', 'triage']);
  command('postable.mjs');
  command('state.mjs', ['phase', 'teach']);
  agent('teach');
  command('await.mjs', ['work/summary.md', 'work/post.md', '--budget', '1800']);
  command('state.mjs', ['output', 'teach']);
  const note = path.join(run, '..', 'review.md');
  command('render.mjs', ['--title', 'PR 1 — Synthetic replay', '--out', note]);
  const checked = command('check.mjs');
  for (const gate of ['ledger', 'triage', 'blocking', 'manifest', 'outputs', 'refute', 'taxonomy', 'verdict']) assert.match(checked.stdout, new RegExp(`^${gate}:.*— ok$`, 'm'));
  command('state.mjs', ['finish', `note=${note}`]);
  command('await.mjs', [path.join(run, '..', 'explain.md'), '--budget', '1800']);
  invoke(path.join(scripts, 'focus-map.mjs'), [path.dirname(run), '--run', run]);
  const state = JSON.parse(read('state.json'));
  assert.equal(state.phase, 'rendered');
  assert.equal(state.verdict, 'REQUEST_CHANGES');
  assert.ok(Object.values(state.gates).every(v => v === 'ok'), JSON.stringify(state.gates));
  assert.equal(state.outputs.settle.rows, 3);
  assert.deepEqual(Object.keys(state.outputs), ['questions', 'settle', 'refute', 'triage', 'teach']);
  assert.match(fs.readFileSync(note, 'utf8'), /REQUEST_CHANGES/);
  assert.match(fs.readFileSync(path.join(run, '..', 'focus.md'), 'utf8'), /Look here first/);
  assert.ok(read('events.jsonl').includes('"op":"finish"'));
  // Prove the passing result depends on replayed decisions, not canned check output.
  fs.writeFileSync(path.join(run, 'work/decisions/reader-git.md'), '');
  command('merge-decisions.mjs');
  assert.match(command('check.mjs', [], 1).stdout, /ledger:.*row 1/);
});
