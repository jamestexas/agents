// skills/review/data/checks.json is the canonical check and bot rule: the
// review scripts and the hud's pull-request command both read it at runtime.
// These pin this side to the file; the hud keeps a test of its own against
// the same examples.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_GATED, classifyChecks } from '../scripts/freshness.mjs';
import { BOT_LOGIN_RE, isBot, isBotLogin } from '../scripts/bots.mjs';

const script = fileURLToPath(new URL('../scripts/freshness.mjs', import.meta.url));
const DATA = JSON.parse(fs.readFileSync(new URL('../data/checks.json', import.meta.url), 'utf8'));

test('the data file carries every field its readers need', () => {
  assert.equal(DATA.schema, 'review.checks/1');
  assert.equal(typeof DATA.review_gated, 'string');
  assert.equal(typeof DATA.review_gated_flags, 'string');
  for (const k of ['failing_states', 'passing_states', 'bot_login_suffixes', 'bot_login_names']) assert.ok(Array.isArray(DATA[k]) && DATA[k].length, k);
});

test('REVIEW_GATED is built from the data file, flags included', () => {
  assert.equal(REVIEW_GATED.source, new RegExp(DATA.review_gated, DATA.review_gated_flags).source);
  assert.equal(REVIEW_GATED.flags, DATA.review_gated_flags);
  for (const n of DATA.examples.review_gated) assert.equal(REVIEW_GATED.test(n), true, n);
  for (const n of DATA.examples.not_review_gated) assert.equal(REVIEW_GATED.test(n), false, n);
});

test('classifyChecks fails exactly the data file\'s failing states and drops its passing ones', () => {
  const checks = [...DATA.failing_states, ...DATA.passing_states, 'PENDING', 'QUEUED'].map((state) => ({ name: `job-${state}`, state }));
  const r = classifyChecks(checks);
  assert.deepEqual(r.failing, DATA.failing_states.map((s) => `job-${s}`));
  assert.deepEqual(r.pending, ['job-PENDING', 'job-QUEUED']);
  assert.deepEqual(r.awaitingReview, []);
  // A review-gated name is set apart whatever its state.
  assert.deepEqual(classifyChecks(DATA.examples.review_gated.map((name) => ({ name, state: 'FAILURE' }))).awaitingReview, DATA.examples.review_gated);
});

test('bots.mjs reads its login rule from the data file', () => {
  for (const l of DATA.examples.bot) assert.equal(isBotLogin(l), true, l);
  for (const l of DATA.examples.person) assert.equal(isBotLogin(l), false, l);
  assert.equal(BOT_LOGIN_RE.flags.includes('i'), true);
  // The flags a context or activity item carries still count, whatever the login.
  assert.equal(isBot({ author: 'octo-cat', is_bot: true }), true);
  assert.equal(isBot({ author: 'octo-cat', bot: true }), true);
  assert.equal(isBot({ author: 'octo-cat' }), false);
});

test('FRESHNESS_REVIEW_GATED still overrides the data file when freshness.mjs runs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-data-'));
  try {
    const mk = (dir, checks) => {
      fs.mkdirSync(path.join(dir, 'evidence', 'pr'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'evidence', 'probes', 'core'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'evidence', 'target.json'), JSON.stringify({ head: 'aaa' }));
      fs.writeFileSync(path.join(dir, 'evidence', 'pr', 'context.json'), JSON.stringify({ generated_at: '2026-01-01T10:00:00Z', reviews: { items: [] }, threads: { items: [] } }));
      fs.writeFileSync(path.join(dir, 'evidence', 'manifest.json'), JSON.stringify({ probes: [{ name: 'core/pr-checks', status: 'RAN' }] }));
      fs.writeFileSync(path.join(dir, 'evidence', 'probes', 'core', 'pr-checks.out'), JSON.stringify(checks));
    };
    const run = path.join(tmp, 'run'); const recheck = path.join(tmp, 'recheck');
    mk(run, []);
    mk(recheck, [{ name: 'codeowners', state: 'FAILURE' }]);
    const read = (env) => {
      const r = spawnSync(process.execPath, [script, run, recheck], { encoding: 'utf8', env: { ...process.env, ...env } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return JSON.parse(fs.readFileSync(path.join(run, 'work', 'freshness.json'), 'utf8')).checks;
    };
    const { FRESHNESS_REVIEW_GATED: _, ...clean } = process.env;
    assert.deepEqual(read({ ...clean, FRESHNESS_REVIEW_GATED: '' }).awaiting_review, ['codeowners'], 'the data file sets it apart');
    assert.deepEqual(read({ FRESHNESS_REVIEW_GATED: '^never$' }).failing, ['codeowners'], 'the override wins');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a change to the data file changes what freshness.mjs and bots.mjs decide: the file is read, not mirrored', async () => {
  // A copy of the scripts beside an edited data file: nothing else differs.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-data-copy-'));
  try {
    fs.cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), path.join(tmp, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'data'));
    const edited = { ...DATA, review_gated: '^merge-queue$', failing_states: ['FAILURE'], bot_login_suffixes: ['-robot'], bot_login_names: ['buildkeeper'] };
    fs.writeFileSync(path.join(tmp, 'data', 'checks.json'), JSON.stringify(edited));
    const fresh = await import(new URL(`file://${path.join(tmp, 'scripts', 'freshness.mjs')}`).href);
    const bots = await import(new URL(`file://${path.join(tmp, 'scripts', 'bots.mjs')}`).href);
    const r = fresh.classifyChecks([{ name: 'merge-queue', state: 'FAILURE' }, { name: 'codeowners', state: 'FAILURE' }, { name: 'lint', state: 'ERROR' }]);
    assert.deepEqual(r, { failing: ['codeowners'], pending: ['lint'], awaitingReview: ['merge-queue'] });
    assert.equal(bots.isBotLogin('deploy-robot'), true);
    assert.equal(bots.isBotLogin('buildkeeper-two'), true);
    assert.equal(bots.isBotLogin('helper[bot]'), false, 'only the edited suffixes count');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
