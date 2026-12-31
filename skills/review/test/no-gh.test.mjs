// The driver when `gh` is not there.
//
// The driver reads three things from gh: the PR's head, in start's two
// branches (a new run, and a run that has ended), and the viewer's login,
// once the evidence is in. Each call accepts gh failing, and goes on without
// the answer. A gh that could not be started at all is that same case: the
// review goes on as it does when gh runs and prints nothing. It used to end
// in a TypeError at each of the three, because a program that never started
// has no output to read.
//
// Subprocess contracts, as in review-adapter.test.mjs: a temporary HOME and
// HUD_ROOT, a PATH that holds one directory, no network and no sleeps. The
// last test reads the one helper the fix is in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { command } from '../adapter/io.mjs';

const here = import.meta.dirname;
const cli = path.resolve(here, '../scripts/review.mjs');
const harness = (name) => path.join(here, 'harness', name);
const cassette = path.join(here, 'fixtures/cassettes/default');
const entries = path.join(here, 'fixtures/entries/default.json');
const STRUCTURED = ['questions', 'reader-git', 'reader-probes', 'reader-pr', 'refute', 'triage'];
const HEAD = 'a'.repeat(40);
const PR = 'example/replay#1';

// Three PATHs. `answers` is the gh the other adapter tests use. `silent` runs,
// prints nothing and fails, which every one of the three calls already took.
// `absent` is a directory with no gh in it.
const GH = {
  answers: `#!/bin/sh\ncase "$*" in\n*headRefOid*) echo ${HEAD};;\n"api user --jq .login") echo reviewer;;\n*"--json files"*) echo svc/handler.go;;\n*) exit 99;;\nesac\n`,
  silent: '#!/bin/sh\nexit 99\n',
};

function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-gh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['home', 'hud', 'clone', 'answers', 'silent', 'absent']) fs.mkdirSync(path.join(dir, d));
  for (const [name, text] of Object.entries(GH)) fs.writeFileSync(path.join(dir, name, 'gh'), text, { mode: 0o755 });
  const trace = path.join(dir, 'commands.jsonl');
  const env = (gh) => ({ HOME: path.join(dir, 'home'), HUD_ROOT: path.join(dir, 'hud'), PATH: path.join(dir, gh), REVIEW_NOW: '2026-01-01T00:00:00.000Z', REVIEW_TRACE_FILE: trace });
  const node = (gh, file, args) => spawnSync(process.execPath, [file, ...args], { cwd: path.join(dir, 'clone'), env: env(gh), encoding: 'utf8' });
  // The driver, with the named gh. It answers on stdout and exits 0, whatever it decided.
  const call = (gh, args) => {
    const r = node(gh, cli, args);
    assert.equal(r.status, 0, `review.mjs ${args.join(' ')} with gh ${gh}: exit ${r.status}\n${r.stdout}\n${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  const ok = (gh, file, args) => { const r = node(gh, file, args); assert.equal(r.status, 0, `${path.basename(file)}: ${r.stdout}\n${r.stderr}`); };
  const evidence = (gh, run) => ok(gh, harness('fake-evidence.mjs'), [cassette, run]);
  const agent = (gh, id, run) => (STRUCTURED.includes(id)
    ? ok(gh, harness('fake-entries.mjs'), [id, entries, run, 'default'])
    : ok(gh, harness('fake-agent.mjs'), [id, cassette, run]));
  // A whole review: every launch the driver hands back is carried out at
  // once by the fakes, so no call waits, and the next call goes on.
  const drive = (gh) => {
    const actions = [];
    let a = call(gh, ['start', PR, 'full']);
    for (let i = 0; i < 60; i++) {
      actions.push(a);
      if (['done', 'stop'].includes(a.action)) return { run: a.run, last: a, actions };
      if (a.action === 'exec') evidence(gh, a.run);
      else if (a.action === 'dispatch') for (const one of a.agents) agent(gh, one.id, a.run);
      else assert.fail(`nothing waits here: ${JSON.stringify(a)}`);
      a = call(gh, ['next', a.run]);
    }
    assert.fail('the review did not end');
  };
  const state = (run) => JSON.parse(fs.readFileSync(path.join(run, 'state.json'), 'utf8'));
  const events = (run) => fs.readFileSync(path.join(run, 'events.jsonl'), 'utf8');
  const traced = () => (fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  // An answer with this world's directory and the run's random id taken out, to compare two worlds.
  const plain = (value) => JSON.parse(JSON.stringify(value).replaceAll(dir, '{dir}').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '{id}'));
  return { dir, call, evidence, agent, drive, state, events, traced, plain };
}
const asked = (argv, word) => argv[0] === 'gh' && argv.includes(word);
const ran = (argv, script) => path.basename(argv[1] ?? '') === script;

test('with no gh on the path, start goes on without the head: it starts the run and hands back the evidence launch', (t) => {
  const absent = world(t), silent = world(t);
  const a = absent.call('absent', ['start', PR, 'full']);
  const b = silent.call('silent', ['start', PR, 'full']);
  assert.equal(a.action, 'exec');
  assert.equal(a.phase, 'evidence');
  assert.equal(a.run, path.join(absent.dir, 'hud/projects/reviews/prs/PR-1/raw'));
  assert.deepEqual(absent.plain(a), silent.plain(b), 'the same answer as with a gh that printed nothing');

  const s = absent.state(a.run);
  assert.equal(s.phase, 'pending');
  assert.equal(`${s.repo}#${s.pr}`, PR);
  assert.equal(s.head, null);
  assert.equal(s.engine_config.pr, PR, 'the run is the driver\'s');
  // gh is what it asked, and with no head it asked nothing about one.
  assert.ok(absent.traced().some((argv) => asked(argv, 'headRefOid')));
  assert.ok(!absent.traced().some((argv) => ran(argv, 'prior-context.mjs')));
  assert.deepEqual(absent.traced().map((argv) => path.basename(argv[1] ?? argv[0])), silent.traced().map((argv) => path.basename(argv[1] ?? argv[0])), 'the same commands, in the same order');
});

test('with no gh on the path, start on a review that has ended answers as it does when gh prints nothing, and leaves the run as it was', (t) => {
  const w = world(t);
  const { run, last } = w.drive('answers');
  assert.equal(last.action, 'done');
  assert.equal(w.state(run).phase, 'rendered');
  const before = w.events(run);

  const absent = w.call('absent', ['start', PR]);
  assert.equal(w.events(run), before);
  const silent = w.call('silent', ['start', PR]);
  assert.equal(w.events(run), before);
  assert.deepEqual(absent, silent);
  assert.deepEqual(absent, { action: 'stop', reason: 're-review requires stage 1b; use the old procedure' });
  // With the head, the same call finds the review it already has.
  assert.equal(w.call('answers', ['start', PR]).action, 'done');
  assert.equal(w.events(run), before);
});

test('with gh gone once the evidence is in, the review goes on without the viewer and does not fail', (t) => {
  const step = (gh) => {
    const w = world(t);
    const a = w.call('answers', ['start', PR, 'full']);
    w.evidence('answers', a.run);
    return { w, run: a.run, next: w.call(gh, ['next', a.run]) };
  };
  const absent = step('absent'), silent = step('silent');
  assert.equal(absent.next.action, 'dispatch', JSON.stringify(absent.next));
  assert.deepEqual(absent.w.plain(absent.next), silent.w.plain(silent.next), 'the same answer as with a gh that printed nothing');
  for (const { w, run } of [absent, silent]) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run, 'work/engine-meta.json'), 'utf8')), { viewer: '', authorship: 'peer' });
    const s = w.state(run);
    assert.notEqual(s.phase, 'failed');
    assert.equal(s.failed, undefined);
    assert.equal(s.viewer, null);
  }
  // gh is what it asked.
  assert.ok(absent.w.traced().some((argv) => asked(argv, 'user')));
});

test('a whole review with no gh at any point runs to its checked note', (t) => {
  const w = world(t);
  const { run, last, actions } = w.drive('absent');
  assert.equal(last.action, 'done', JSON.stringify(last));
  assert.deepEqual(actions.filter((a) => a.action === 'dispatch').flatMap((a) => a.agents.map((g) => g.id)),
    ['explain', 'questions', 'reader-git', 'reader-probes', 'reader-pr', 'refute', 'triage', 'teach']);
  const s = w.state(run);
  assert.equal(s.phase, 'rendered');
  assert.equal(s.verdict, 'REQUEST_CHANGES');
  assert.ok(Object.values(s.gates).every((v) => v === 'ok'), JSON.stringify(s.gates));
  assert.match(fs.readFileSync(path.join(run, '../review.md'), 'utf8'), /REQUEST_CHANGES/);
  assert.match(fs.readFileSync(path.join(run, 'work/check.txt'), 'utf8'), /ledger:.*— ok/);
  // Every read of gh was tried, and none was there.
  assert.ok(w.traced().some((argv) => asked(argv, 'headRefOid')));
  assert.ok(w.traced().some((argv) => asked(argv, 'user')));
});

test('a program that could not be started is reported as having printed nothing, to a caller that accepts that', () => {
  const none = path.join(os.tmpdir(), 'no-such-program-for-review-tests');
  const r = command([none, 'x'], { accept: [0, null] });
  assert.equal(r.status, null);
  assert.equal(r.error.code, 'ENOENT');
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  // A caller that does not accept it is still told what happened.
  assert.throws(() => command([none, 'x']), (e) => e.status === null && /ENOENT/.test(e.message));
  // What a program did print is untouched.
  const ran = command([process.execPath, '-e', 'process.stdout.write("out");process.stderr.write("err");process.exit(3)'], { accept: [3] });
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [3, 'out', 'err']);
});
