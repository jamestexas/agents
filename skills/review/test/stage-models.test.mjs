import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { resolve, resolveAll, defaults } from '../scripts/stage-models.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'scripts', 'stage-models.mjs');
const state = path.join(here, '..', 'scripts', 'state.mjs');
const clean = (extra = {}) => {
  const env = { PATH: '/nonexistent', HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'rv-home-')), HUD_ROOT: '/hud', ...extra };
  return env;
};

test('defaults: judgment stages on opus at medium, scoped stages on sonnet', () => {
  const all = resolveAll({});
  assert.deepEqual(all.questions, { model: 'opus', effort: 'medium' });
  assert.deepEqual(all.triage, { model: 'opus', effort: 'medium' });
  for (const s of ['settle', 'refute', 'teach', 'explain']) assert.deepEqual(all[s], { model: 'sonnet', effort: null }, s);
  assert.deepEqual(Object.keys(all), Object.keys(defaults()));
});

test('a stage override changes only that stage', () => {
  const env = { REVIEW_MODEL_REFUTE: 'opus', REVIEW_EFFORT_REFUTE: 'high', REVIEW_EFFORT_TRIAGE: 'default' };
  assert.deepEqual(resolve('refute', env), { stage: 'refute', model: 'opus', effort: 'high' });
  assert.deepEqual(resolve('triage', env), { stage: 'triage', model: 'opus', effort: null }, 'default clears the effort');
  assert.deepEqual(resolve('settle', env), { stage: 'settle', model: 'sonnet', effort: null });
  assert.deepEqual(resolve('teach', { REVIEW_MODEL_TEACH: 'inherit' }), { stage: 'teach', model: null, effort: null });
});

test('REVIEW_MODELS=inherit restores the session model everywhere, and stage overrides still apply on top', () => {
  const all = resolveAll({ REVIEW_MODELS: 'inherit' });
  for (const [s, v] of Object.entries(all)) assert.deepEqual(v, { model: null, effort: null }, s);
  assert.equal(resolve('settle', { REVIEW_MODELS: 'inherit', REVIEW_MODEL_SETTLE: 'haiku' }).model, 'haiku');
});

test('a bad value or stage is refused, never defaulted', () => {
  assert.throws(() => resolve('settle', { REVIEW_MODEL_SETTLE: 'sonet' }), /REVIEW_MODEL_SETTLE=sonet/);
  assert.throws(() => resolve('settle', { REVIEW_EFFORT_SETTLE: 'medum' }), /REVIEW_EFFORT_SETTLE=medum/);
  assert.throws(() => resolve('settle', { REVIEW_MODELS: 'opus' }), /only "inherit"/);
  assert.throws(() => resolve('reader', {}), /unknown stage reader/);
  const r = spawnSync(process.execPath, [cli, 'settle'], { encoding: 'utf8', env: clean({ REVIEW_MODEL_SETTLE: 'gpt' }) });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /expected one of opus, sonnet, haiku, inherit/);
});

test('the CLI prints one JSON line the orchestrator can pass straight to a dispatch', () => {
  const r = spawnSync(process.execPath, [cli, 'questions'], { encoding: 'utf8', env: clean() });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { stage: 'questions', model: 'opus', effort: 'medium' });
  const all = spawnSync(process.execPath, [cli, '--all'], { encoding: 'utf8', env: clean({ REVIEW_MODEL_SETTLE: 'haiku' }) });
  assert.equal(JSON.parse(all.stdout).settle.model, 'haiku');
});

const copyGood = () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-models-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  return dir;
};

test('init records the resolved table in state.json, so two runs can be compared', () => {
  const dir = copyGood();
  const r = spawnSync(process.execPath, [state, dir, 'init'], { encoding: 'utf8', env: clean({ REVIEW_MODEL_REFUTE: 'opus' }) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.deepEqual(s.models.refute, { model: 'opus', effort: null });
  assert.deepEqual(s.models.triage, { model: 'opus', effort: 'medium' });
});

test('init refuses a bad override before the run starts', () => {
  const dir = copyGood();
  const r = spawnSync(process.execPath, [state, dir, 'init'], { encoding: 'utf8', env: clean({ REVIEW_EFFORT_TEACH: 'huge' }) });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /REVIEW_EFFORT_TEACH=huge/);
  assert.equal(fs.existsSync(path.join(dir, 'state.json')) && JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).phase === 'evidence', false);
});
