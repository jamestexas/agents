import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const state = path.join(here, '..', 'scripts', 'state.mjs');

// Each test gets its own copy of fixtures/good: state.mjs writes into the run.
const copyGood = () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-state-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  return dir;
};
// PATH carries no gh, so `init` never reaches the network here: the viewer is
// whatever the test passes, or null. node is spawned by its own path.
// HOME is a temp dir and the Claude Code session variables are dropped, so
// init --pending never reads the real transcript tree; a test that wants an
// owner sets them itself.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-home-'));
// GNU tar runs `gzip` from PATH for -z (bsdtar has it built in), so the
// narrowed PATH holds gzip alone: packing an ended run still works on Linux
// and gh stays out of reach.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-bin-'));
const gzip = spawnSync('sh', ['-c', 'command -v gzip'], { encoding: 'utf8' }).stdout.trim();
if (gzip) fs.symlinkSync(gzip, path.join(bin, 'gzip'));
const env = { ...process.env, HUD_ROOT: '/hud', PATH: bin, HOME: home };
delete env.CLAUDE_CODE_SESSION_ID;
delete env.CLAUDE_PID;
const run = (dir, args, input) => spawnSync(process.execPath, [state, dir, ...args], { encoding: 'utf8', input, env });
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
// The ended runs state.mjs packed: each archive's member list and the
// history.jsonl line that names it.
const archives = (dir) => {
  const runs = path.join(dir, 'runs');
  if (!fs.existsSync(runs)) return [];
  const history = fs.existsSync(path.join(runs, 'history.jsonl'))
    ? fs.readFileSync(path.join(runs, 'history.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return fs.readdirSync(runs).filter((f) => f.endsWith('.tar.gz')).map((f) => ({
    file: path.join(runs, f),
    members: spawnSync('tar', ['-tzf', path.join(runs, f)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean),
    history: history.find((h) => h.archive === `runs/${f}`),
  }));
};
const extract = (file, member) => spawnSync('tar', ['-xzOf', file, member], { encoding: 'utf8' }).stdout;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
// Phases only move forward and a default run skips none, so a test that
// finishes walks every phase between evidence and the one it needs, and
// records each phase's output as the orchestrator does.
const DEFAULT_PHASES = ['questions', 'settle', 'refute', 'triage', 'teach'];
const walk = (dir, phases = DEFAULT_PHASES) => {
  for (const p of phases) {
    assert.equal(run(dir, ['phase', p]).status, 0, `phase ${p}`);
    const r = run(dir, ['output', p]);
    assert.equal(r.status, 0, `output ${p}: ${r.stderr}`);
  }
};

test('init writes the HUD schema from target.json and manifest.json', () => {
  const dir = copyGood();
  const r = run(dir, ['init', 'mode=deep', 'flags=--deep']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.deepEqual(Object.keys(s), ['version', 'repo', 'pr', 'title', 'author', 'mode', 'head', 'base', 'phase', 'phases',
    'started', 'ended', 'verdict', 'gates', 'probes', 'findings', 'note', 'posted', 'viewer', 'mode_reason', 'mode_auto', 'mode_flags', 'models']);
  assert.equal(s.viewer, null, 'no gh on PATH and no viewer= given');
  assert.equal(s.version, 1);
  assert.equal(s.repo, 'owner/repo');
  assert.equal(s.pr, 1, 'pr is a number so the HUD can build the PR link');
  assert.equal(s.mode, 'deep');
  assert.equal(s.head, 'abc123');
  assert.equal(s.base, 'upstream/main');
  assert.equal(s.phase, 'evidence');
  assert.equal(s.ended, null);
  assert.equal(s.verdict, null);
  assert.deepEqual(s.gates, { ledger: null, triage: null, blocking: null });
  assert.deepEqual(s.probes, { total: 2, ran: 1, failed: 0, unavailable: 1 });
  assert.deepEqual(s.findings, { blocking: 0, non_blocking: 0, question: 0, observation: 0 });
  assert.equal(s.note, null);
  assert.equal(s.posted, null);
  assert.match(s.started, ISO);
  assert.equal(s.title, null, 'no pr-shas.out in the fixture');
  assert.equal(s.author, null);
});

test('init takes title and author from core/pr-shas.out when present', () => {
  const dir = copyGood();
  fs.mkdirSync(path.join(dir, 'evidence', 'probes', 'core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'probes', 'core', 'pr-shas.out'),
    JSON.stringify({ data: { repository: { pullRequest: { title: 'fix(example): swap parse/verify', author: { login: 'login' } } } } }));
  assert.equal(run(dir, ['init']).status, 0);
  const s = read(dir);
  assert.equal(s.title, 'fix(example): swap parse/verify');
  assert.equal(s.author, 'login');
  assert.equal(s.mode, 'default');
});

// /review --fresh: a full run at a head an ended run already covers. state.json
// says so, with the reason prior-context.mjs reuse printed, so the HUD and a
// later reader can tell a deliberate re-run from a missed reuse.
test('init fresh=<reason> records fresh: true and the reason; without it neither key appears', () => {
  const dir = copyGood();
  const r = run(dir, ['init', 'fresh=--fresh forces a full run; the run here already covers abc123 (APPROVE)']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.equal(s.fresh, true);
  assert.equal(s.fresh_reason, '--fresh forces a full run; the run here already covers abc123 (APPROVE)');
  const plain = copyGood();
  assert.equal(run(plain, ['init']).status, 0);
  assert.equal('fresh' in read(plain), false);
  assert.equal('fresh_reason' in read(plain), false);
  const empty = copyGood();
  const e = run(empty, ['init', 'fresh=']);
  assert.equal(e.status, 2, 'an empty reason is refused');
  assert.match(e.stderr, /fresh= needs a reason/);
});

test('phase closes the open phase and opens the named one', () => {
  const dir = copyGood();
  run(dir, ['init']);
  assert.equal(run(dir, ['phase', 'questions']).status, 0);
  let s = read(dir);
  assert.equal(s.phase, 'questions');
  assert.match(s.phases.evidence.ended, ISO);
  assert.match(s.phases.questions.started, ISO);
  assert.equal(s.phases.questions.ended, null);
  assert.equal(run(dir, ['phase', 'settle']).status, 0);
  s = read(dir);
  assert.equal(s.phase, 'settle');
  assert.match(s.phases.questions.ended, ISO);
  assert.equal(s.phases.settle.ended, null);
  assert.equal(s.ended, null, 'still running');
});

test('finish re-runs check.mjs, reads the verdict and counts findings', () => {
  const dir = copyGood();
  run(dir, ['init']);
  walk(dir);
  const r = run(dir, ['finish', 'note=/hud/projects/example/notes/PR-1-swap.md']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.equal(s.phase, 'rendered');
  assert.match(s.ended, ISO);
  assert.match(s.phases.teach.ended, ISO);
  assert.equal(s.verdict, 'REQUEST_CHANGES');
  assert.deepEqual(s.gates, { ledger: 'ok', triage: 'ok', blocking: 'ok', findings: 'ok', verdict: 'ok', refute: 'ok', outputs: 'ok' });
  assert.deepEqual(s.findings, { blocking: 1, non_blocking: 0, question: 0, observation: 0 });
  assert.equal(s.note, 'projects/example/notes/PR-1-swap.md', 'absolute note under HUD_ROOT is stored relative');
});

test('finish writes work/verdict.json: the stated verdict, the computed one, why, and a digest of the inputs', async () => {
  const { inputsDigest } = await import('../scripts/verdict.mjs');
  const dir = copyGood();
  run(dir, ['init']);
  walk(dir);
  assert.equal(run(dir, ['finish', 'note=projects/p/notes/PR-1.md']).status, 0);
  const v = JSON.parse(fs.readFileSync(path.join(dir, 'work', 'verdict.json'), 'utf8'));
  assert.deepEqual(Object.keys(v).sort(), ['expected', 'inputs_digest', 'reasons', 'verdict']);
  assert.equal(v.verdict, 'REQUEST_CHANGES');
  assert.equal(v.expected, 'REQUEST_CHANGES');
  assert.match(v.reasons.join(), /"parse before signature check" \(row 1\) is a posted Blocking finding/);
  assert.equal(v.inputs_digest, inputsDigest({ findingsText: fs.readFileSync(path.join(dir, 'work', 'findings.json'), 'utf8'), context: undefined }));

  // A summary that disagrees is recorded as it stands, beside what was expected;
  // a changed findings.json changes the digest.
  const s = path.join(dir, 'work', 'summary.md');
  fs.writeFileSync(s, fs.readFileSync(s, 'utf8').replace(/^\*\*Verdict\*\*.*$/m, '**Verdict** — APPROVE. Turned on ledger row 1.'));
  fs.writeFileSync(path.join(dir, 'work', 'findings.json'), JSON.stringify([{ tag: 'Blocking', title: 'parse before signature check', file_line: 'handler.go:88', blast: 'all', rows: [1], claims: ['c1'] }]));
  run(dir, ['finish', 'note=projects/p/notes/PR-1.md']);
  const again = JSON.parse(fs.readFileSync(path.join(dir, 'work', 'verdict.json'), 'utf8'));
  assert.equal(again.verdict, 'APPROVE');
  assert.equal(again.expected, 'REQUEST_CHANGES');
  assert.notEqual(again.inputs_digest, v.inputs_digest);
  assert.equal(read(dir).gates.verdict, 'fail');
});

test('finish reads the verdict with the shared parser: the first verdict token after **Verdict**; a --fast run expects PRELIMINARY', () => {
  const dir = copyGood();
  run(dir, ['init']);
  walk(dir);
  const s = path.join(dir, 'work', 'summary.md');
  fs.writeFileSync(s, fs.readFileSync(s, 'utf8').replace(/^\*\*Verdict\*\*.*$/m, '**Verdict** — Held: COMMENT, not APPROVE. Turned on ledger row 1.'));
  run(dir, ['finish', 'note=projects/p/notes/PR-1.md']);
  assert.equal(read(dir).verdict, 'COMMENT', 'a word before the token does not hide it, and the first token wins');
  const fast = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-state-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'fast-run'), fast, { recursive: true });
  run(fast, ['init', 'mode=fast', 'flags=--fast']);
  walk(fast, ['questions', 'settle']);
  run(fast, ['finish', 'note=projects/p/notes/PR-1.md']);
  const v = JSON.parse(fs.readFileSync(path.join(fast, 'work', 'verdict.json'), 'utf8'));
  assert.equal(v.verdict, 'PRELIMINARY');
  assert.equal(v.expected, 'PRELIMINARY');
});

test('finish records the shape triage wrote and the diff size; an unknown shape is left out', () => {
  const dir = copyGood();
  fs.mkdirSync(path.join(dir, 'evidence', 'git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'git', 'diff.patch'), 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n+more\n keep\n');
  fs.writeFileSync(path.join(dir, 'work', 'shape.json'), '{"shape":"fix"}');
  run(dir, ['init']);
  walk(dir);
  run(dir, ['finish', 'note=projects/p/notes/PR-1.md']);
  assert.equal(read(dir).shape, 'fix');
  assert.deepEqual(read(dir).size, { files: 1, additions: 2, deletions: 1 });
  const other = copyGood();
  fs.writeFileSync(path.join(other, 'work', 'shape.json'), '{"shape":"bugfix"}');
  run(other, ['init']);
  walk(other);
  run(other, ['finish', 'note=projects/p/notes/PR-1.md']);
  assert.equal(read(other).shape, undefined);
});

test('finish records every gate check.mjs prints, so a failing later gate is not lost', () => {
  const dir = copyGood();
  run(dir, ['init']);
  walk(dir);
  const out = ['ledger: 3 asked — ok', 'triage: 0 in, 0 out — ok', 'blocking: 0 finding(s) — ok', 'outputs: ok — ok',
    'observe: claim pr-5 is a RAN behavior claim with no recording or probe behind it', 'taxonomy: 0 finding dimension(s) — ok',
    'prior-only: "x" is open; a prior-only run approves only when every earlier blocker is fixed, so the verdict is COMMENT', 'fast: PRELIMINARY — not postable'].join('\n');
  run(dir, ['finish', 'note=projects/p/notes/PR-1.md', 'gates=-'], out);
  const g = read(dir).gates;
  assert.equal(g.observe, 'fail');
  assert.equal(g['prior-only'], 'fail', 'a hyphenated gate name is recorded too');
  assert.equal(g.taxonomy, 'ok');
  assert.equal(g.fast, undefined, 'the fast line is not a gate');
});

test('finish accepts verdict=PRELIMINARY from a --fast run; the fast line is not a gate', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-state-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'fast-run'), dir, { recursive: true });
  assert.equal(run(dir, ['init', 'mode=fast', 'flags=--fast']).status, 0);
  walk(dir, ['questions', 'settle']);
  const r = run(dir, ['finish', 'note=projects/p/notes/PR-1.md']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.equal(s.mode, 'fast');
  assert.equal(s.verdict, 'PRELIMINARY');
  assert.deepEqual(s.gates, { ledger: 'ok', triage: 'ok', blocking: 'ok', findings: 'ok', passthrough: 'ok', outputs: 'ok' }, 'the gates passed; the fast line is check.mjs\'s exit, not a gate');
  assert.deepEqual(s.findings, { blocking: 0, non_blocking: 0, question: 3, observation: 0 });
});

test('finish gates=- parses check.mjs output from stdin; a failing gate is "fail"', () => {
  const dir = copyGood();
  run(dir, ['init']);
  walk(dir);
  const out = ['ledger: 3 asked, 3 decided+unresolved — ok', 'triage: header says 4 in / 4 out, table has 3 rows',
    'blocking: "x" rests on ASSUMED claim c3', 'blocking: 1 finding(s), evidence-backed — ok', ''].join('\n');
  const r = run(dir, ['finish', 'note=projects/p/notes/PR-1.md', 'gates=-'], out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.deepEqual(s.gates, { ledger: 'ok', triage: 'fail', blocking: 'fail' });
  assert.equal(s.note, 'projects/p/notes/PR-1.md');
});

test('posted records url, state and time, and moves the phase to posted', () => {
  const dir = copyGood();
  run(dir, ['init']);
  walk(dir);
  run(dir, ['finish', 'note=projects/p/notes/PR-1.md']);
  const r = run(dir, ['posted', 'url=https://github.com/owner/repo/pull/1#pullrequestreview-1', 'state=CHANGES_REQUESTED']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.equal(s.phase, 'posted');
  assert.equal(s.posted.url, 'https://github.com/owner/repo/pull/1#pullrequestreview-1');
  assert.equal(s.posted.state, 'CHANGES_REQUESTED');
  assert.match(s.posted.at, ISO);
});

test('early copies work/early.json into state.early; an absent file is an empty list', () => {
  const dir = copyGood();
  run(dir, ['init']);
  fs.writeFileSync(path.join(dir, 'work', 'early.json'), JSON.stringify([
    { row: 1, title: 'parse before signature check', basis: 'blocking-ran', extra: 'dropped' },
    'not an object',
  ]));
  let r = run(dir, ['early']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(read(dir).early, [{ row: 1, title: 'parse before signature check', basis: 'blocking-ran' }]);
  fs.rmSync(path.join(dir, 'work', 'early.json'));
  r = run(dir, ['early']);
  assert.equal(r.status, 0);
  assert.deepEqual(read(dir).early, []);
  assert.equal(run(dir, ['early', 'x=1']).status, 2, 'early takes no keys');
});

test('an unknown key or op is a usage error, not a silent field', () => {
  const dir = copyGood();
  assert.equal(run(dir, ['init', 'bogus=1']).status, 2);
  assert.equal(run(dir, ['bogus']).status, 2);
  run(dir, ['init']);
  assert.equal(run(dir, ['posted', 'url=u']).status, 2, 'posted needs state=');
  assert.ok(!('bogus' in read(dir)));
});

test('phase before init is an error naming the missing file', () => {
  const dir = copyGood();
  const r = run(dir, ['phase', 'questions']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no events\.jsonl; run init first/);
});

const withContext = () => {
  const dir = copyGood();
  fs.mkdirSync(path.join(dir, 'evidence', 'pr'), { recursive: true });
  fs.copyFileSync(path.join(here, 'fixtures', 'context', 'pr-context.json'), path.join(dir, 'evidence', 'pr', 'context.json'));
  return dir;
};

test('without pr/context.json there is no review_state key; viewer= is recorded', () => {
  const dir = copyGood();
  assert.equal(run(dir, ['init', 'viewer=me-login']).status, 0);
  const s = read(dir);
  assert.equal(s.viewer, 'me-login');
  assert.ok(!('review_state' in s));
});

test('review_state: authorship, my latest review, latest review per human, bots by flag or login pattern', () => {
  const dir = withContext();
  const r = run(dir, ['init', 'viewer=me-login']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.equal(s.author, 'author-login', 'author falls back to pr/context.json');
  assert.equal(s.title, 'fix(example): swap parse/verify');
  const rs = s.review_state;
  assert.equal(rs.authorship, 'peer');
  assert.deepEqual(rs.mine, { state: 'CHANGES_REQUESTED', at: '2026-10-20T11:00:00Z', head_matches: null });
  assert.deepEqual(rs.humans, [
    { login: 'reviewer-one', state: 'APPROVED', at: '2026-10-21T09:00:00Z' },
    { login: 'reviewer-two', state: 'COMMENTED', at: '2026-10-21T09:30:00Z' },
  ], 'latest per human; the PR author comment is not a review; bots and me excluded');
  assert.deepEqual(rs.bots, [
    { login: 'reviewbot[bot]', state: 'COMMENTED', findings: 0, at: '2026-10-20T10:05:00Z' },
    { login: 'something-app', state: 'COMMENTED', findings: 1, at: '2026-10-20T10:06:00Z' },
  ], 'something-app has no is_bot flag and lands in bots by its login');
});

test('review_state threads: awaiting_me when the author answered on my thread; a thread I am not on counts as unresolved only', () => {
  const dir = withContext();
  run(dir, ['init', 'viewer=me-login']);
  assert.deepEqual(read(dir).review_state.threads, { total: 3, unresolved: 2, awaiting_me: 1, awaiting_author: 0 });
});

test('review_state with an unknown viewer: authorship null, awaiting counts stay at zero', () => {
  const dir = withContext();
  const r = run(dir, ['init']); // no gh on PATH, no viewer= given
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.equal(s.viewer, null);
  assert.equal(s.review_state.authorship, null);
  assert.deepEqual(s.review_state.mine, { state: null, at: null, head_matches: null });
  assert.deepEqual(s.review_state.threads, { total: 3, unresolved: 2, awaiting_me: 0, awaiting_author: 0 });
});

test('own PR: authorship own; finish refreshes review_state and keeps the viewer', () => {
  const dir = withContext();
  run(dir, ['init', 'viewer=author-login']);
  assert.equal(read(dir).review_state.authorship, 'own');
  walk(dir);
  const r = run(dir, ['finish', 'note=projects/p/notes/PR-1.md']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = read(dir);
  assert.equal(s.viewer, 'author-login');
  assert.equal(s.review_state.authorship, 'own');
  assert.equal(s.phase, 'rendered');
});

const events = (dir) => fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('every op appends one event; state.json is the fold of them', () => {
  const dir = copyGood();
  assert.equal(run(dir, ['init', 'viewer=v']).status, 0);
  assert.equal(run(dir, ['phase', 'questions']).status, 0);
  const evs = events(dir);
  assert.deepEqual(evs.map((e) => e.op), ['init', 'phase']);
  for (const e of evs) { assert.match(e.id, /^[a-z-]+\/[0-9a-f]{12}$/); assert.match(e.at, ISO); }
  assert.equal(read(dir).phase, 'questions');
});

test('replaying an op is a no-op: no new event, identical state.json', () => {
  const dir = copyGood();
  run(dir, ['init', 'viewer=v']);
  run(dir, ['phase', 'questions']);
  const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  assert.equal(run(dir, ['phase', 'questions']).status, 0);
  assert.equal(run(dir, ['init', 'viewer=v']).status, 0, 'the same init again is a replay, not a step back to evidence');
  assert.equal(events(dir).length, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before);
});

test('a backward or unknown phase is refused with the allowed next phases', () => {
  const dir = copyGood();
  run(dir, ['init', 'viewer=v']);
  run(dir, ['phase', 'questions']);
  run(dir, ['phase', 'settle']);
  for (const bad of ['questions', 'setle']) {
    const r = run(dir, ['phase', bad]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /allowed next: refute/);
  }
  assert.equal(events(dir).length, 3, 'a refused transition appends nothing');
});

test('a jump over a phase this mode runs is refused', () => {
  const dir = copyGood();
  run(dir, ['init', 'viewer=v']);
  const r = run(dir, ['phase', 'settle']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /questions has not run/);
});

test('a log from an earlier skill version that ended with verdict + post folds as ended, so --new can start over it', () => {
  const dir = copyGood();
  const at = (m) => `2026-10-30T20:0${m}:00Z`;
  const legacy = [
    { at: at(0), op: 'init-pending', data: { repo: 'owner/repo', pr: 1, mode: 'default' } },
    { at: at(1), op: 'init', data: { mode: 'default', head: 'aaa' } },
    { at: at(2), op: 'phase', data: { name: 'teach' } },
    { at: at(3), op: 'verdict', data: { verdict: 'REQUEST_CHANGES', blocking: 1 } },
    { at: at(4), op: 'post', data: { review_id: 1, state: 'CHANGES_REQUESTED' } },
  ];
  fs.writeFileSync(path.join(dir, 'events.jsonl'), legacy.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const r = run(dir, ['init', '--pending', '--new', 'pr=owner/repo#1']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(events(dir).map((e) => e.op), ['init-pending']);
  // Set aside by packing it into runs/<stamp>.tar.gz with the rest of the ended run.
  const packed = archives(dir);
  assert.equal(packed.length, 1, 'the legacy run is packed');
  assert.ok(packed[0].members.includes('events.jsonl'), 'the legacy log is in the archive');
  assert.match(extract(packed[0].file, 'events.jsonl'), /REQUEST_CHANGES/);
});

test('a run from before events.jsonl is still readable and is never rewritten', () => {
  const dir = copyGood();
  const legacy = { version: 1, phase: 'rendered', phases: {}, ended: '2026-01-01T00:00:00Z' };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(legacy));
  const r = run(dir, ['phase', 'posted']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no events\.jsonl/);
  assert.deepEqual(read(dir), legacy);
});

test('a second review in the same run dir: an ended run is set aside, an open one is refused', () => {
  const dir = copyGood();
  run(dir, ['init', 'viewer=v']);
  assert.equal(run(dir, ['init', 'viewer=w']).status, 0, 'still at evidence: a re-init corrects it');
  assert.equal(read(dir).viewer, 'w');
  walk(dir, ['questions']);
  const open = run(dir, ['init', 'viewer=v']);
  assert.notEqual(open.status, 0, 'past evidence, a different init is a step back');
  assert.match(open.stderr, /evidence is behind questions/);
  walk(dir, DEFAULT_PHASES.slice(1));
  run(dir, ['finish', 'note=projects/p/notes/PR-1.md', 'gates=-'], 'ledger: x — ok\n');
  assert.equal(run(dir, ['init', 'viewer=w', 'mode=light', 'flags=--light']).status, 0);
  const s = read(dir);
  assert.equal(s.phase, 'evidence');
  assert.equal(s.mode, 'light');
  assert.equal(s.ended, null);
  assert.deepEqual(events(dir).map((e) => e.op), ['init']);
  const [packed, ...more] = archives(dir);
  assert.equal(more.length, 0, 'one ended run, one archive');
  assert.deepEqual(packed.members.sort(), ['events.jsonl', 'state.json']);
  assert.ok(fs.existsSync(path.join(dir, 'evidence')), 'the evidence-time init leaves evidence/ to the new run');
  assert.equal(packed.history.mode, 'default');
  assert.match(packed.history.ended, ISO);
});

test('init --pending --new after an ended run starts the next review and sets the old evidence and work aside', () => {
  const dir = copyGood();
  assert.equal(run(dir, ['init', '--pending', 'pr=owner/repo#1']).status, 0);
  assert.equal(run(dir, ['init', 'viewer=v']).status, 0);
  walk(dir);
  run(dir, ['finish', 'note=projects/p/notes/PR-1.md', 'gates=-'], 'ledger: x — ok\n');
  fs.mkdirSync(path.join(dir, 'work', 'decisions'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'work', 'decisions', 'old.md'), '| 1 | from the first run |\n');
  // without --new the same call is a replay of the ended run: nothing moves
  assert.equal(run(dir, ['init', '--pending', 'pr=owner/repo#1']).status, 0);
  assert.equal(read(dir).phase, 'rendered');
  assert.ok(fs.existsSync(path.join(dir, 'work', 'decisions', 'old.md')));
  assert.equal(run(dir, ['init', '--pending', '--new', 'pr=owner/repo#1']).status, 0);
  assert.deepEqual(events(dir).map((e) => e.op), ['init-pending']);
  assert.equal(read(dir).phase, 'pending');
  const names = fs.readdirSync(dir);
  assert.ok(!names.includes('evidence') && !names.includes('work'), 'the old run\'s dirs must not be left for the new run to read');
  assert.deepEqual(names.filter((f) => /superseded/.test(f)), [], 'nothing is left beside the run as a renamed copy');
  const [packed] = archives(dir);
  assert.ok(packed.members.includes('work/decisions/old.md') && packed.members.some((m) => m.startsWith('evidence/')));
  assert.equal(extract(packed.file, 'work/decisions/old.md'), '| 1 | from the first run |\n', 'the old run is recoverable from its archive');
  assert.equal(packed.history.archive, path.relative(dir, packed.file));
});

test('init --pending --new packs the ended run\'s note with it, so a re-render cannot lose the earlier review', () => {
  const dir = copyGood();
  const hud = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-hud-'));
  const note = 'projects/p/prs/PR-1/review.md';
  fs.mkdirSync(path.join(hud, path.dirname(note)), { recursive: true });
  fs.writeFileSync(path.join(hud, note), '# first round\n');
  const at = (args, input) => spawnSync(process.execPath, [state, dir, ...args], { encoding: 'utf8', input, env: { ...env, HUD_ROOT: hud } });
  assert.equal(at(['init', '--pending', 'pr=owner/repo#1']).status, 0);
  assert.equal(at(['init', 'viewer=v']).status, 0);
  walk(dir);
  at(['finish', `note=${note}`, 'gates=-'], 'ledger: x — ok\n');
  assert.equal(at(['init', '--pending', '--new', 'pr=owner/repo#1']).status, 0);
  const [packed] = archives(dir);
  assert.ok(packed.members.includes(note), `archive holds the note: ${packed.members.join(', ')}`);
  assert.equal(extract(packed.file, note), '# first round\n');
  assert.ok(fs.existsSync(path.join(hud, note)), 'the note itself stays until render replaces it');
});

test('init over a state.json from before the log packs the old file into an archive', () => {
  const dir = copyGood();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, phase: 'rendered', verdict: 'APPROVE' }));
  assert.equal(run(dir, ['init', 'viewer=v']).status, 0);
  assert.equal(read(dir).phase, 'evidence');
  const [packed, ...more] = archives(dir);
  assert.equal(more.length, 0);
  assert.deepEqual(packed.members, ['state.json']);
  assert.equal(JSON.parse(extract(packed.file, 'state.json')).phase, 'rendered');
  assert.equal(packed.history.verdict, 'APPROVE', 'a pre-log state still reports its verdict to the history');
});

test('init --pending writes a visible pending run with its owner before any evidence exists', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-pending-')), 'run');
  const transcript = path.join(home, '.claude', 'projects', '-some-project', 'sess-1.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '');
  const e = { ...env, CLAUDE_CODE_SESSION_ID: 'sess-1', CLAUDE_PID: String(process.pid) };
  const r = spawnSync(process.execPath, [state, dir, 'init', '--pending', 'pr=owner/repo#7', 'mode=fast'], { encoding: 'utf8', env: e });
  assert.equal(r.status, 0, r.stderr);
  const s = read(dir);
  assert.equal(s.phase, 'pending');
  assert.equal(s.repo, 'owner/repo');
  assert.equal(s.pr, 7);
  assert.equal(s.mode, 'fast');
  assert.equal(s.owner.session_id, 'sess-1');
  assert.equal(s.owner.pid, process.pid);
  assert.equal(s.owner.transcript_path, transcript, 'found by session id, whatever directory the shell is in');
});

test('init --pending with a session but no transcript on disk records a null transcript_path', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-pending-')), 'run');
  const e = { ...env, CLAUDE_CODE_SESSION_ID: 'sess-none', CLAUDE_PID: String(process.pid) };
  assert.equal(spawnSync(process.execPath, [state, dir, 'init', '--pending', 'pr=owner/repo#7'], { encoding: 'utf8', env: e }).status, 0);
  assert.deepEqual(read(dir).owner, { session_id: 'sess-none', pid: process.pid, transcript_path: null });
});

test('init --pending without a Claude Code session records no owner', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-pending-')), 'run');
  const e = { ...env }; delete e.CLAUDE_CODE_SESSION_ID; delete e.CLAUDE_PID;
  spawnSync(process.execPath, [state, dir, 'init', '--pending', 'pr=owner/repo#7'], { encoding: 'utf8', env: e });
  assert.equal(read(dir).owner, undefined);
});

test('init --pending needs pr=<owner/repo#N>, and a repeat is a replay', () => {
  const dir = copyGood();
  assert.equal(run(dir, ['init', '--pending', 'pr=owner/repo']).status, 2);
  assert.equal(run(dir, ['init', '--pending', 'pr=owner/repo#1']).status, 0);
  assert.equal(run(dir, ['init', '--pending', 'pr=owner/repo#1']).status, 0);
  assert.equal(events(dir).length, 1);
  const other = run(dir, ['init', '--pending', 'pr=owner/repo#2']);
  assert.notEqual(other.status, 0, 'a different run over an open one is refused');
  assert.match(other.stderr, /still open at pending/);
});

test('pending then the evidence init closes pending and keeps the owner', () => {
  const dir = copyGood();
  const e = { ...env, CLAUDE_CODE_SESSION_ID: 'sess-2', CLAUDE_PID: String(process.pid) };
  spawnSync(process.execPath, [state, dir, 'init', '--pending', 'pr=owner/repo#1'], { encoding: 'utf8', env: e });
  assert.equal(run(dir, ['init', 'viewer=v']).status, 0);
  const s = read(dir);
  assert.equal(s.phase, 'evidence');
  assert.notEqual(s.phases.pending.ended, null);
  assert.equal(s.owner.session_id, 'sess-2');
});

test('output counts the phase file itself', () => {
  const dir = copyGood();
  run(dir, ['init', 'viewer=v']);
  run(dir, ['phase', 'questions']);
  assert.equal(run(dir, ['output', 'questions']).status, 0);
  const s = read(dir);
  assert.equal(s.outputs.questions.file, 'work/ledger.md');
  assert.equal(s.outputs.questions.rows, 3, 'fixtures/good has three ledger rows');
  run(dir, ['phase', 'settle']);
  run(dir, ['output', 'settle']);
  run(dir, ['phase', 'refute']);
  run(dir, ['output', 'refute']);
  assert.deepEqual(read(dir).outputs.refute, { file: 'work/refutations.md', rows: 1 }, 'table body rows, not the header');
});

test('output of a missing file or an unknown phase is refused and records nothing', () => {
  const dir = copyGood();
  run(dir, ['init', 'viewer=v']);
  fs.rmSync(path.join(dir, 'work', 'ledger.md'));
  const r = run(dir, ['output', 'questions']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /work\/ledger\.md does not exist/);
  assert.equal(run(dir, ['output', 'evidence']).status, 2);
  assert.deepEqual(events(dir).map((e) => e.op), ['init']);
});

test('zero candidates: refute is refused, teach skips refute and triage by rule', () => {
  const dir = copyGood();
  run(dir, ['init', 'viewer=v']);
  walk(dir, ['questions']);
  run(dir, ['phase', 'settle']);
  fs.writeFileSync(path.join(dir, 'work', 'candidates.md'), '');
  run(dir, ['output', 'settle']);
  const r = run(dir, ['phase', 'refute']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /zero candidates/);
  assert.equal(run(dir, ['phase', 'teach']).status, 0);
  assert.deepEqual(read(dir).skipped.map((x) => x.reason), ['zero-candidates', 'zero-candidates']);
});

test('abandon and fail are terminal', () => {
  const dir = copyGood();
  run(dir, ['init', 'viewer=v']);
  assert.equal(run(dir, ['abandon', 'reason=session-ended']).status, 0);
  const s = read(dir);
  assert.equal(s.phase, 'abandoned');
  assert.equal(s.abandoned, 'session-ended');
  assert.match(s.ended, ISO);
  assert.notEqual(run(dir, ['phase', 'questions']).status, 0);
  assert.equal(run(dir, ['abandon', 'reason=session-ended']).status, 0, 'the same abandon again is a replay');
  const other = copyGood();
  run(other, ['init', 'viewer=v']);
  assert.equal(run(other, ['fail', 'reason=evidence-script']).status, 0);
  assert.equal(read(other).phase, 'failed');
  assert.notEqual(run(other, ['abandon']).status, 0, 'nothing follows a terminal state');
});

test('replaying a whole run reproduces state.json byte for byte', () => {
  const dir = copyGood();
  const gates = ['ledger: 3 asked, 3 decided+unresolved — ok', 'triage: 0 in, 0 out — ok', 'blocking: 0 finding(s), evidence-backed — ok', ''].join('\n');
  const calls = [
    [['init', '--pending', 'pr=owner/repo#1']],
    [['init', 'viewer=v']],
    [['phase', 'questions']],
    [['output', 'questions']],
    [['phase', 'settle']],
    [['output', 'settle']],
    [['phase', 'teach']],
    [['output', 'teach']],
    [['finish', 'note=projects/p/notes/PR-1.md', 'gates=-'], gates],
  ];
  fs.writeFileSync(path.join(dir, 'work', 'candidates.md'), '');
  for (const [args, input] of calls) assert.equal(run(dir, args, input).status, 0, args.join(' '));
  const first = fs.readFileSync(path.join(dir, 'state.json'));
  const lines = events(dir).length;
  const s = read(dir);
  assert.equal(s.phase, 'rendered');
  assert.deepEqual(s.skipped, [{ phase: 'refute', reason: 'zero-candidates' }, { phase: 'triage', reason: 'zero-candidates' }]);

  // Every op but phase is a replay and exits 0. A phase the run has passed
  // is refused as behind it and writes nothing, so the state is unchanged
  // either way.
  for (const [args, input] of calls) {
    const r = run(dir, args, input);
    if (args[0] === 'phase') {
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, /is behind rendered/);
    } else {
      assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    }
  }
  assert.ok(fs.readFileSync(path.join(dir, 'state.json')).equals(first), 'state.json is byte-identical');
  assert.equal(events(dir).length, lines);
});

test('finish catalogs the note in index.md once, and leaves a tree without one alone', () => {
  const dir = copyGood();
  const hud = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-hud-'));
  fs.writeFileSync(path.join(hud, 'index.md'), '- [Other](projects/p/notes/x.md) — note');
  const note = 'projects/p/prs/PR-1/review.md';
  const at = (args, input, root = hud) => spawnSync(process.execPath, [state, dir, ...args], { encoding: 'utf8', input, env: { ...env, HUD_ROOT: root } });
  assert.equal(at(['init', '--pending', 'pr=owner/repo#1']).status, 0);
  assert.equal(at(['init', 'viewer=v']).status, 0);
  walk(dir);
  assert.equal(at(['finish', `note=${note}`, 'gates=-'], 'ledger: x — ok\n').status, 0);
  const lines = () => fs.readFileSync(path.join(hud, 'index.md'), 'utf8').split('\n').filter((l) => l.includes(`](${note})`));
  assert.equal(lines().length, 1);
  assert.match(lines()[0], /^- \[PR 1[^\]]*\]\(projects\/p\/prs\/PR-1\/review\.md\) — pr review/);
  assert.match(fs.readFileSync(path.join(hud, 'index.md'), 'utf8'), /— note\n- \[PR 1/, 'a file with no trailing newline gets one before the new line');
  // A finish re-run with new gates appends to the log; the index keeps one line.
  assert.equal(at(['finish', `note=${note}`, 'gates=-'], 'ledger: x — fail\n').status, 0);
  assert.equal(lines().length, 1);

  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-hud-'));
  const dir2 = copyGood();
  const at2 = (args, input) => spawnSync(process.execPath, [state, dir2, ...args], { encoding: 'utf8', input, env: { ...env, HUD_ROOT: bare } });
  at2(['init', 'viewer=v']); walk(dir2);
  assert.equal(at2(['finish', `note=${note}`, 'gates=-'], 'ledger: x — ok\n').status, 0);
  assert.ok(!fs.existsSync(path.join(bare, 'index.md')), 'a tree without index.md is not given one');
});

// A real repo and a PR-style worktree the run claims as its own, the shape
// review-evidence.sh leaves in evidence/.
const fakeWorktree = (dir) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-repo-'));
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('init', '-q');
  // The operator's global config may sign every commit (gitsign, gpg); a
  // throwaway fixture commit must not wait on a signer.
  git('-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x');
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-')), 'pr-1');
  assert.equal(git('worktree', 'add', '-q', '--detach', wt).status, 0);
  fs.mkdirSync(path.join(dir, 'evidence', 'git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'target.json'), JSON.stringify({ kind: 'pr', pr: 1 }));
  fs.writeFileSync(path.join(dir, 'evidence', 'git', 'worktree-path'), wt);
  fs.writeFileSync(path.join(dir, 'evidence', 'git', 'repo-dir'), repo);
  return wt;
};

test('abandon removes the run\'s PR worktree: a dead run has no join to clean up after it', () => {
  const dir = copyGood();
  run(dir, ['init']);
  const wt = fakeWorktree(dir);
  // The cleanup shells out to git and jq, which the suite's narrowed PATH hides.
  const r = spawnSync(process.execPath, [state, dir, 'abandon', 'reason=test'], { encoding: 'utf8', env: { ...env, PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(wt), false);
});

test('finish keeps the worktree for the explain pass, except under --fast', () => {
  const dir = copyGood();
  run(dir, ['init']);
  walk(dir);
  const wt = fakeWorktree(dir);
  assert.equal(run(dir, ['finish', 'note=projects/p/notes/PR-1.md']).status, 0);
  assert.equal(fs.existsSync(wt), true, 'the join removes it, after the explain pass');
});

test('a pinned run carries pinned from target.json, never posts, and stays out of index.md', () => {
  const dir = copyGood();
  const t = path.join(dir, 'evidence', 'target.json');
  const sha = 'b'.repeat(40);
  fs.writeFileSync(t, JSON.stringify({ ...JSON.parse(fs.readFileSync(t, 'utf8')), head: sha, pinned: sha, live_head: 'c'.repeat(40) }));
  const hud = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-hud-'));
  fs.writeFileSync(path.join(hud, 'index.md'), '');
  const envHud = { ...env, HUD_ROOT: hud };
  const r0 = spawnSync(process.execPath, [state, dir, 'init'], { encoding: 'utf8', env: envHud });
  assert.equal(r0.status, 0, r0.stderr);
  assert.equal(read(dir).pinned, sha);
  walk(dir);
  const fin = spawnSync(process.execPath, [state, dir, 'finish', 'note=projects/p/prs/PR-1/pinned/bbbbbbbbbbbb/review.md'], { encoding: 'utf8', env: envHud });
  assert.equal(fin.status, 0, fin.stderr);
  assert.equal(fs.readFileSync(path.join(hud, 'index.md'), 'utf8'), '', 'a replay is not a HUD note');
  const r = run(dir, ['posted', 'url=u', 'state=APPROVED']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /pinned/);
  assert.equal(read(dir).posted, null);
});

test('init --pending records pinned=, and a pinned run resumes against its pinned head, not the live one', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-state-')), 'run');
  const sha = 'd'.repeat(40);
  const r = run(dir, ['init', '--pending', 'pr=owner/repo#1', `pinned=${sha}`]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(dir).pinned, sha);
});

// ---- init holds the mode to mode.mjs: the flags given and the evidence decide it

const withFiles = (files) => {
  const dir = copyGood();
  fs.mkdirSync(path.join(dir, 'evidence', 'git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'git', 'files'), `${files.join('\n')}\n`);
  return dir;
};

test('init: a mode mode.mjs does not resolve is refused, and nothing is written', () => {
  const dir = withFiles(['README.md', 'docs/a.md']);
  const r = run(dir, ['init', 'mode=default', 'viewer=v']);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /mode default is not what mode\.mjs resolves \(light: auto-light: 2 file\(s\) in the PR, none \.go or \.tf\)/);
  assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false);
  const deep = run(withFiles(['a.go']), ['init', 'mode=deep', 'viewer=v']);
  assert.equal(deep.status, 1);
  assert.match(deep.stderr, /mode deep is not what mode\.mjs resolves \(default: /);
});

test('init: an explicit flag overrides auto-light; the mode, its reason and the flags are recorded', () => {
  const dir = withFiles(['README.md', 'docs/a.md']);
  assert.equal(run(dir, ['init', 'mode=default', 'flags=--default', 'viewer=v']).status, 0);
  const s = read(dir);
  assert.equal(s.mode, 'default');
  assert.equal(s.mode_reason, '--default: auto-light off');
  assert.deepEqual(s.mode_flags, ['--default']);
  assert.equal(s.mode_auto, false);
});

test('init: with no mode= the resolved mode is taken; prior-only is left to its plan; two flags exit 2', () => {
  const dir = withFiles(['README.md']);
  assert.equal(run(dir, ['init', 'viewer=v']).status, 0);
  assert.equal(read(dir).mode, 'light');
  assert.equal(read(dir).mode_auto, true);
  const p = withFiles(['README.md']);
  assert.equal(run(p, ['init', 'mode=prior-only', 'viewer=v']).status, 0);
  assert.equal(read(p).mode, 'prior-only');
  assert.equal(run(withFiles(['a.go']), ['init', 'flags=--light,--deep', 'viewer=v']).status, 2);
});

// B01 known defect: an informational waiver line used to poison a passing gate.
test('B01: finish ignores waiver notices but preserves real rules failures', () => {
  const notice = 'rules: row 4 violates db/AGENTS.md, waived by the operator: rollout flag is off';
  const ok = 'rules: 1 rule row(s): 1 violates, 0 complies, 0 unclear — ok';
  for (const [lines, expected] of [
    [[notice, ok], 'ok'],
    [[notice], undefined],
    [[notice, 'rules: row 5 is an unwaived violation', ok], 'fail'],
    [[ok, notice, 'rules: invalid waiver entry'], 'fail'],
  ]) {
    const dir = copyGood();
    assert.equal(run(dir, ['init']).status, 0); walk(dir);
    const r = run(dir, ['finish', 'gates=-'], lines.join('\n') + '\n');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(dir).gates.rules, expected);
  }
});
