// Static golden data is reviewed by humans, never generated from the sequencer.
// This test checks the delivered files/CI contract, not implementation internals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '../../..');
const fixtures = path.join(import.meta.dirname, 'fixtures/sequences');
const required = ['default', 'light', 'fast', 'zero-candidates', 'full-rereview', 'prior-only', 'engage', 'several-prs', 'head-moved', 'reader-misses-twice', 'resume-pending', 'resume-evidence', 'resume-rendered', 'resume-posted', ...['questions', 'settle', 'refute', 'triage', 'teach'].flatMap(p => [`resume-${p}-dispatch`, `resume-${p}-closing`]), ...['questions', 'refute', 'triage', 'teach', 'explain'].map(p => `${p}-no-output`)];
const read = (name) => JSON.parse(fs.readFileSync(path.join(fixtures, `${name}.json`), 'utf8'));
const commandNames = (doc) => doc.transcript.filter(x => x.command).map(x => path.basename(x.command.argv[1] ?? ''));
const dispatches = (doc) => doc.transcript.filter(x => x.action?.action === 'dispatch').flatMap(x => x.action.agents.map(a => a.id));

test('every requested shape has a standalone sourced golden transcript', () => {
  assert.deepEqual(fs.readdirSync(fixtures).filter(f => f.endsWith('.json')).sort(), required.map(n => `${n}.json`).sort());
  for (const name of required) {
    const d = read(name);
    assert.equal(d.schema, 'review.sequence/0');
    assert.equal(d.shape, name);
    assert.ok(d.assumptions.length && d.transcript.length, name);
    assert.equal(new Set(d.transcript.map(s => s.id)).size, d.transcript.length, name);
    for (const row of d.transcript) {
      assert.ok(row.source, `${name}: ${row.id} needs its source`);
      assert.equal(['command', 'action', 'operation'].filter(k => Object.hasOwn(row, k)).length, 1, row.id);
      if (row.command) {
        assert.ok(Array.isArray(row.command.argv) && row.command.argv.every(x => typeof x === 'string'));
        for (const arg of row.command.argv) if (arg.startsWith('{skill}/scripts/')) assert.ok(fs.existsSync(path.join(root, 'skills/review', arg.replace('{skill}/', ''))), arg);
      }
      if (row.action) {
        assert.ok(['exec', 'dispatch', 'wait', 'done', 'stop'].includes(row.action.action));
        for (const a of row.action.agents ?? []) {
          assert.ok(a.id && a.prompt_file);
          assert.ok(fs.existsSync(path.join(root, 'skills/review', a.template)), a.template);
          assert.ok(a.bindings && a.model !== undefined && a.effort !== undefined);
        }
      }
      for (const question of row.questions ?? []) assert.ok(d.questions.includes(question), question);
    }
    assert.ok(['done', 'stop'].includes(d.transcript.at(-1).action?.action), name);
  }
});

test('goldens preserve the model phase order and the independent explain sidecar', () => {
  assert.deepEqual(dispatches(read('default')), ['explain', 'questions', 'reader-git', 'reader-probes', 'reader-pr', 'refute', 'triage', 'teach']);
  for (const n of ['light', 'zero-candidates']) assert.deepEqual(dispatches(read(n)), ['explain', 'questions', 'reader-git', 'reader-probes', 'reader-pr', 'teach']);
  assert.deepEqual(dispatches(read('fast')), ['questions', 'reader-git', 'reader-probes', 'reader-pr']);
  for (const n of ['light', 'fast', 'zero-candidates']) assert.ok(commandNames(read(n)).includes('passthrough.mjs'));
  for (const n of ['default', 'light', 'fast', 'zero-candidates']) {
    const commands = commandNames(read(n));
    assert.ok(commands.indexOf('render.mjs') < commands.indexOf('check.mjs'));
    assert.ok(!commands.includes('post.mjs'));
  }
});

test('goldens pin wait budgets, one retry, and missing-reader continuation', () => {
  const waits = read('default').transcript.filter(s => s.action?.action === 'wait').map(s => s.action);
  assert.deepEqual(waits.map(w => w.budget_s ?? null), [null, 1800, 2700, 1800, 1800, 1800, 1800]);
  assert.ok(waits.every(w => w.max_s === 540));
  for (const phase of ['questions', 'refute', 'triage', 'teach']) {
    const d = read(`${phase}-no-output`);
    assert.equal(dispatches(d).filter(x => x === phase).length, 2);
    assert.equal(d.transcript.at(-1).action.reason, `${phase}-no-output`);
    assert.ok(d.transcript.some(x => x.command?.argv.includes('fail')));
  }
  const deadReader = read('reader-misses-twice');
  assert.equal(dispatches(deadReader).filter(x => x === 'reader-pr').length, 2);
  assert.equal(dispatches(deadReader).filter(x => x === 'reader-git').length, 1);
  assert.ok(commandNames(deadReader).includes('merge-decisions.mjs'));
  assert.equal(deadReader.transcript.at(-1).action.action, 'done');
  assert.ok(commandNames(read('explain-no-output')).includes('review-evidence.sh'));
  assert.ok(!commandNames(read('explain-no-output')).includes('focus-map.mjs'));
});

test('resume and re-review files explicitly retain unresolved decisions', () => {
  for (const name of ['prior-only', 'resume-settle-dispatch', 'resume-teach-closing']) assert.ok(read(name).questions.length, name);
  const multi = read('several-prs').transcript;
  const launches = multi.map((r, i) => r.action?.action === 'exec' ? i : -1).filter(i => i >= 0);
  const firstWait = multi.findIndex(r => r.action?.action === 'wait');
  assert.equal(launches.length, 2);
  assert.ok(launches.every(i => i < firstWait));
});

test('CI runs the review suite for all three machinery paths, with SHA-pinned actions', () => {
  const yaml = (file) => {
    const r = spawnSync('yq', ['-o=json', '.', path.join(root, '.github/workflows', file)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${r.error ?? ''} ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  const review = yaml('review.yml');
  assert.equal(review.permissions.contents, 'read');
  for (const event of ['pull_request', 'push']) for (const p of ['skills/review/**', 'scripts/**', '_shared/**', '.github/workflows/review.yml']) assert.ok(review.on[event].paths.includes(p), `${event}: ${p}`);
  assert.ok(Object.values(review.jobs).some(job => job.steps.some(s => s.run?.includes('bash skills/review/test/run.sh'))));
  for (const job of Object.values(review.jobs)) for (const step of job.steps) if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
  const hud = yaml('hud.yml');
  for (const event of ['pull_request', 'push']) assert.ok(hud.on[event].paths.includes('skills/review/data/checks.json'));
});

test('multi-PR evidence argv retains the repo-dir flag and each PR identity', () => {
  const launches = read('several-prs').transcript.filter(r => r.action?.action === 'exec');
  for (const [i, row] of launches.entries()) {
    assert.deepEqual(row.action.argv, ['bash', '{skill}/scripts/review-evidence.sh', '--pr', `example/replay#${i + 1}`, '--repo-dir', '{clone}', '--out', `{run${i + 1}}`]);
  }
});
