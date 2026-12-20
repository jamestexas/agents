// Public subprocess contract. These tests never import engine implementation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const cli = path.resolve(import.meta.dirname, '../engine/plan.mjs');
const at = n => new Date(Date.UTC(2030, 0, 1) + n * 1000).toISOString();
const job = (id, extra = {}) => ({ id, prompt_file: `prompts/${id}.md`, model: null, effort: null, files: [`out/${id}.txt`], owned: [`out/${id}.txt`, `out/${id}.claims`], ...extra });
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
  const invoke = (receipt, options = {}) => {
    const value = { ...input, ...(receipt ? { receipt } : {}) };
    fs.writeFileSync(snapshot, JSON.stringify(value));
    const r = spawnSync(process.execPath, [options.cli ?? cli, ...defs, '--snapshot', snapshot], {
      encoding: 'utf8', timeout: 5000, cwd: dir,
      env: { HOME: path.join(dir, 'home'), HUD_ROOT: path.join(dir, 'home'), PATH: path.join(dir, 'bin'), TMPDIR: dir },
    });
    if (options.error) { assert.notEqual(r.status, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, options.error); return r; }
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    const result = JSON.parse(r.stdout);
    assert.equal(result.version, 1);
    assert.ok(Array.isArray(result.append));
    if (options.commit !== false) input.events.push(...result.append);
    return result;
  };
  const started = action => ({ id: action.id, status: 'started', handles: Object.fromEntries((action.agents ?? [{ id: 'process' }]).map(a => [a.id, `handle-${a.id}-${action.attempt}`])) });
  return { dir, defs, input, invoke, started };
}

test('offer and receipt replay are deterministic, and the kernel never writes the journal', t => {
  const f = fixture(t, [task('alpha')]);
  const first = f.invoke(undefined, { commit: false });
  assert.deepEqual(f.invoke(undefined, { commit: false }), first, 'lost plan can be regenerated');
  assert.equal(first.action.action, 'dispatch');
  assert.equal(first.action.attempt, 1);
  f.input.events.push(...first.append);
  const repeated = f.invoke();
  assert.deepEqual(repeated.action, first.action); assert.deepEqual(repeated.append, []);
  const receipt = f.started(first.action);
  const wait = f.invoke(receipt);
  assert.equal(wait.action.action, 'wait'); assert.equal(wait.action.max_s, 10);
  const replay = f.invoke(receipt);
  assert.deepEqual(replay.action, wait.action); assert.deepEqual(replay.append, []);
  assert.deepEqual(f.invoke().append, []);
  f.input.files = ['out/alpha.txt'];
  const done = f.invoke(); assert.equal(done.action.action, 'done');
  assert.deepEqual(f.invoke().append, []);
  assert.equal(fs.existsSync(path.join(f.dir, 'events.jsonl')), false);
});

test('budgets start with a dispatch receipt, not when an offer is returned', t => {
  const f = fixture(t, [task('alpha')]);
  const action = f.invoke().action;
  f.input.now = at(90);
  assert.deepEqual(f.invoke().action, action);
  assert.equal(f.invoke(f.started(action)).action.max_s, 10);
  f.input.now = at(99); assert.equal(f.invoke().action.max_s, 1);
  f.input.now = at(100); assert.equal(f.invoke().action.action, 'cancel');
});

test('partial fan-out retry cancels only missing jobs and requires cleanup before redispatch', t => {
  const f = fixture(t, [task('batch', { agents: [job('alpha'), job('beta')], timeout: 'continue' })]);
  const launch = f.invoke().action; f.invoke(f.started(launch));
  f.input.files = ['out/alpha.txt', 'out/beta.claims']; f.input.now = at(10);
  const cancel = f.invoke().action;
  assert.equal(cancel.action, 'cancel'); assert.deepEqual(cancel.handles, { beta: 'handle-beta-1' });
  assert.deepEqual(f.invoke().action, cancel);
  const cleanup = f.invoke({ id: cancel.id, status: 'cancelled' }).action;
  assert.equal(cleanup.action, 'cleanup'); assert.deepEqual(cleanup.files, ['out/beta.txt', 'out/beta.claims']);
  // Cancellation itself never removes files or authorizes a second writer.
  assert.deepEqual(f.invoke().action, cleanup);
  f.invoke({ id: cleanup.id, status: 'completed' }, { error: /cleanup.*exist/i });
  f.input.files = ['out/alpha.txt'];
  const retry = f.invoke({ id: cleanup.id, status: 'completed' }).action;
  assert.equal(retry.action, 'dispatch'); assert.equal(retry.attempt, 2);
  assert.deepEqual(retry.agents.map(a => a.id), ['beta']);
  f.invoke(f.started(retry)); f.input.now = at(20);
  const cancel2 = f.invoke().action; assert.equal(cancel2.action, 'cancel');
  const clean2 = f.invoke({ id: cancel2.id, status: 'cancelled' }).action;
  assert.equal(f.invoke({ id: clean2.id, status: 'completed' }).action.action, 'done');
});

test('exhaustion stops after two attempts, and unavailable cancellation stops without cleanup', t => {
  const f = fixture(t, [task('alpha', { retries: 0 })]);
  const a = f.invoke().action; f.invoke(f.started(a)); f.input.now = at(10);
  const c = f.invoke().action;
  const result = f.invoke({ id: c.id, status: 'unavailable' });
  assert.equal(result.action.action, 'stop'); assert.match(result.action.reason, /cancellation-unavailable/);
  assert.deepEqual(f.invoke().action, result.action);
  const g = fixture(t, [task('alpha', { retries: 1 })]);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const a = g.invoke().action; assert.equal(a.attempt, attempt);
    g.invoke(g.started(a)); g.input.now = at(attempt * 10);
    const c = g.invoke().action; const clean = g.invoke({ id: c.id, status: 'cancelled' }).action;
    const next = g.invoke({ id: clean.id, status: 'completed' }).action;
    if (attempt === 2) { assert.equal(next.action, 'stop'); assert.match(next.reason, /alpha.*no-output/); }
  }
});

test('sidecar budget starts at the first join wait and missing sidecar may continue', t => {
  const f = fixture(t, [task('side', { sidecar: true, clock: 'join', retries: 0, timeout: 'continue' }), task('main'), { name: 'join-side', kind: 'join', task: 'side' }]);
  const side = f.invoke().action;
  const main = f.invoke(f.started(side)).action;
  assert.equal(main.phase, 'main');
  f.input.now = at(100); f.invoke(f.started(main)); f.input.files = ['out/main.txt'];
  const wait = f.invoke().action;
  assert.equal(wait.phase, 'side'); assert.equal(wait.max_s, 10);
  f.input.now = at(109); assert.equal(f.invoke().action.max_s, 1);
  f.input.now = at(110); const cancel = f.invoke().action;
  const cleanup = f.invoke({ id: cancel.id, status: 'cancelled' }).action;
  assert.equal(f.invoke({ id: cleanup.id, status: 'completed' }).action.action, 'done');
});

test('ready outputs win at the deadline and waits never exceed 540 seconds', t => {
  const f = fixture(t, [task('alpha', { budget_s: 1800 })]);
  const a = f.invoke().action; assert.equal(f.invoke(f.started(a)).action.max_s, 540);
  f.input.now = at(1800); f.input.files = ['out/alpha.txt'];
  assert.equal(f.invoke().action.action, 'done');
});

test('exec uses argv and an exit marker; commands have explicit receipts and failure results', t => {
  const f = fixture(t, [
    { name: 'collect', kind: 'exec', argv: ['binary', 'literal; $HOME'], files: ['exit'], owned: ['exit', 'log'], budget_s: null, retries: 0, timeout: 'stop' },
    { name: 'transform', kind: 'command', argv: ['binary', 'with spaces'], replay: 'safe', accept_exit: [0] },
  ]);
  const a = f.invoke().action; assert.equal(a.action, 'exec'); assert.deepEqual(a.argv, ['binary', 'literal; $HOME']);
  assert.equal(f.invoke(f.started(a)).action.action, 'wait');
  f.input.now = at(9000); assert.equal(f.invoke().action.action, 'wait');
  f.input.files = ['exit']; const cmd = f.invoke().action;
  assert.equal(cmd.action, 'command'); assert.equal(cmd.replay, 'safe');
  const end = f.invoke({ id: cmd.id, status: 'completed', exit_code: 1 }).action;
  assert.equal(end.action, 'stop'); assert.match(end.reason, /transform.*exit 1/);
});

test('uncertain external launches stop instead of starting another worker', t => {
  const f = fixture(t, [task('alpha')]); const a = f.invoke().action;
  const r = f.invoke({ id: a.id, status: 'uncertain' });
  assert.equal(r.action.action, 'stop'); assert.match(r.action.reason, /uncertain-launch/);
});

test('receipts reject unknown IDs, missing handles, future times and contradictions without advancing', t => {
  const f = fixture(t, [task('alpha')]); const a = f.invoke().action;
  f.invoke({ id: 'unknown', status: 'started', handles: {} }, { error: /receipt/i });
  f.invoke({ id: a.id, status: 'started', handles: {} }, { error: /handles/i });
  f.invoke({ ...f.started(a), at: at(100) }, { error: /receipt.*time/i });
  f.invoke(f.started(a));
  f.invoke({ ...f.started(a), handles: { alpha: 'different' } }, { error: /contradict/i });
  assert.equal(f.invoke().action.action, 'wait');
});

test('layered named units replace whole and retain ordering; duplicate names in a file fail', t => {
  const f = fixture(t, [task('alpha'), task('beta')], [{ version: 1, phases: [task('alpha', { budget_s: 20, retries: 0 })], templates: [] }]);
  const a = f.invoke().action;
  assert.equal(a.phase, 'alpha'); assert.equal(f.invoke(f.started(a)).action.max_s, 20);
  f.input.files = ['out/alpha.txt']; assert.equal(f.invoke().action.phase, 'beta');
  const g = fixture(t, [task('alpha'), task('alpha')]); g.invoke(undefined, { error: /duplicate/i });
});

test('definition changes and foreign or corrupted journals are rejected, not rebound', t => {
  const f = fixture(t, [task('alpha')]); f.invoke();
  const bytes = fs.readFileSync(f.defs[0], 'utf8');
  fs.writeFileSync(f.defs[0], bytes.replace('"budget_s":10', '"budget_s":11'));
  f.invoke(undefined, { error: /definition.*changed/i });
  fs.writeFileSync(f.defs[0], bytes);
  f.input.run_id = 'different'; f.invoke(undefined, { error: /run.*identity/i });
  f.input.run_id = 'synthetic-run'; f.input.events[0].data.cursor = 99;
  f.invoke(undefined, { error: /event.*digest/i });
});

test('invalid paths, overlapping ownership and orphan sidecars fail before proposing events', t => {
  for (const phases of [
    [task('alpha', { agents: [job('alpha', { owned: ['../escape'] })] })],
    [task('alpha', { agents: [job('alpha'), job('beta', { files: ['out/alpha.txt'], owned: ['out/alpha.txt'] })] })],
    [task('alpha', { sidecar: true, clock: 'join' })],
    [{ name: 'join', kind: 'join', task: 'missing' }],
    [task('alpha', { budget_s: -1 })],
    [task('alpha', { unexpected: true })],
  ]) { const f = fixture(t, phases); f.invoke(undefined, { error: /definition/i }); }
});

test('new runs refuse stale owned files and do not emit a dispatch', t => {
  const f = fixture(t, [task('alpha')]); f.input.files = ['out/alpha.claims'];
  const r = f.invoke(); assert.equal(r.action.action, 'stop'); assert.match(r.action.reason, /existing-output/);
});

test('journal restoration at every transition is equivalent to uninterrupted progression', t => {
  const f = fixture(t, [task('alpha'), { name: 'format', kind: 'command', argv: ['format'], replay: 'never' }]);
  const step = receipt => {
    const planned = f.invoke(receipt, { commit: false });
    // Simulate a crash before commit, and after journal commit but before delivery.
    assert.deepEqual(f.invoke(receipt, { commit: false }), planned);
    f.input.events.push(...planned.append);
    const restored = f.invoke(receipt);
    assert.deepEqual(restored.action, planned.action); assert.deepEqual(restored.append, []);
    return planned.action;
  };
  const a = step(); step(f.started(a)); f.input.files = ['out/alpha.txt'];
  const cmd = step(); assert.equal(cmd.action, 'command');
  assert.equal(step({ id: cmd.id, status: 'completed', exit_code: 0 }).action, 'done');
});

test('symlink entrypoint and no-argument usage work; engine has no review vocabulary or imports', t => {
  const f = fixture(t, [task('alpha')]);
  const link = path.join(f.dir, 'plan.mjs'); fs.symlinkSync(cli, link);
  assert.equal(f.invoke(undefined, { cli: link }).action.action, 'dispatch');
  const empty = spawnSync(process.execPath, [link], { encoding: 'utf8' });
  assert.equal(empty.status, 2); assert.match(empty.stderr, /usage/);
  for (const name of fs.readdirSync(path.dirname(cli)).filter(x => x.endsWith('.mjs'))) {
    const source = fs.readFileSync(path.join(path.dirname(cli), name), 'utf8');
    assert.doesNotMatch(source, /\b(questions|settle|refute|triage|teach|explain|postable)\b|ledger\.md|findings\.json|review\.md/);
    for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) assert.ok(match[1].startsWith('node:') || match[1].startsWith('./'), match[1]);
  }
});

test('a successful fan-out output disappearing during a retry stops instead of claiming completion', t => {
  const f = fixture(t, [task('batch', { agents: [job('alpha'), job('beta')] })]);
  const a = f.invoke().action; f.invoke(f.started(a));
  f.input.files = ['out/alpha.txt']; f.input.now = at(10);
  const c = f.invoke().action; const cleanup = f.invoke({ id: c.id, status: 'cancelled' }).action;
  const retry = f.invoke({ id: cleanup.id, status: 'completed' }).action; f.invoke(f.started(retry));
  f.input.files = ['out/beta.txt'];
  const end = f.invoke().action;
  assert.equal(end.action, 'stop'); assert.match(end.reason, /completed-output-missing/);
});

test('stop carries live sidecar handles for host cleanup, and never claims cancellation happened', t => {
  const f = fixture(t, [task('side', { sidecar: true, clock: 'join' }), { name: 'build', kind: 'command', argv: ['build'], replay: 'never' }, { name: 'join-side', kind: 'join', task: 'side' }]);
  const a = f.invoke().action; const cmd = f.invoke(f.started(a)).action;
  const end = f.invoke({ id: cmd.id, status: 'completed', exit_code: 9 }).action;
  assert.equal(end.action, 'stop');
  assert.deepEqual(end.active, [{ phase: 'side', handles: { side: 'handle-side-1' } }]);
});

test('receipt fields are specific to the action, not silently ignored', t => {
  const f = fixture(t, [task('alpha')]); const a = f.invoke().action;
  f.invoke({ ...f.started(a), exit_code: 0 }, { error: /receipt.*field/i });
  assert.deepEqual(f.invoke().action, a);
});
