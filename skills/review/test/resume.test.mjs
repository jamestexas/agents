import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { resumePlan, fold } from '../scripts/runstate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const state = path.join(here, '..', 'scripts', 'state.mjs');
const HEAD = 'a'.repeat(40);

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-home-'));
// A fake gh that answers `gh pr view` with $FAKE_HEAD.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-bin-'));
fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\n[ -n "$FAKE_HEAD" ] || exit 1\necho "$FAKE_HEAD"\n', { mode: 0o755 });
const baseEnv = { ...process.env, HUD_ROOT: '/hud', HOME: home, PATH: `${bin}:${process.env.PATH}`, FAKE_HEAD: HEAD };
delete baseEnv.CLAUDE_CODE_SESSION_ID;
delete baseEnv.CLAUDE_PID;
const st = (dir, args, extra = {}) => spawnSync(process.execPath, [state, dir, ...args], { encoding: 'utf8', env: { ...baseEnv, ...extra } });
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const age = (dir, ms) => {
  const p = path.join(dir, 'events.jsonl');
  const at = new Date(Date.now() - ms).toISOString();
  const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => ({ ...JSON.parse(l), at }));
  fs.writeFileSync(p, lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
};

// A run that died in refute: refute's sub-agent wrote its file, and phase 2's
// `output` was never recorded.
const deadInRefute = ({ engine = false } = {}) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-resume-')), 'raw');
  assert.equal(st(dir, ['init', '--pending', 'pr=o/r#7']).status, 0);
  if (engine) {
    const config = JSON.stringify({ version: 1, run_id: 'run-1', pr: 'o/r#7', note: '/hud/note.md' });
    const r = spawnSync(process.execPath, [state, dir, 'engine-start'], { encoding: 'utf8', env: baseEnv, input: config });
    assert.equal(r.status, 0, r.stderr);
  }
  put(dir, 'evidence/target.json', JSON.stringify({ repo: 'o/r', pr: 7, head: HEAD, base: 'main' }));
  assert.equal(st(dir, ['init', 'mode=default', 'viewer=me']).status, 0);
  put(dir, 'work/ledger.md', '| # | Q |\n|---|---|\n| 1 | a |\n| 2 | b |\n');
  for (const args of [['phase', 'questions'], ['phase', 'settle']]) assert.equal(st(dir, args).status, 0);
  put(dir, 'work/candidates.md', '- row 1: c1\n- row 2: c2\n');
  for (const args of [['output', 'settle'], ['phase', 'refute']]) assert.equal(st(dir, args).status, 0);
  put(dir, 'work/refutations.md', '| F | V |\n|---|---|\n| 1 | stands |\n');
  age(dir, 60 * 60_000);
  return dir;
};

test('a stale run at the same head is resumed, not abandoned, and missed outputs are backfilled', () => {
  const dir = deadInRefute();
  const r = st(dir, ['init', '--pending', '--new', 'pr=o/r#7']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^RESUME phase=refute step=closing idle=60m/);
  assert.match(r.stdout, /backfilled output: questions/);
  const s = read(dir);
  assert.equal(s.ended, null, 'still open');
  assert.equal(s.phase, 'refute');
  assert.equal(s.outputs.questions.rows, 2);
  assert.equal(s.resumed.length, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'runs')), 'nothing archived');
  assert.ok(fs.existsSync(path.join(dir, 'work', 'refutations.md')), 'work kept');
  // the resumed run carries on through the normal ops
  assert.equal(st(dir, ['output', 'refute']).status, 0);
  assert.equal(st(dir, ['phase', 'triage']).status, 0);
});

test('a resumed run whose sub-agent wrote nothing is told to dispatch it again', () => {
  const dir = deadInRefute();
  fs.rmSync(path.join(dir, 'work', 'refutations.md'));
  const r = st(dir, ['init', '--pending', '--new', 'pr=o/r#7']);
  assert.match(r.stdout, /step=dispatch/);
  assert.match(r.stdout, /work\/refutations\.md is missing; dispatch refute/);
});

const resumes = (dir) => fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.op === 'resume');

test('a pre-engine run\'s resume event keeps its shape', () => {
  const dir = deadInRefute();
  assert.equal(st(dir, ['init', '--pending', '--new', 'pr=o/r#7']).status, 0);
  assert.deepEqual(resumes(dir).map((e) => e.data), [{ phase: 'refute', idle_m: 60 }]);
});

// The adapter acts on the event, not on the printed plan, so a takeover that
// hashed like the one before it would be dropped as a replay and lost.
test('an engine run records every stale takeover, alike or not', () => {
  const dir = deadInRefute({ engine: true });
  for (const n of [1, 2, 3]) {
    const r = st(dir, ['init', '--pending', '--new', 'pr=o/r#7']);
    assert.match(r.stdout, /^RESUME phase=refute/, r.stderr);
    assert.deepEqual(resumes(dir).map((e) => e.data), Array.from({ length: n }, (_, i) => ({ phase: 'refute', idle_m: 60, n: i + 1 })));
    age(dir, 60 * 60_000);
  }
  assert.equal(read(dir).resumed.length, 3);
});

for (const [name, args, env, why] of [
  ['the head moved', [], { FAKE_HEAD: 'b'.repeat(40) }, /head moved from aaaaaaaa to bbbbbbbb/],
  ['gh cannot read the head', [], { FAKE_HEAD: '' }, /current head could not be read/],
  ['--fresh is passed', ['--fresh'], {}, /--fresh/],
  ['the mode differs', [], {}, /mode default/],
]) {
  test(`a stale run is abandoned, not resumed, when ${name}`, () => {
    const dir = deadInRefute();
    const extra = name === 'the mode differs' ? ['mode=deep'] : [];
    const r = st(dir, ['init', '--pending', '--new', ...args, 'pr=o/r#7', ...extra], env);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /RESUME/);
    assert.match(r.stderr, why);
    assert.equal(read(dir).phase, 'pending', 'a new run started');
  });
}

test('a stale run of another PR is abandoned', () => {
  const dir = deadInRefute();
  const r = st(dir, ['init', '--pending', '--new', 'pr=o/r#8']);
  assert.match(r.stderr, /it reviews o\/r#7/);
});

test('resumePlan: a run still in pending or ended cannot be resumed', () => {
  const at = new Date().toISOString();
  const pending = fold([{ op: 'init-pending', at, data: { repo: 'o/r', pr: 1 } }]);
  assert.equal(resumePlan(pending, () => true).resumable, false);
  const ended = fold([{ op: 'init-pending', at, data: {} }, { op: 'abandon', at, data: {} }]);
  assert.equal(resumePlan(ended, () => true).resumable, false);
});

test('resumePlan: triage is closing only once both its files exist', () => {
  const at = new Date().toISOString();
  const s = fold([
    { op: 'init-pending', at, data: { repo: 'o/r', pr: 1 } },
    { op: 'init', at, data: { head: HEAD } },
    { op: 'phase', at, data: { name: 'questions' } }, { op: 'output', at, data: { phase: 'questions' } },
    { op: 'phase', at, data: { name: 'settle' } }, { op: 'output', at, data: { phase: 'settle', rows: 1 } },
    { op: 'phase', at, data: { name: 'refute' } }, { op: 'output', at, data: { phase: 'refute' } },
    { op: 'phase', at, data: { name: 'triage' } },
  ]);
  assert.equal(resumePlan(s, (f) => f === 'work/findings.json').step, 'dispatch');
  assert.equal(resumePlan(s, () => true).step, 'closing');
});
