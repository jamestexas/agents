// Amended stage-1 contract: subprocesses, phase boundaries, no launch receipts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const cli = path.resolve(import.meta.dirname, '../engine/plan.mjs');
const at = n => new Date(Date.UTC(2030, 0, 1) + n * 1000).toISOString();
const job = id => ({ id, prompt_file: `prompts/${id}.md`, model: null, effort: null, files: [`out/${id}`], owned: [`out/${id}`, `out/${id}.partial`] });
const task = (name, extra = {}) => ({ name, kind: 'task', agents: [job(name)], budget_s: 10, retries: 1, timeout: 'stop', ...extra });
function fixture(t, phases, layers = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'home')); fs.mkdirSync(path.join(dir, 'bin'));
  const defs = [{ version: 1, phases, templates: [] }, ...layers].map((d, i) => {
    const file = path.join(dir, `definition-${i}.json`); fs.writeFileSync(file, JSON.stringify(d)); return file;
  });
  const input = { version: 1, run_id: 'synthetic-run', now: at(0), events: [], files: [] };
  const snapshot = path.join(dir, 'snapshot.json');
  const invoke = (extra = {}, options = {}) => {
    fs.writeFileSync(snapshot, JSON.stringify({ ...input, ...extra }));
    const r = spawnSync(process.execPath, [options.cli ?? cli, ...defs, '--snapshot', snapshot], {
      encoding: 'utf8', timeout: 5000, cwd: dir,
      env: { HOME: path.join(dir, 'home'), HUD_ROOT: path.join(dir, 'home'), PATH: path.join(dir, 'bin'), TMPDIR: dir },
    });
    if (options.error) { assert.notEqual(r.status, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, options.error); return r; }
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout.trim().split('\n').length, 1);
    const result = JSON.parse(r.stdout); assert.equal(result.version, 1);
    if (options.commit !== false) {
      // The future next adapter does mechanical preparation before emitting.
      for (const prep of result.prepare) input.files = input.files.filter(f => !prep.remove.some(p => f === p || f.startsWith(`${p}/`)));
      input.events.push(...result.append);
    }
    return result;
  };
  return { dir, defs, input, invoke };
}

test('emitting dispatch records it; repeated next waits without a second dispatch or extra event', t => {
  const f = fixture(t, [task('alpha')]);
  const a = f.invoke(); assert.equal(a.action.action, 'dispatch'); assert.equal(a.action.attempt, 1);
  assert.equal(a.append.length, 1); assert.equal(a.append[0].at, at(0));
  const repeat = f.invoke(); assert.equal(repeat.action.action, 'wait'); assert.deepEqual(repeat.append, []);
  assert.deepEqual(f.invoke(), repeat);
  f.input.files = ['out/alpha']; assert.equal(f.invoke().action.action, 'done');
  assert.deepEqual(f.invoke().append, []);
});

test('the budget starts at emission and retries once without a cancellation handshake', t => {
  const f = fixture(t, [task('alpha')]); f.invoke();
  f.input.now = at(9); assert.equal(f.invoke().action.max_s, 1);
  f.input.now = at(10); const retry = f.invoke();
  assert.equal(retry.action.action, 'dispatch'); assert.equal(retry.action.attempt, 2);
  assert.deepEqual(retry.prepare, [{ remove: ['out/alpha', 'out/alpha.partial'] }]);
  assert.equal(f.invoke().action.action, 'wait');
  f.input.now = at(20); const failed = f.invoke().action;
  assert.equal(failed.action, 'stop'); assert.match(failed.reason, /alpha.*no-output/);
});

test('fan-out retries only missing jobs, then continues with gaps after the second miss', t => {
  const f = fixture(t, [task('batch', { agents: [job('a'), job('b')], timeout: 'continue' })]);
  f.invoke(); f.input.files = ['out/a', 'out/b.partial']; f.input.now = at(10);
  const retry = f.invoke();
  assert.deepEqual(retry.action.agents.map(a => a.id), ['b']);
  assert.deepEqual(retry.prepare, [{ remove: ['out/b', 'out/b.partial'] }]);
  assert.deepEqual(f.input.files, ['out/a']);
  f.input.now = at(20); assert.equal(f.invoke().action.action, 'done');
});

test('a stale takeover re-dispatches a lost launch once and gives it a fresh budget', t => {
  const f = fixture(t, [task('alpha')]);
  f.invoke(); // caller died after emission, before it launched anything
  assert.equal(f.invoke().action.action, 'wait');
  f.input.now = at(100); f.input.resume_id = 'existing-stale-takeover-1';
  const resumed = f.invoke(); assert.equal(resumed.action.action, 'dispatch'); assert.equal(resumed.action.attempt, 2);
  assert.equal(f.invoke().action.action, 'wait'); assert.deepEqual(f.invoke().append, []);
  f.input.now = at(110); assert.equal(f.invoke().action.attempt, 3, 'one ordinary retry remains after takeover');
});

test('resume closes completed work and re-dispatches only missing reader files', t => {
  const f = fixture(t, [task('batch', { agents: [job('a'), job('b')] }), task('last')]);
  f.invoke(); f.input.files = ['out/a']; f.input.resume_id = 'takeover-1';
  const resumed = f.invoke(); assert.deepEqual(resumed.action.agents.map(a => a.id), ['b']);
  f.input.files = ['out/a', 'out/b']; f.input.resume_id = 'takeover-2';
  const next = f.invoke(); assert.equal(next.action.phase, 'last'); assert.equal(next.action.attempt, 1);
});

test('sidecar dispatch needs no acknowledgement and its budget begins only at the join', t => {
  const f = fixture(t, [task('side', { sidecar: true, clock: 'join', retries: 0, timeout: 'continue' }), task('main'), { name: 'join-side', kind: 'join', task: 'side' }]);
  assert.equal(f.invoke().action.phase, 'side'); assert.equal(f.invoke().action.phase, 'main');
  f.input.now = at(100); f.input.files = ['out/main'];
  assert.equal(f.invoke().action.max_s, 10);
  f.input.now = at(109); assert.equal(f.invoke().action.max_s, 1);
  f.input.now = at(110); assert.equal(f.invoke().action.action, 'done');
});

test('resume starts a missing sidecar before continuing the open phase', t => {
  const f = fixture(t, [task('side', { sidecar: true, clock: 'join', retries: 0, timeout: 'continue' }), task('main'), { name: 'join-side', kind: 'join', task: 'side' }]);
  f.invoke(); f.invoke(); f.input.resume_id = 'takeover';
  assert.equal(f.invoke().action.phase, 'side');
  assert.equal(f.invoke().action.phase, 'main');
  assert.equal(f.invoke().action.action, 'wait');
});

test('ready files win at the deadline and each wait is at most 540 seconds', t => {
  const f = fixture(t, [task('alpha', { budget_s: 1800 })]); f.invoke();
  assert.equal(f.invoke().action.max_s, 540);
  f.input.now = at(1800); f.input.files = ['out/alpha']; assert.equal(f.invoke().action.action, 'done');
});

test('mechanical command results are internal facts; exec is emitted once and has no whole-phase budget', t => {
  const f = fixture(t, [
    { name: 'prepare', kind: 'command', argv: ['binary', 'literal; $HOME'], accept_exit: [0] },
    { name: 'collect', kind: 'exec', argv: ['binary', 'with spaces'], files: ['exit'], owned: ['exit'], budget_s: null, retries: 0, timeout: 'stop' },
  ]);
  const command = f.invoke().action; assert.equal(command.action, 'command'); assert.deepEqual(command.argv, ['binary', 'literal; $HOME']);
  const action = f.invoke({ result: { phase: 'prepare', exit_code: 0 } }).action; assert.equal(action.action, 'exec');
  f.input.now = at(9000); assert.equal(f.invoke().action.action, 'wait');
  f.input.files = ['exit']; assert.equal(f.invoke().action.action, 'done');
  const g = fixture(t, [{ name: 'build', kind: 'command', argv: ['build'] }]); g.invoke();
  assert.match(g.invoke({ result: { phase: 'build', exit_code: 5 } }).action.reason, /build.*exit 5/);
});

test('phase-boundary restoration produces the same actions without repeating completed work', t => {
  const phases = [task('a'), task('b'), task('c')];
  for (let boundary = 0; boundary < phases.length; boundary++) {
    const f = fixture(t, phases);
    for (let i = 0; i <= boundary; i++) {
      assert.equal(f.invoke().action.phase, phases[i].name);
      f.input.files.push(`out/${phases[i].name}`);
    }
    // Every invocation is a fresh CLI process. Restore only persisted facts.
    const saved = JSON.parse(JSON.stringify(f.input)); Object.assign(f.input, saved, { resume_id: `phase-boundary-${boundary}` });
    const action = f.invoke().action;
    assert.equal(action.action, boundary === 2 ? 'done' : 'dispatch');
    if (boundary < 2) assert.equal(action.phase, phases[boundary + 1].name);
  }
});

test('layering replaces named units whole, retaining order and rejecting duplicate names', t => {
  const f = fixture(t, [task('a'), task('b')], [{ version: 1, phases: [task('a', { budget_s: 20, retries: 0 })], templates: [] }]);
  assert.equal(f.invoke().action.phase, 'a'); assert.equal(f.invoke().action.max_s, 20);
  f.input.files = ['out/a']; assert.equal(f.invoke().action.phase, 'b');
  const g = fixture(t, [task('a'), task('a')]); g.invoke({}, { error: /duplicate/i });
});

test('unknown paths, overlapping jobs and malformed definitions fail before output', t => {
  for (const phases of [
    [task('a', { agents: [{ ...job('a'), owned: ['../escape'] }] })],
    [task('batch', { agents: [job('a'), { ...job('b'), owned: ['out/a', 'out/b'] }] })],
    [task('side', { sidecar: true })], [{ name: 'join', kind: 'join', task: 'missing' }],
    [task('a', { budget_s: -1 })], [task('a', { unexpected: true })],
  ]) { const f = fixture(t, phases); f.invoke({}, { error: /definition/i }); }
});

test('the amended API has no receipt, cancellation, chain or definition-pin contract', t => {
  const f = fixture(t, [task('a')]); const first = f.invoke();
  assert.equal('prev' in first.append[0], false); assert.equal('definition' in first.append[0].data, false);
  f.invoke({ receipt: { id: first.action.id, status: 'started', handles: { a: 'external' } } }, { error: /unknown snapshot field/i });
  const source = fs.readFileSync(cli, 'utf8'); assert.doesNotMatch(source, /createHash|action:\s*['"]cancel['"]|withLease/);
});

test('legacy planner checkpoints are left for the old procedure rather than migrated', t => {
  const f = fixture(t, [task('a')]);
  f.input.events = [{ op: 'engine', at: at(0), data: { version: 1, run_id: 'synthetic-run', cursor: 0, pending: {} } }];
  f.invoke({}, { error: /legacy.*old procedure/i });
});

test('symlink invocation and generic-engine separation remain intact', t => {
  const f = fixture(t, [task('a')]); const link = path.join(f.dir, 'plan.mjs'); fs.symlinkSync(cli, link);
  assert.equal(f.invoke({}, { cli: link }).action.action, 'dispatch');
  const empty = spawnSync(process.execPath, [link], { encoding: 'utf8' }); assert.equal(empty.status, 2); assert.match(empty.stderr, /usage/);
  for (const name of fs.readdirSync(path.dirname(cli)).filter(n => n.endsWith('.mjs'))) {
    const source = fs.readFileSync(path.join(path.dirname(cli), name), 'utf8');
    assert.doesNotMatch(source, /\b(questions|settle|refute|triage|teach|explain|postable)\b|ledger\.md|findings\.json|review\.md/);
    for (const m of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) assert.ok(m[1].startsWith('node:') || m[1].startsWith('./'));
  }
});

test('a valid phase name that matches an Object property still has ordinary phase state', t => {
  const f = fixture(t, [task('constructor')]);
  assert.equal(f.invoke().action.attempt, 1);
  assert.equal(f.invoke().action.action, 'wait');
  f.input.files = ['out/constructor']; assert.equal(f.invoke().action.action, 'done');
});
