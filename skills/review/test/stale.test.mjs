import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const state = path.join(here, '..', 'scripts', 'state.mjs');
const awaitJs = path.join(here, '..', 'scripts', 'await.mjs');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-home-'));
const baseEnv = { ...process.env, HUD_ROOT: '/hud', HOME: home };
delete baseEnv.CLAUDE_CODE_SESSION_ID;
delete baseEnv.CLAUDE_PID;
const st = (dir, args, extra = {}) => spawnSync(process.execPath, [state, dir, ...args], { encoding: 'utf8', env: { ...baseEnv, ...extra } });
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const newRun = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-stale-')), 'raw');
const ago = (ms) => new Date(Date.now() - ms).toISOString();
// Rewrite every event's time, as if the run's last write happened `ms` ago.
const age = (dir, ms) => {
  const p = path.join(dir, 'events.jsonl');
  const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => ({ ...JSON.parse(l), at: ago(ms) }));
  fs.writeFileSync(p, lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
};

test('an open run quiet past the stale limit is abandoned and taken over', () => {
  const dir = newRun();
  assert.equal(st(dir, ['init', '--pending', 'pr=o/r#1']).status, 0);
  age(dir, 30 * 60_000);
  const r = st(dir, ['init', '--pending', '--new', 'pr=o/r#1']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /stale: no activity for 30m/);
  assert.equal(read(dir).phase, 'pending', 'the new run is open');
  const history = fs.readFileSync(path.join(dir, 'runs', 'history.jsonl'), 'utf8');
  assert.match(history, /"ended":"/, 'the stale run was archived as ended');
});

test('a young open run is still refused, and the refusal says when it will be taken over', () => {
  const dir = newRun();
  assert.equal(st(dir, ['init', '--pending', 'pr=o/r#1']).status, 0);
  age(dir, 5 * 60_000);
  const r = st(dir, ['init', '--pending', '--new', 'pr=o/r#2']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /last active 5m ago; init --pending takes it over once quiet for 20m/);
  assert.equal(read(dir).pr, 1, 'the open run is untouched');
});

test('a fresh heartbeat keeps an old-looking run alive', () => {
  const dir = newRun();
  assert.equal(st(dir, ['init', '--pending', 'pr=o/r#1']).status, 0);
  age(dir, 60 * 60_000);
  fs.writeFileSync(path.join(dir, 'heartbeat'), 'now\n');
  assert.notEqual(st(dir, ['init', '--pending', '--new', 'pr=o/r#2']).status, 0, 'heartbeat 0m old: refused');
  const old = new Date(Date.now() - 45 * 60_000);
  fs.utimesSync(path.join(dir, 'heartbeat'), old, old);
  assert.equal(st(dir, ['init', '--pending', '--new', 'pr=o/r#2']).status, 0, 'heartbeat 45m old: taken over');
});

test('REVIEW_STALE_MINUTES sets the limit', () => {
  const dir = newRun();
  assert.equal(st(dir, ['init', '--pending', 'pr=o/r#1']).status, 0);
  age(dir, 3 * 60_000);
  assert.equal(st(dir, ['init', '--pending', '--new', 'pr=o/r#2'], { REVIEW_STALE_MINUTES: '2' }).status, 0);
});

test('await.mjs exits 0 once the files exist, and beats the heartbeat while it waits', async () => {
  const dir = newRun();
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, [awaitJs, dir, 'a', 'sub/b', '--max', '30']);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  // Wait for the first beat rather than a fixed sleep: under a loaded suite
  // the child can take well over half a second just to start.
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(path.join(dir, 'heartbeat')) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(path.join(dir, 'heartbeat')), 'heartbeat written at start');
  fs.writeFileSync(path.join(dir, 'a'), '');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'b'), '');
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0);
  assert.match(out, /^ready: a sub\/b/);
});

test('await.mjs exits 3 at --max and names what is missing', () => {
  const dir = newRun();
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync(process.execPath, [awaitJs, dir, 'never', '--max', '1'], { encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.match(r.stdout, /still waiting after 1s for: never; run await.mjs again/);
});

test('await.mjs --budget caps the wait across calls and exits 4, then starts fresh', () => {
  const dir = newRun();
  fs.mkdirSync(dir, { recursive: true });
  const call = (...a) => spawnSync(process.execPath, [awaitJs, dir, 'never', ...a], { encoding: 'utf8' });
  // first call records the start and runs out its --max before the budget
  assert.equal(call('--max', '1', '--budget', '3').status, 3);
  assert.ok(fs.readdirSync(path.join(dir, '.await')).length === 1, 'the budget start is recorded');
  // the next call counts from that recorded start, so it gives up
  const spent = call('--max', '5', '--budget', '2');
  assert.equal(spent.status, 4);
  assert.match(spent.stdout, /gave up after \d+s \(budget 2s\) waiting for: never/);
  assert.equal(fs.readdirSync(path.join(dir, '.await')).length, 0, 'exit 4 clears the record');
  // a re-dispatched phase gets a fresh budget
  assert.equal(call('--max', '1', '--budget', '60').status, 3);
});

test('await.mjs --budget clears its record on success', () => {
  const dir = newRun();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'done'), '');
  const r = spawnSync(process.execPath, [awaitJs, dir, 'done', '--budget', '60'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(fs.readdirSync(path.join(dir, '.await')).length, 0);
});
