// Structured entries: record.mjs (the agent-facing, validating command) and
// render-entries.mjs (today's files from the entries). Black-box only: every
// call is a subprocess with a temporary run, an allowlisted environment and
// no network, model or sleeps. The oracle is the stage-0 default cassette:
// its agent outputs, expressed as entries in fixtures/entries/default.json,
// must render back byte for byte.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const here = import.meta.dirname;
const cassette = path.join(here, 'fixtures/cassettes/default');
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/entries/default.json'), 'utf8'));
const scripts = path.resolve(here, '../scripts');
const harness = path.join(here, 'harness');
const READERS = ['reader-git', 'reader-probes', 'reader-pr'];

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-entries-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = path.join(dir, 'pr/raw');
  for (const d of [run, path.join(dir, 'home'), path.join(dir, 'hud')]) fs.mkdirSync(d, { recursive: true });
  const env = { PATH: path.join(dir, 'nobin'), HOME: path.join(dir, 'home'), HUD_ROOT: path.join(dir, 'hud') };
  const node = (file, args, input = '') => spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env, cwd: dir, input, timeout: 15000 });
  const must = (r, status, what) => { assert.equal(r.status, status, `${what}\n${r.stdout}\n${r.stderr}`); return r; };
  const script = (name, args = [], status = 0) => must(node(path.join(scripts, name), [run, ...args]), status, name);
  /** record.mjs <verb> <run> --agent <id>, the entry as JSON on stdin. */
  const record = (agent, verb, entry, status = 0) => {
    const input = typeof entry === 'string' ? entry : JSON.stringify(entry ?? {});
    return must(node(path.join(scripts, 'record.mjs'), [verb, run, '--agent', agent], input), status, `record ${agent} ${verb} ${input}`);
  };
  const status = (agent, code) => must(node(path.join(scripts, 'record.mjs'), ['status', run, '--agent', agent]), code, `status ${agent}`);
  const render = (agent) => JSON.parse(must(node(path.join(scripts, 'render-entries.mjs'), [run, '--agent', agent]), 0, `render ${agent}`).stdout);
  const read = (rel) => fs.readFileSync(path.join(run, rel), 'utf8');
  const exists = (rel) => fs.existsSync(path.join(run, rel));
  const entriesOf = (agent) => (exists(`work/entries/${agent}.jsonl`) ? read(`work/entries/${agent}.jsonl`) : '');
  const replay = (agent) => { for (const { verb, entry } of fixture.agents[agent]) record(agent, verb, entry); };

  // The run as phase 2 starts: evidence, the questions manifest, reader assignments.
  must(node(path.join(harness, 'fake-evidence.mjs'), [cassette, run]), 0, 'fake-evidence');
  script('questions-manifest.mjs', ['--mode', 'default']);
  fs.writeFileSync(path.join(run, 'work/assignments.json'), `${JSON.stringify(fixture.assignments, null, 2)}\n`);

  /** Through phase 3 (and optionally refute): entries, rendered, then the real merge. */
  const upTo = (phase) => {
    replay('questions'); render('questions');
    for (const id of READERS) { replay(id); render(id); }
    script('merge-decisions.mjs');
    if (phase === 'settle') return;
    replay('refute'); render('refute');
    script('merge-decisions.mjs');
  };
  return { dir, run, node, record, status, render, read, exists, entriesOf, replay, upTo, script };
}

const cassetteFile = (rel) => fs.readFileSync(path.join(cassette, rel), 'utf8');

// ── the oracle ─────────────────────────────────────────────────────────────

test('the default cassette expressed as entries renders back byte for byte', (t) => {
  const { replay, render, read, status, script, entriesOf } = setup(t);
  const same = (rel, source) => assert.equal(read(rel), cassetteFile(source), `${rel} differs from ${source}`);

  replay('questions');
  status('questions', 0);
  assert.deepEqual(render('questions'), { agent: 'questions', written: ['work/ledger.md'] });
  same('work/ledger.md', 'agents/questions/ledger.md');

  for (const id of READERS) {
    replay(id);
    status(id, 0);
    assert.deepEqual(render(id), { agent: id, written: [`work/decisions/${id}.md`, `work/claims/${id}.jsonl`] });
    same(`work/decisions/${id}.md`, `agents/${id}/decisions.md`);
    same(`work/claims/${id}.jsonl`, `agents/${id}/claims.jsonl`);
  }
  script('merge-decisions.mjs');

  replay('refute');
  status('refute', 0);
  assert.deepEqual(render('refute'), { agent: 'refute', written: ['work/refutations.md', 'work/claims/refute.jsonl'] });
  same('work/refutations.md', 'agents/refute/refutations.md');
  same('work/claims/refute.jsonl', 'agents/refute/claims.jsonl');
  script('merge-decisions.mjs');

  replay('triage');
  status('triage', 0);
  assert.deepEqual(render('triage'), { agent: 'triage', written: ['work/triage.md', 'work/findings.json', 'work/dimensions.json', 'work/shape.json'] });
  for (const f of ['triage.md', 'findings.json', 'dimensions.json', 'shape.json']) same(`work/${f}`, `agents/triage/${f}`);

  // Storage is append-only: one line per call, in call order.
  for (const [id, calls] of Object.entries(fixture.agents)) {
    const lines = entriesOf(id).trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.verb, l.entry]), calls.map((c) => [c.verb, c.entry]), `${id} entries`);
  }
});

test('rendering is deterministic and touches only the named agent\'s files', (t) => {
  const { upTo, render, read, run } = setup(t);
  upTo('refute');
  const merged = read('work/ledger.md');
  const before = read('work/decisions/reader-git.md');
  render('reader-git');
  assert.equal(read('work/decisions/reader-git.md'), before);
  // merge-decisions filled the ledger; rendering a reader must not reset it.
  assert.equal(read('work/ledger.md'), merged);
  assert.equal(fs.existsSync(path.join(run, 'work/triage.md')), false);
});

// ── open work and status ───────────────────────────────────────────────────

test('every call reports what is still open, and status exits 0 only when complete', (t) => {
  const { record, status } = setup(t);
  assert.match(status('reader-git', 1).stdout, /open: rows 1 and 3 still need a decision/);
  const r = record('reader-git', 'decide', fixture.agents['reader-git'][0].entry);
  assert.match(r.stdout, /^recorded decide row 1$/m);
  assert.match(r.stdout, /open: row 3 still needs a decision/);
  assert.match(status('reader-git', 1).stdout, /open: row 3 still needs a decision/);
  const done = record('reader-git', 'decide', fixture.agents['reader-git'][2].entry);
  assert.match(done.stdout, /open: nothing/);
  assert.match(status('reader-git', 0).stdout, /^complete$/m);
});

test('questions: open work names missing rows, uncited required sources and the operator row', (t) => {
  const { record, status, run } = setup(t);
  assert.match(status('questions', 1).stdout, /no ledger row yet/);
  record('questions', 'ledger-row', fixture.agents.questions[0].entry);
  record('questions', 'ledger-row', { ...fixture.agents.questions[2].entry, row: 3 });
  const open = status('questions', 1).stdout;
  assert.match(open, /row 2 is missing; rows run 1\.\.N/);
  assert.match(open, /no row cites \[`probe:deploy\/staging`\]/);
  assert.match(open, /no row cites \[`deep-skip`\]/);
  fs.writeFileSync(path.join(run, 'operator.md'), 'check the retry budget\n');
  assert.match(status('questions', 1).stdout, /operator\.md has input but no row starts \(operator\)/);
});

test('refute and triage: open work counts candidates, findings, dimensions and shape', (t) => {
  const { upTo, record, status } = setup(t);
  upTo('settle');
  assert.match(status('refute', 1).stdout, /open: candidates 1, 2 and 3 still need a verdict/);
  record('refute', 'refute', fixture.agents.refute[0].entry);
  assert.match(status('refute', 1).stdout, /candidates 2 and 3 still need a verdict/);
  for (const [n, verdict] of [[2, 'stands'], [3, 'falls']]) record('refute', 'refute', { finding: `#${n}`, verdict, why: 'same shape at `git/diff.patch` hunk 1' });
  status('refute', 0);

  record('triage', 'disposition', fixture.agents.triage[0].entry);
  const open = status('triage', 1).stdout;
  assert.match(open, /candidates 2 and 3 still need a disposition/);
  assert.match(open, /candidate 1 \(row 1\) is confirmed, but no finding cites row 1/);
  assert.match(open, /8 dimensions still need a result/);
  assert.match(open, /shape still needs a value/);
  record('triage', 'finding', { tag: 'Non-blocking', title: 'helper could be generic', file_line: 'x.go:1', blast: 'none', rows: [3], claims: ['reader-git-1'] });
  assert.match(status('triage', 1).stdout, /finding "helper could be generic" rests on no confirmed, revised or already-raised candidate/);
});

// ── a newer entry replaces an older one ────────────────────────────────────

test('a newer entry for the same key replaces the older one; history is kept', (t) => {
  const { record, render, read, entriesOf, upTo } = setup(t);
  upTo('settle');
  const first = entriesOf('reader-git');
  record('reader-git', 'decide', { row: 1, decision: 'Yes — order is fine (`git/diff.patch` hunk 1).' });
  record('reader-git', 'claim', { id: 'reader-git-1', class: 'RAN', kind: 'text', text: 'revised', source: 'git/diff.patch', row: 1 });
  render('reader-git');
  assert.equal(read('work/decisions/reader-git.md'), '| 1 | Yes — order is fine (`git/diff.patch` hunk 1). |\n| 3 | Yes — 1k via `config.go:41`. → candidate: helper could be generic |\n');
  assert.equal(read('work/claims/reader-git.jsonl'), '{"id": "reader-git-1", "class": "RAN", "kind": "text", "text": "revised", "source": "git/diff.patch", "row": 1}\n');
  assert.ok(entriesOf('reader-git').startsWith(first), 'earlier lines are never rewritten');
  assert.equal(entriesOf('reader-git').trimEnd().split('\n').length, 5);
});

test('withdraw removes a key from the render without rewriting history', (t) => {
  const { record, render, read, status, entriesOf } = setup(t);
  for (const c of fixture.agents.questions) record('questions', c.verb, c.entry);
  record('questions', 'ledger-row', { row: 7, question: 'Typo row?', settled_by: '`git/files`' });
  assert.match(status('questions', 0).stdout, /complete/);
  const r = record('questions', 'withdraw', { verb: 'ledger-row', key: 7 });
  assert.match(r.stdout, /^withdrew ledger-row row 7$/m);
  render('questions');
  assert.equal(read('work/ledger.md'), cassetteFile('agents/questions/ledger.md'));
  assert.equal(entriesOf('questions').trimEnd().split('\n').length, 8);
  record('questions', 'withdraw', { verb: 'ledger-row', key: 9 }, 1);
});

// ── validation: each rule, nothing recorded on rejection ───────────────────

/** Every rejection exits 1, says why on stderr and leaves the entries untouched. */
function rejects(ctx, agent, verb, entry, why) {
  const before = ctx.entriesOf(agent);
  const r = ctx.record(agent, verb, entry, 1);
  assert.match(r.stderr, why);
  assert.equal(ctx.entriesOf(agent), before, `${agent} ${verb}: a rejected call must record nothing`);
  return r;
}

test('ledger rows: required sources come from the manifest, and stay out of the question text', (t) => {
  const ctx = setup(t);
  const row = fixture.agents.questions[1].entry;
  rejects(ctx, 'questions', 'ledger-row', { ...row, sources: ['probe:invented/x'] }, /source probe:invented\/x is not in work\/questions-manifest\.json/);
  rejects(ctx, 'questions', 'ledger-row', { ...row, sources: [], question: 'Safe? [`probe:deploy/staging`]' }, /put the source in "sources"/);
  rejects(ctx, 'questions', 'ledger-row', { ...row, row: 0 }, /row must be a whole number from 1/);
  rejects(ctx, 'questions', 'ledger-row', { ...row, settled_by: '' }, /settled_by/);
  rejects(ctx, 'questions', 'ledger-row', { ...row, settled_by: '`probes/deploy/missing.out`' }, /cites probes\/deploy\/missing\.out, which is not under evidence\//);
  rejects(ctx, 'questions', 'ledger-row', { ...row, question: 'two\nlines' }, /one line/);
});

test('ledger rows: the budget is enforced as check.mjs counts it', (t) => {
  const ctx = setup(t);
  const m = JSON.parse(ctx.read('work/questions-manifest.json'));
  fs.writeFileSync(path.join(ctx.run, 'work/questions-manifest.json'), JSON.stringify({ ...m, budget: 3, remaining: 1, overflow: { ...m.overflow, budget: 3 } }));
  for (const c of fixture.agents.questions.slice(0, 3)) ctx.record('questions', c.verb, c.entry);
  rejects(ctx, 'questions', 'ledger-row', fixture.agents.questions[3].entry, /4 rows would count against the default budget of 3/);
  // An operator row is exempt, and a correction of an existing row is not a new one.
  ctx.record('questions', 'ledger-row', { row: 4, question: '(operator) Is the retry budget documented?', settled_by: '`pr/context.json` body' });
  ctx.record('questions', 'ledger-row', { ...fixture.agents.questions[0].entry, question: 'Does the guard run first?' });
});

test('ledger rows need the questions manifest', (t) => {
  const ctx = setup(t);
  fs.rmSync(path.join(ctx.run, 'work/questions-manifest.json'));
  rejects(ctx, 'questions', 'ledger-row', fixture.agents.questions[0].entry, /work\/questions-manifest\.json is missing/);
});

test('decisions: assigned rows only, candidate in its own field, never "none"', (t) => {
  const ctx = setup(t);
  rejects(ctx, 'reader-git', 'decide', { row: 2, decision: 'Yes — `git/files`.' }, /row 2 is not assigned to reader-git/);
  rejects(ctx, 'reader-git', 'decide', { row: 1, decision: 'No — `git/diff.patch` hunk 1. → candidate: x' }, /put the candidate in "candidate"/);
  rejects(ctx, 'reader-git', 'decide', { row: 1, decision: 'No.', candidate: 'none' }, /leave "candidate" out/);
  rejects(ctx, 'reader-git', 'decide', { row: 1, decision: 'No — `git/nope.patch`.' }, /cites git\/nope\.patch, which is not under evidence\//);
  rejects(ctx, 'reader-git', 'decide', { row: 1 }, /decision/);
  rejects(ctx, 'reader-git', 'decide', { row: 1, decision: 'x', note: 'typo field' }, /unknown field "note"/);
});

test('claims: kind is required (B03), sources must exist, ids and rows are the agent\'s own', (t) => {
  const ctx = setup(t);
  ctx.upTo('settle');
  const claim = fixture.agents.refute.find((c) => c.verb === 'claim').entry;
  const { kind, ...noKind } = claim;
  rejects(ctx, 'refute', 'claim', noKind, /kind must be one of behavior, text, history/);
  rejects(ctx, 'refute', 'claim', { ...claim, class: 'GUESSED' }, /class must be one of RAN, READ, ASSUMED/);
  rejects(ctx, 'refute', 'claim', { ...claim, source: 'work/observe/refute-1.json' }, /cites work\/observe\/refute-1\.json, which the run does not hold/);
  rejects(ctx, 'refute', 'claim', { ...claim, source: ['git/diff.patch', 'probes/x/y.out'] }, /cites probes\/x\/y\.out/);
  rejects(ctx, 'refute', 'claim', { ...claim, id: 'reader-git-9' }, /claim ids are refute-<n>/);
  rejects(ctx, 'refute', 'claim', { ...claim, row: 2 }, /row 2 is no candidate's row/);
  rejects(ctx, 'refute', 'claim', { ...claim, unobservable: 'needs prod' }, /only on a READ behavior claim/);
  // A reader's claims, like its decisions, are about its own rows only.
  rejects(ctx, 'reader-git', 'claim', { ...fixture.agents['reader-git'][1].entry, row: 2 }, /row 2 is not assigned to reader-git/);
  // A worktree file is not the run's to check; a recording that exists is accepted.
  fs.mkdirSync(path.join(ctx.run, 'work/observe'), { recursive: true });
  fs.writeFileSync(path.join(ctx.run, 'work/observe/refute-2.json'), '{}\n');
  ctx.record('refute', 'claim', { ...claim, id: 'refute-2', class: 'RAN', kind: 'behavior', source: 'work/observe/refute-2.json' });
  ctx.record('refute', 'claim', { ...claim, id: 'refute-3', source: 'handler.go:88' });
  ctx.record('refute', 'claim', { ...claim, id: 'refute-4', kind: 'behavior', unobservable: 'needs prod traffic' });
});

test('refutations: name a candidate, a known verdict, and a falls cites evidence', (t) => {
  const ctx = setup(t);
  ctx.upTo('settle');
  rejects(ctx, 'refute', 'refute', { finding: 'something else entirely', verdict: 'stands', why: '`git/diff.patch`' }, /names no candidate in work\/candidates\.md/);
  rejects(ctx, 'refute', 'refute', { finding: '#1', verdict: 'maybe', why: '`git/diff.patch`' }, /verdict "maybe" is not stands, falls or narrows/);
  rejects(ctx, 'refute', 'refute', { finding: '#1', verdict: 'falls', why: 'it just does not' }, /falls with no citation/);
});

test('refute and triage need the merged candidates', (t) => {
  const ctx = setup(t);
  rejects(ctx, 'refute', 'refute', fixture.agents.refute[0].entry, /work\/candidates\.md is missing/);
  rejects(ctx, 'triage', 'disposition', fixture.agents.triage[0].entry, /work\/candidates\.md is missing/);
});

test('triage: dispositions, findings, dimensions and shape are checked against the run', (t) => {
  const ctx = setup(t);
  ctx.upTo('refute');
  const f = fixture.agents.triage[3].entry;
  rejects(ctx, 'triage', 'disposition', { candidate: 4, disposition: 'confirmed', reason: 'x' }, /candidate 4 is not in work\/candidates\.md \(3 candidates\)/);
  rejects(ctx, 'triage', 'disposition', { candidate: 1, disposition: 'accepted', reason: 'x' }, /disposition must be one of/);
  rejects(ctx, 'triage', 'finding', { ...f, tag: 'Critical' }, /tag must be one of Blocking, Non-blocking, Question, Observation/);
  rejects(ctx, 'triage', 'finding', { ...f, rows: [9] }, /row 9 is not a ledger row/);
  rejects(ctx, 'triage', 'finding', { ...f, claims: ['reader-git-7'] }, /claim reader-git-7 is not in work\/claims\.jsonl/);
  rejects(ctx, 'triage', 'finding', { ...f, tag: 'Question' }, /a Question carries could_block/);
  rejects(ctx, 'triage', 'finding', { ...f, could_block: true }, /could_block belongs on a Question only/);
  rejects(ctx, 'triage', 'finding', { ...f, dimension: 'vibes' }, /dimension must be one of/);
  rejects(ctx, 'triage', 'finding', { ...f, audience: 'reviewer' }, /a reviewer-only finding is never Blocking/);
  rejects(ctx, 'triage', 'dimension', { dimension: 'vibes', result: 'CLEAR', evidence: 'x' }, /dimension must be one of/);
  rejects(ctx, 'triage', 'dimension', { dimension: 'security', result: 'FINE', evidence: 'x' }, /result must be one of FINDING, CLEAR, N\/A, NOT ASSESSED/);
  rejects(ctx, 'triage', 'shape', { shape: 'rewrite' }, /shape must be one of/);
});

test('bad input: not JSON, not an object, a verb outside the agent\'s phase', (t) => {
  const ctx = setup(t);
  rejects(ctx, 'reader-git', 'decide', '{not json', /entry is not JSON/);
  rejects(ctx, 'reader-git', 'decide', '[1]', /entry must be a JSON object/);
  rejects(ctx, 'reader-git', 'ledger-row', fixture.agents.questions[0].entry, /reader-git \(reader\) records decide, claim, withdraw; not ledger-row/);
  rejects(ctx, 'questions', 'finding', fixture.agents.triage[3].entry, /not finding/);
});

// ── isolation ──────────────────────────────────────────────────────────────

test('an agent can neither write nor read another agent\'s rows', (t) => {
  const ctx = setup(t);
  const secret = 'SECRET-PROBES-REASONING';
  ctx.record('reader-probes', 'decide', { row: 2, decision: `**Unresolved** — ${secret} (\`probes/deploy/staging.err\`).` });
  const probesBefore = ctx.entriesOf('reader-probes');

  // Writing: another reader's row, another reader's claim id.
  const w = rejects(ctx, 'reader-git', 'decide', { row: 2, decision: 'Yes.' }, /row 2 is not assigned to reader-git/);
  assert.doesNotMatch(w.stderr, /reader-probes/, 'a refusal does not say whose row it is');
  rejects(ctx, 'reader-git', 'claim', { ...fixture.agents['reader-probes'][0].entry }, /claim ids are reader-git-<n>/);
  assert.equal(ctx.entriesOf('reader-probes'), probesBefore);

  // Reading: nothing reader-git can call prints reader-probes' entries.
  const outputs = [
    ctx.status('reader-git', 1),
    ctx.record('reader-git', 'decide', fixture.agents['reader-git'][0].entry),
    ctx.record('reader-git', 'withdraw', { verb: 'decide', key: 2 }, 1),
    ctx.record('reader-git', 'decide', { row: 4, decision: 'x' }, 1),
  ];
  for (const r of outputs) assert.doesNotMatch(r.stdout + r.stderr, new RegExp(`${secret}|reader-probes`));
});

test('agent ids are names, not paths, and need a role in this run', (t) => {
  const ctx = setup(t);
  for (const bad of ['../questions', 'reader-git/../x', 'Reader-Git', '']) {
    const r = ctx.node(path.join(scripts, 'record.mjs'), ['decide', ctx.run, '--agent', bad], '{"row":1,"decision":"x"}');
    assert.equal(r.status, 2, `${bad}: ${r.stderr}`);
  }
  rejects(ctx, 'reader-zzz', 'decide', { row: 1, decision: 'x' }, /reader-zzz has no role in this run/);
  assert.equal(ctx.exists('work/entries/reader-zzz.jsonl'), false);
});

test('a run that issues no tickets takes a name and refuses a ticket; a call names its caller one way only', (t) => {
  const ctx = setup(t);
  const rec = path.join(scripts, 'record.mjs');
  const row = fixture.agents.questions[0].entry;
  // Nothing drives this run, so nothing issued a ticket: a name is all there is.
  assert.equal(ctx.exists('work/tickets.jsonl'), false);
  ctx.record('questions', 'ledger-row', row);
  assert.doesNotMatch(ctx.entriesOf('questions'), /"ticket"/, 'a line recorded under a name carries no ticket');
  const before = ctx.entriesOf('questions');
  const ticketed = ctx.node(rec, ['ledger-row', ctx.run, '--ticket', '0'.repeat(16)], JSON.stringify({ ...row, row: 2 }));
  assert.equal(ticketed.status, 1, ticketed.stderr);
  assert.match(ticketed.stderr, /rejected: this run has issued no tickets/);
  assert.equal(ticketed.stdout, '');
  for (const flags of [['--agent', 'questions', '--ticket', '0'.repeat(16)], ['--ticket'], []]) {
    assert.equal(ctx.node(rec, ['ledger-row', ctx.run, ...flags], JSON.stringify(row)).status, 2, flags.join(' '));
  }
  const asked = ctx.node(rec, ['status', ctx.run, '--ticket', '0'.repeat(16)]);
  assert.equal(asked.status, 1);
  assert.match(asked.stderr, /rejected: this run has issued no tickets/);
  assert.equal(ctx.entriesOf('questions'), before);
});

test('usage errors exit 2', (t) => {
  const ctx = setup(t);
  const rec = path.join(scripts, 'record.mjs');
  for (const args of [[], ['decide'], ['decide', ctx.run], ['frobnicate', ctx.run, '--agent', 'questions']]) {
    assert.equal(ctx.node(rec, args).status, 2, args.join(' '));
  }
  assert.equal(ctx.node(path.join(scripts, 'render-entries.mjs'), []).status, 2);
  assert.equal(ctx.node(path.join(scripts, 'render-entries.mjs'), [ctx.run, '--agent', 'reader-zzz']).status, 1);
});

test('withdrawing shape removes its previously rendered file without touching other output', (t) => {
  const ctx = setup(t);
  ctx.upTo('refute');
  ctx.replay('triage');
  ctx.render('triage');
  const findings = ctx.read('work/findings.json');
  const history = ctx.entriesOf('triage');
  assert.equal(ctx.exists('work/shape.json'), true);
  ctx.record('triage', 'withdraw', { verb: 'shape', key: 'shape' });
  assert.match(ctx.status('triage', 1).stdout, /shape still needs a value/);
  ctx.render('triage');
  assert.equal(ctx.exists('work/shape.json'), false);
  assert.equal(ctx.read('work/findings.json'), findings);
  assert.ok(ctx.entriesOf('triage').startsWith(history));
  ctx.render('triage'); // removal is idempotent
  assert.equal(ctx.exists('work/shape.json'), false);
  ctx.record('triage', 'shape', { shape: 'refactor' });
  ctx.render('triage');
  assert.deepEqual(JSON.parse(ctx.read('work/shape.json')), { shape: 'refactor' });
});
