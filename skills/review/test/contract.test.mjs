// The entry contract is review's; the recorder is not. These tests hold that
// line from both sides:
//
//   - a run that names another skill is recorded, checked, owed, rendered,
//     finished and waited for under that skill's contract, by the same
//     commands, with no file of the recorder's edited;
//   - a run that names none is held to the contract this skill's definition
//     names, and the definition is the one place that names it;
//   - a run names a skill and never a file: nothing written in a run directory
//     makes the recorder load a module by path, and review's driver dispatches
//     nothing in a run that names a contract at all;
//   - the recorder's code names nothing of review's and imports nothing of it.
//
// A run names a skill beside the recorder's own, so the tests work on a
// skills directory of their own: a temporary one holding a copy of this
// skill's scripts/ and adapter/ as `review`, with the fixture skills beside
// it. Every command is a subprocess with a temporary run, an allowlisted
// environment and no network, model or sleeps. The driver's part (naming the
// skill, opening the ticket store, issuing a ticket) is called directly, the
// way a second pipeline's driver would call it.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const here = import.meta.dirname;
const skill = path.resolve(here, '..');
const scripts = path.join(skill, 'scripts');
const adapter = path.join(skill, 'adapter');
const definitionFile = path.join(adapter, 'definition.json');
const definition = JSON.parse(fs.readFileSync(definitionFile, 'utf8'));
const fixtureSkills = path.join(here, 'fixtures/skills');

// The hand-in machinery: what records, renders, tickets, finishes and waits.
const RECORDER = ['scripts/record.mjs', 'scripts/render-entries.mjs', 'scripts/hand-in.mjs', 'scripts/tickets.mjs', 'adapter/ready.mjs', 'adapter/wait.mjs', 'adapter/io.mjs'];

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-contract-skills-')));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
/** A skills directory: this skill as `review` (all of scripts/ and adapter/, or only `files`), the fixture skills beside it. */
function installed(name, files) {
  const root = path.join(temp, name);
  if (files) for (const rel of files) { fs.mkdirSync(path.dirname(path.join(root, 'review', rel)), { recursive: true }); fs.copyFileSync(path.join(skill, rel), path.join(root, 'review', rel)); }
  else for (const d of ['scripts', 'adapter']) fs.cpSync(path.join(skill, d), path.join(root, 'review', d), { recursive: true });
  for (const other of fs.readdirSync(fixtureSkills)) fs.cpSync(path.join(fixtureSkills, other), path.join(root, other), { recursive: true });
  return root;
}
const root = installed('skills');
const lib = (at, rel) => import(pathToFileURL(path.join(at, 'review', rel)).href);
const { contractFile, contractOf, nameContract, namesContract } = await lib(root, 'scripts/hand-in.mjs');
const { issue, openStore } = await lib(root, 'scripts/tickets.mjs');
// Review's own contract, reached the only way anything reaches it.
const own = await contractOf(path.join(root, 'review/adapter/definition.json'));
const definitionOf = (name, at = root) => path.join(at, name, 'adapter/definition.json');

/** A skill beside the recorder: a definition, which names contract.mjs unless given, and that module when given. */
function skillWith(name, moduleText, definitionText = '{"version":1,"contract":"contract.mjs"}') {
  const at = path.join(root, name, 'adapter');
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, 'definition.json'), definitionText);
  if (moduleText != null) fs.writeFileSync(path.join(at, 'contract.mjs'), moduleText);
  return path.join(at, 'contract.mjs');
}

const SHAPE = 'work/contract.json is not {"version": 1, "skill": "<the name of a skill beside this one>"}';
const NOTHING_OPEN = 'open: nothing; status will pass\n';

function setup(t, named, at = root) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = path.join(dir, 'run');
  for (const d of [path.join(run, 'work'), path.join(dir, 'home'), path.join(dir, 'hud')]) fs.mkdirSync(d, { recursive: true });
  const env = { PATH: path.join(dir, 'nobin'), HOME: path.join(dir, 'home'), HUD_ROOT: path.join(dir, 'hud') };
  /** One call of the installed recorder, as [exit, stdout, stderr]. */
  const node = (rel, args, input = '') => {
    const r = spawnSync(process.execPath, [path.join(at, 'review', rel), ...args], { encoding: 'utf8', env, cwd: dir, input, timeout: 15000 });
    return [r.status, r.stdout, r.stderr];
  };
  const as = (who) => (who.startsWith('ticket:') ? ['--ticket', who.slice(7)] : ['--agent', who]);
  /** record.mjs <verb> <run> --agent <id> | --ticket <t>; `who` is an agent id or `ticket:<t>`. */
  const record = (who, verb, entry) => node('scripts/record.mjs', [verb, run, ...as(who)], JSON.stringify(entry));
  const status = (who) => node('scripts/record.mjs', ['status', run, ...as(who)]);
  const render = (agent) => node('scripts/render-entries.mjs', [run, '--agent', agent]);
  const ready = (ticket) => node('adapter/ready.mjs', [run, '--ticket', ticket]);
  const wait = (...agents) => node('adapter/wait.mjs', [run, '0', ...agents])[0];
  const work = (rel) => path.join(run, 'work', rel);
  const put = (rel, value) => fs.writeFileSync(work(rel), typeof value === 'string' ? value : JSON.stringify(value));
  const read = (rel) => fs.readFileSync(work(rel), 'utf8');
  const has = (rel) => fs.existsSync(work(rel));
  const lines = (agent) => (has(`entries/${agent}.jsonl`) ? read(`entries/${agent}.jsonl`).split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  if (named) nameContract(run, named);
  return { dir, run, record, status, render, ready, wait, put, read, has, lines };
}
/** What a driver does before its first dispatch: a phase that is running, and the ticket store. */
function drive(run, tickets = { issue, openStore }) {
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ engine: { tasks: { build: { status: 'running' } } } }));
  tickets.openStore(run);
  return (agent) => tickets.issue(run, { agent, phase: 'build', attempt: 1 });
}

// ── another contract, the same commands ────────────────────────────────────

test('a run that names another skill is recorded, checked and owed under that skill\'s contract', (t) => {
  const { record, status, put, lines } = setup(t, 'crew');
  put('crew.json', { w1: [1, 2], w2: [3] });

  assert.deepEqual(status('planner'), [1, 'open: no step planned yet\n', '']);
  assert.deepEqual(record('planner', 'plan', { step: 1, text: 'Read the brief' }), [0, `recorded plan step 1\n${NOTHING_OPEN}`, '']);
  assert.deepEqual(status('planner'), [0, 'complete\n', '']);

  // Open work is the contract's to say, one line for each thing owed.
  const owed = 'open: step 1 still needs a report\nopen: step 2 still needs a report\n';
  assert.deepEqual(status('w1'), [1, owed, '']);
  assert.deepEqual(record('w1', 'report', { step: 1, outcome: 'done' }), [0, 'recorded report step 1\nopen: step 2 still needs a report\n', '']);
  // A key reads as the contract describes it for that verb.
  assert.deepEqual(record('w1', 'note', { id: 'n1', text: 'The brief is two pages' }), [0, 'recorded note "n1"\nopen: step 2 still needs a report\n', '']);

  // The contract's check refuses an entry, with every reason, and nothing is recorded.
  assert.deepEqual(record('w1', 'report', { step: 3, outcome: 'maybe', extra: 1 }), [1, 'open: step 2 still needs a report\n', [
    'rejected: unknown field "extra"; report takes step, outcome',
    'rejected: outcome must be one of done, blocked',
    'rejected: step 3 was not given to w1', '',
  ].join('\n')]);
  // A role records its own verbs, and the refusal lists them from the contract.
  assert.deepEqual(record('w1', 'plan', { step: 9, text: 'Mine now' }), [1, 'open: step 2 still needs a report\n', 'rejected: w1 (worker) records report, note, withdraw; not plan\n']);
  assert.deepEqual(record('planner', 'report', { step: 1, outcome: 'done' }), [1, NOTHING_OPEN, 'rejected: planner (planner) records plan, withdraw; not report\n']);
  // Who has a role is the contract's to say.
  assert.deepEqual(record('w9', 'report', { step: 1, outcome: 'done' }), [1, '', 'rejected: w9 has no role in this run (planner, or a worker in work/crew.json)\n']);
  assert.deepEqual(status('w9'), [1, '', 'rejected: w9 has no role in this run (planner, or a worker in work/crew.json)\n']);

  assert.deepEqual(lines('w1'), [
    { verb: 'report', key: 1, entry: { step: 1, outcome: 'done' } },
    { verb: 'note', key: 'n1', entry: { id: 'n1', text: 'The brief is two pages' } },
  ], 'only the accepted calls are in the log');
  assert.deepEqual(lines('w9'), []);

  assert.deepEqual(record('w1', 'report', { step: 2, outcome: 'blocked' }), [0, `recorded report step 2\n${NOTHING_OPEN}`, '']);
  assert.deepEqual(status('w1'), [0, 'complete\n', '']);
  assert.deepEqual(status('w2'), [1, 'open: step 3 still needs a report\n', ''], 'one agent\'s entries say nothing of another\'s');
});

test('the verbs a call may name are the run\'s contract\'s: review\'s are unknown there, and the other way round', (t) => {
  const other = setup(t, 'crew');
  other.put('crew.json', { w1: [1] });
  const [exit, out, err] = other.record('w1', 'decide', { row: 1, decision: 'yes' });
  assert.deepEqual([exit, out], [2, '']);
  assert.match(err, /^record: unknown verb decide; verbs are plan, report, note, withdraw, status\nusage: /);
  assert.deepEqual(other.record('questions', 'plan', { step: 1, text: 'x' }), [1, '', 'rejected: questions has no role in this run (planner, or a worker in work/crew.json)\n']);

  // A run that names no skill is held to the contract this skill's definition names.
  const mine = setup(t);
  const verbs = [...new Set(Object.values(own.VERBS).flat()), 'withdraw'];
  const refused = mine.record('planner', 'plan', { step: 1, text: 'x' });
  assert.deepEqual(refused.slice(0, 2), [2, '']);
  assert.ok(refused[2].startsWith(`record: unknown verb plan; verbs are ${verbs.join(', ')}, status\nusage: `), refused[2]);
  assert.deepEqual(mine.status('planner'), [1, '', `rejected: planner has no role in this run (${own.ROLES})\n`]);
  // Naming a skill is all that changes which contract it is.
  nameContract(mine.run, 'crew');
  assert.deepEqual(mine.record('planner', 'plan', { step: 1, text: 'x' }), [0, `recorded plan step 1\n${NOTHING_OPEN}`, '']);
});

test('withdraw is the recorder\'s verb: it works under a contract that has no code for it', (t) => {
  const { record, render, put, read, has, lines } = setup(t, 'crew');
  put('crew.json', { w1: [1, 2] });
  record('w1', 'report', { step: 1, outcome: 'done' });
  record('w1', 'report', { step: 2, outcome: 'done' });
  record('w1', 'note', { id: 'n1', text: 'Keep' });
  assert.deepEqual(render('w1'), [0, `${JSON.stringify({ agent: 'w1', written: ['work/reports/w1.md', 'work/notes/w1.md'] })}\n`, '']);

  assert.deepEqual(record('w1', 'withdraw', { verb: 'report', key: 2 }), [0, 'withdrew report step 2\nopen: step 2 still needs a report\n', '']);
  const open = 'open: step 2 still needs a report\n';
  assert.deepEqual(record('w1', 'withdraw', { verb: 'report', key: 2 }), [1, open, 'rejected: nothing recorded for report step 2 to withdraw\n'], 'it is gone, so there is nothing to withdraw twice');
  assert.deepEqual(record('w1', 'withdraw', { verb: 'report', key: 7 }), [1, open, 'rejected: nothing recorded for report step 7 to withdraw\n']);
  assert.deepEqual(record('w1', 'withdraw', { verb: 'plan', key: 1 }), [1, open, 'rejected: withdraw takes the verb of an entry you recorded: report, note\n']);
  assert.deepEqual(record('w1', 'withdraw', { verb: 'note', key: 'n1', why: 'a typo' }), [1, open, 'rejected: unknown field "why"; withdraw takes verb, key\n']);
  // With more than one thing wrong, the verb is answered before the key, and either before an unknown field.
  const notYours = 'rejected: withdraw takes the verb of an entry you recorded: report, note\n';
  assert.deepEqual(record('w1', 'withdraw', { verb: 'plan', key: 7, why: 'x' }), [1, open, notYours]);
  assert.deepEqual(record('w1', 'withdraw', { key: 1, why: 'x' }), [1, open, notYours]);
  assert.deepEqual(record('w1', 'withdraw', { verb: 'report', key: 7, why: 'x', more: 2 }), [1, open, 'rejected: nothing recorded for report step 7 to withdraw\n']);
  assert.deepEqual(record('w1', 'withdraw', { verb: 'report', why: 'x' }), [1, open, 'rejected: nothing recorded for report step undefined to withdraw\n']);
  // Only a withdrawal that would otherwise stand is told of its unknown fields, and of each.
  assert.deepEqual(record('w1', 'withdraw', { verb: 'note', key: 'n1', why: 'a typo', more: 2 }), [1, open, 'rejected: unknown field "why"; withdraw takes verb, key\nrejected: unknown field "more"; withdraw takes verb, key\n']);
  assert.equal(lines('w1').length, 4, 'a refused withdrawal writes nothing');
  assert.deepEqual(lines('w1').at(-1), { verb: 'withdraw', key: 2, entry: { verb: 'report', key: 2 } }, 'history is kept: the withdrawal is a line of its own');

  assert.deepEqual(record('w1', 'withdraw', { verb: 'note', key: 'n1' }), [0, `withdrew note "n1"\n${open}`, '']);
  // The render follows: the withdrawn report is out, and the file with nothing left to hold is removed.
  assert.deepEqual(render('w1'), [0, `${JSON.stringify({ agent: 'w1', written: ['work/reports/w1.md'], removed: ['work/notes/w1.md'] })}\n`, '']);
  assert.equal(read('reports/w1.md'), '- step 1: done\n');
  assert.equal(has('notes/w1.md'), false);
});

test('under review\'s contract a withdrawal is answered as it was when the contract checked it, whatever is wrong with it', (t) => {
  const { record, put, lines } = setup(t);
  put('assignments.json', { version: 1, readers: { 'reader-git': [1] } });
  const answer = (who, entry) => { const [exit, , err] = record(who, 'withdraw', entry); return [exit, err]; };
  // These are the old scripts/entries.mjs's answers, word for word and in its order.
  const notYours = 'rejected: withdraw takes the verb of an entry you recorded: decide, claim\n';
  assert.deepEqual(answer('reader-git', { verb: 'ledger-row', key: 1, why: 'x' }), [1, notYours]);
  assert.deepEqual(answer('reader-git', { key: 1, why: 'x' }), [1, notYours]);
  assert.deepEqual(answer('reader-git', { verb: 'decide', key: 1, why: 'x', more: 2 }), [1, 'rejected: nothing recorded for decide row 1 to withdraw\n']);
  assert.deepEqual(answer('questions', { verb: 'decide', key: 1, why: 'x' }), [1, 'rejected: withdraw takes the verb of an entry you recorded: ledger-row\n']);
  assert.deepEqual(answer('questions', { verb: 'ledger-row', why: 'x' }), [1, 'rejected: nothing recorded for ledger-row row undefined to withdraw\n']);
  assert.deepEqual(answer('refute', { verb: 'claim', key: 'refute-1', extra: true }), [1, 'rejected: nothing recorded for claim refute-1 to withdraw\n']);

  assert.deepEqual(record('reader-git', 'decide', { row: 1, decision: 'clean' }), [0, `recorded decide row 1\n${NOTHING_OPEN}`, '']);
  assert.deepEqual(answer('reader-git', { verb: 'decide', key: 1, why: 'x', more: 2 }), [1, 'rejected: unknown field "why"; withdraw takes verb, key\nrejected: unknown field "more"; withdraw takes verb, key\n']);
  assert.deepEqual(record('reader-git', 'withdraw', { verb: 'decide', key: 1 }), [0, 'withdrew decide row 1\nopen: row 1 still needs a decision\n', '']);
  assert.deepEqual(lines('reader-git'), [
    { verb: 'decide', key: 1, entry: { row: 1, decision: 'clean' } },
    { verb: 'withdraw', key: 1, entry: { verb: 'decide', key: 1 } },
  ]);
});

test('the renderer writes what the run\'s contract renders, for that agent only', (t) => {
  const { record, render, put, read, has } = setup(t, 'crew');
  put('crew.json', { w1: [1], w2: [2] });
  record('planner', 'plan', { step: 2, text: 'Write it up' });
  record('planner', 'plan', { step: 1, text: 'Read the brief' });
  record('planner', 'plan', { step: 2, text: 'Write it up, briefly' });   // a newer entry for a key replaces the older
  record('w1', 'report', { step: 1, outcome: 'blocked' });
  assert.deepEqual(render('planner'), [0, `${JSON.stringify({ agent: 'planner', written: ['work/plan.md'] })}\n`, '']);
  assert.equal(read('plan.md'), '1. Read the brief\n2. Write it up, briefly\n');
  assert.equal(has('reports/w1.md'), false, 'rendering one agent writes nothing of another\'s');
  assert.deepEqual(render('w1'), [0, `${JSON.stringify({ agent: 'w1', written: ['work/reports/w1.md'], removed: ['work/notes/w1.md'] })}\n`, '']);
  assert.equal(read('reports/w1.md'), '- step 1: blocked\n');
  assert.deepEqual(render('w9'), [1, '', 'render-entries: w9 has no role in this run\n']);
});

test('under tickets, the done call and the wait are answered by the run\'s contract too', (t) => {
  const { run, record, render, ready, wait, put, read } = setup(t, 'crew');
  put('crew.json', { w1: [1] });
  const ticket = drive(run);
  const planner = ticket('planner'), w1 = ticket('w1');

  assert.deepEqual(record('planner', 'plan', { step: 1, text: 'By name' }), [1, '', 'rejected: this run takes a ticket, not an agent name; run the record command from your prompt exactly as it is written there\n']);
  assert.deepEqual(ready(planner), [1, 'open: no step planned yet\n', ''], 'the done call refuses open work, in the contract\'s words');
  assert.equal(wait('planner', 'w1'), 3);

  assert.deepEqual(record(`ticket:${planner}`, 'plan', { step: 1, text: 'Read the brief' }), [0, `recorded plan step 1\n${NOTHING_OPEN}`, '']);
  assert.equal(wait('planner'), 3, 'entries that pass are not an agent that has finished');
  assert.deepEqual(ready(planner), [0, 'complete\n', '']);
  assert.equal(wait('planner'), 0);
  assert.equal(wait('planner', 'w1'), 3, 'the wait is for every agent named');

  assert.deepEqual(ready(w1), [1, 'open: step 1 still needs a report\n', '']);
  assert.deepEqual(record(`ticket:${w1}`, 'report', { step: 1, outcome: 'done' }), [0, `recorded report step 1\n${NOTHING_OPEN}`, '']);
  assert.deepEqual(ready(w1), [0, 'complete\n', '']);
  assert.equal(wait('planner', 'w1'), 0);

  // The done line closed each log, whatever the contract.
  assert.deepEqual(record(`ticket:${planner}`, 'plan', { step: 2, text: 'Too late' }), [1, '', 'rejected: planner has said it is done; nothing more is accepted from it. Stop here\n']);
  assert.equal(render('planner')[0], 0);
  assert.equal(read('plan.md'), '1. Read the brief\n');
});

test('a contract\'s optional parts have plain defaults: a key reads as itself, and no line says who has a role', (t) => {
  const { record, status, render, read } = setup(t, 'bare');
  assert.deepEqual(status('scribe'), [1, 'open: no line yet\n', '']);
  assert.deepEqual(record('scribe', 'line', { n: 3 }), [0, `recorded line 3\n${NOTHING_OPEN}`, '']);
  assert.deepEqual(record('scribe', 'line', { n: 'three' }), [1, NOTHING_OPEN, 'rejected: n must be a whole number\n']);
  assert.deepEqual(record('scribe', 'withdraw', { verb: 'line', key: 4 }), [1, NOTHING_OPEN, 'rejected: nothing recorded for line 4 to withdraw\n']);
  assert.deepEqual(record('scribe', 'withdraw', { verb: 'line', key: 3 }), [0, 'withdrew line 3\nopen: no line yet\n', '']);
  assert.deepEqual(record('zed', 'line', { n: 1 }), [1, '', 'rejected: zed has no role in this run\n']);
  record('scribe', 'line', { n: 5 });
  assert.deepEqual(render('scribe'), [0, `${JSON.stringify({ agent: 'scribe', written: ['work/lines.txt'] })}\n`, '']);
  assert.equal(read('lines.txt'), '5\n');
});

// ── the recorder alone ─────────────────────────────────────────────────────

test('the recorder is seven files: installed with nothing else of this skill, they hold a run to the skill it names', async (t) => {
  const lean = installed('lean', RECORDER);
  assert.deepEqual(fs.readdirSync(path.join(lean, 'review'), { recursive: true }).filter((f) => f.endsWith('.mjs')).sort(), [...RECORDER].sort());
  const tickets = await lib(lean, 'scripts/tickets.mjs');
  const { nameContract: name } = await lib(lean, 'scripts/hand-in.mjs');

  const { run, record, status, render, ready, wait, put, read } = setup(t, null, lean);
  // No contract comes with the recorder: with no skill named, there is none to hold the run to.
  const none = status('planner');
  assert.deepEqual(none.slice(0, 2), [1, '']);
  assert.ok(none[2].startsWith(`record: the definition ${definitionOf('review', lean)} cannot be read: `), none[2]);

  name(run, 'crew');
  put('crew.json', { w1: [1] });
  const ticket = drive(run, tickets);
  const w1 = ticket('w1');
  assert.deepEqual(ready(w1), [1, 'open: step 1 still needs a report\n', '']);
  assert.deepEqual(record(`ticket:${w1}`, 'report', { step: 1, outcome: 'done' }), [0, `recorded report step 1\n${NOTHING_OPEN}`, '']);
  assert.deepEqual(record(`ticket:${w1}`, 'note', { id: 'n1', text: 'Checked twice' }), [0, `recorded note "n1"\n${NOTHING_OPEN}`, '']);
  assert.deepEqual(record(`ticket:${w1}`, 'withdraw', { verb: 'note', key: 'n1' }), [0, `withdrew note "n1"\n${NOTHING_OPEN}`, '']);
  assert.equal(wait('w1'), 3);
  assert.deepEqual(ready(w1), [0, 'complete\n', '']);
  assert.equal(wait('w1'), 0);
  assert.deepEqual(status('w1'), [0, 'complete\n', '']);
  assert.deepEqual(render('w1'), [0, `${JSON.stringify({ agent: 'w1', written: ['work/reports/w1.md'], removed: ['work/notes/w1.md'] })}\n`, '']);
  assert.equal(read('reports/w1.md'), '- step 1: done\n');
});

// ── naming a skill ─────────────────────────────────────────────────────────

test('a driver names a skill beside the recorder, by the name of its directory', (t) => {
  const { dir, run, status, read } = setup(t);
  const named = () => fs.existsSync(path.join(run, 'work/contract.json'));
  for (const bad of [undefined, null, 7, '', 'Crew', 'crew/', './crew', '../crew', 'crew/adapter/contract.mjs', path.join(root, 'crew'), path.join(root, 'crew/adapter/contract.mjs'), 'crew.mjs', 'crew bare']) {
    assert.throws(() => nameContract(run, bad), { message: `a run names a skill by the name of its directory, and ${JSON.stringify(bad)} is not one` });
  }
  // A skill that is not beside the recorder, wherever else it is.
  fs.cpSync(path.join(fixtureSkills, 'crew'), path.join(dir, 'elsewhere'), { recursive: true });
  for (const absent of ['elsewhere', 'nobody']) assert.throws(() => nameContract(run, absent), (e) => e.message.startsWith(`the definition ${definitionOf(absent)} cannot be read: `));
  // A skill that is there and names no contract.
  skillWith('no-contract', null, '{"version":1,"phases":[]}');
  assert.throws(() => nameContract(run, 'no-contract'), { message: `the definition ${definitionOf('no-contract')} names no contract` });
  assert.equal(named(), false, 'a refused name writes nothing');

  nameContract(run, 'crew');
  assert.equal(read('contract.json'), '{"version":1,"skill":"crew"}\n');
  nameContract(run, 'bare');   // naming again replaces it whole
  assert.equal(read('contract.json'), '{"version":1,"skill":"bare"}\n');
  assert.deepEqual(fs.readdirSync(path.join(run, 'work')), ['contract.json'], 'and leaves nothing else behind');
  // This skill named by name is this skill, as when none is named.
  nameContract(run, 'review');
  assert.deepEqual(status('planner'), [1, '', `rejected: planner has no role in this run (${own.ROLES})\n`]);
});

test('beside the recorder is beside its own files: linked into place, it looks where the link points and not where the link is', async (t) => {
  // How scripts/install.sh installs: each skill is a link of its own.
  const links = path.join(temp, 'links');
  fs.mkdirSync(links);
  fs.symlinkSync(path.join(root, 'review'), path.join(links, 'review'), 'dir');
  fs.cpSync(path.join(fixtureSkills, 'bare'), path.join(links, 'only-linked'), { recursive: true });
  assert.ok(fs.existsSync(definitionOf('only-linked', links)) && !fs.existsSync(definitionOf('only-linked')), 'a skill beside the link and not beside the files');
  assert.ok(fs.existsSync(definitionOf('bare')) && !fs.existsSync(definitionOf('bare', links)), 'a skill beside the files and not beside the link');

  const { run, record, status, render, put, has } = setup(t, null, links);
  const elsewhere = `the definition ${definitionOf('only-linked')} cannot be read: `;
  put('contract.json', '{"version":1,"skill":"only-linked"}');
  for (const [name, call] of [['record', record('scribe', 'line', { n: 1 })], ['record', status('scribe')], ['render-entries', render('scribe')]]) {
    assert.deepEqual(call.slice(0, 2), [1, '']);
    assert.ok(call[2].startsWith(`${name}: ${elsewhere}`), call[2]);
  }
  assert.equal(has('entries'), false);
  const viaLink = await lib(links, 'scripts/hand-in.mjs');
  assert.throws(() => viaLink.nameContract(run, 'only-linked'), (e) => e.message.startsWith(elsewhere));

  viaLink.nameContract(run, 'bare');
  assert.deepEqual(status('scribe'), [1, 'open: no line yet\n', '']);
  assert.deepEqual(record('scribe', 'line', { n: 2 }), [0, `recorded line 2\n${NOTHING_OPEN}`, '']);
});

// A contract with one part taken out or spoilt.
const PARTS = {
  VERBS: "export const VERBS = { scribe: ['line'] };",
  roleOf: "export const roleOf = () => 'scribe';",
  validate: 'export const validate = () => ({ key: 1 });',
  openWork: 'export const openWork = () => [];',
  render: 'export const render = () => [];',
};
const WHOLE = `${Object.values(PARTS).join('\n')}\n`;
const VERBS_SHAPE = 'VERBS as {role: [verb, ...]}, without withdraw or status';
const SPOILT = [
  ...Object.keys(PARTS).filter((name) => name !== 'VERBS').map((name) => [`no ${name}`, { [name]: '' }, `${name} as a function`]),
  ...Object.keys(PARTS).filter((name) => name !== 'VERBS').map((name) => [`${name} that is not a function`, { [name]: `export const ${name} = 'later';` }, `${name} as a function`]),
  ['no VERBS', { VERBS: '' }, VERBS_SHAPE],
  ['VERBS that is a list', { VERBS: "export const VERBS = ['line'];" }, VERBS_SHAPE],
  ['a role whose verbs are not a list', { VERBS: "export const VERBS = { scribe: 'line' };" }, VERBS_SHAPE],
  ['a verb that is not a name', { VERBS: "export const VERBS = { scribe: ['line', 7] };" }, VERBS_SHAPE],
  ['withdraw listed as its own verb', { VERBS: "export const VERBS = { scribe: ['line', 'withdraw'] };" }, VERBS_SHAPE],
  ['status listed as a verb', { VERBS: "export const VERBS = { scribe: ['line'], clerk: ['status'] };" }, VERBS_SHAPE],
];

test('a run whose contract cannot be loaded records nothing, renders nothing, and says why', (t) => {
  const { run, record, status, render, ready, wait, put, has, lines } = setup(t);
  const pointer = path.join(run, 'work/contract.json');
  /** Every command refuses for the one reason, given whole or as how it starts. */
  const refused = (why, label, whole = true) => {
    for (const [name, call] of [['record', record('scribe', 'line', { n: 1 })], ['record', status('scribe')], ['render-entries', render('scribe')]]) {
      assert.deepEqual(call.slice(0, 2), [1, ''], `${name}, ${label}`);
      if (whole) assert.equal(call[2], `${name}: ${why}\n`, `${name}, ${label}`);
      else assert.ok(call[2].startsWith(`${name}: ${why}`), `${name}, ${label}: ${call[2]}`);
    }
    assert.equal(has('entries'), false, `${label}: nothing was recorded`);
  };

  // The file that names the skill is not what a driver writes.
  for (const text of ['{"version":1,"ski', '', '[]', 'null', '"crew"', '{}', '{"version":1}', '{"skill":"crew"}', '{"version":2,"skill":"crew"}', '{"version":"1","skill":"crew"}',
    '{"version":1,"skill":7}', '{"version":1,"skill":""}', '{"version":1,"skill":["crew"]}', '{"version":1,"skill":"Crew"}', '{"version":1,"skill":"crew","more":true}']) {
    put('contract.json', text);
    refused(SHAPE, text);
  }

  // Something is there that cannot be read. That is not a run that names none.
  fs.rmSync(pointer);
  fs.mkdirSync(pointer);
  refused('work/contract.json cannot be read (EISDIR)', 'a directory where the file would be');
  assert.equal(namesContract(run), true);
  fs.rmdirSync(pointer);
  fs.symlinkSync('contract.json', pointer);
  refused('work/contract.json cannot be read (ELOOP)', 'a link to itself');
  assert.equal(namesContract(run), true);
  fs.rmSync(pointer);
  // A link to nothing is no file: the run names none, and is held to this skill's contract.
  fs.symlinkSync('nowhere.json', pointer);
  assert.equal(namesContract(run), false);
  assert.deepEqual(status('planner'), [1, '', `rejected: planner has no role in this run (${own.ROLES})\n`]);
  fs.rmSync(pointer);
  assert.equal(namesContract(run), false);
  for (const text of ['', '{}', '{"version":1,"skill":"crew"}', '{"version":1,"skill":"nobody"}']) { put('contract.json', text); assert.equal(namesContract(run), true, text); }

  // It names a skill that is not beside the recorder, or one whose definition names no contract.
  put('contract.json', '{"version":1,"skill":"nobody"}');
  refused(`the definition ${definitionOf('nobody')} cannot be read: `, 'a skill that is not there', false);
  skillWith('undeclared', WHOLE, '{"version":1,"phases":[]}');
  put('contract.json', '{"version":1,"skill":"undeclared"}');
  refused(`the definition ${definitionOf('undeclared')} names no contract`, 'a skill that names no contract');

  // Its definition names a file that is not its own: another skill's, by a path that leaves its directory.
  const reaches = '../../crew/adapter/contract.mjs';
  skillWith('reaches-out', null, JSON.stringify({ version: 1, contract: reaches }));
  assert.ok(fs.existsSync(path.resolve(path.dirname(definitionOf('reaches-out')), reaches)), 'the file it reaches for is a contract');
  const outside = `the definition ${definitionOf('reaches-out')} names a contract that is not a file in its own directory: ${reaches}`;
  assert.throws(() => nameContract(run, 'reaches-out'), { message: outside });
  put('contract.json', '{"version":1,"skill":"reaches-out"}');
  refused(outside, 'a definition that names another skill\'s file');

  // Its definition names a file that is not there, or is not a module.
  nameContract(run, 'crew');   // a pointer a driver wrote, and then the skill changes under it
  const gone = skillWith('gone', null);
  nameContract(run, 'gone');
  refused(`the contract ${gone} cannot be loaded: `, 'a contract that is not there', false);
  const broken = skillWith('broken', 'export const VERBS = {;\n');
  nameContract(run, 'broken');
  refused(`the contract ${broken} cannot be loaded: `, 'a contract that is not a module', false);

  // It names a module that is not a contract: each part the recorder calls, missing or spoilt.
  for (const [i, [label, change, needs]] of SPOILT.entries()) {
    const file = skillWith(`spoilt-${i}`, `${Object.values({ ...PARTS, ...change }).filter(Boolean).join('\n')}\n`);
    nameContract(run, `spoilt-${i}`);
    refused(`the contract ${file} does not export ${needs}`, label);
  }

  // Whole, the same module is a contract.
  skillWith('whole', WHOLE);
  nameContract(run, 'whole');
  assert.deepEqual(record('scribe', 'line', { n: 1 }), [0, `recorded line 1\n${NOTHING_OPEN}`, '']);

  // The done call asks the recorder, so it stops on the same reason and closes nothing.
  const ticket = drive(run)('scribe');
  const saidDone = () => lines('scribe').filter((line) => line.done).length;
  put('contract.json', '{}');
  assert.deepEqual(ready(ticket), [1, '', `record: ${SHAPE}\n`]);
  assert.equal(saidDone(), 0, 'nothing said done while the contract could not be read');
  assert.equal(wait('scribe'), 3);
  nameContract(run, 'whole');
  assert.equal(wait('scribe'), 3, 'and a contract that loads again does not make it said');
  assert.deepEqual(ready(ticket), [0, 'complete\n', '']);
  assert.equal(saidDone(), 1);
  assert.equal(wait('scribe'), 0);
});

test('a run names a skill and never a file: nothing in a run directory makes the recorder load a module by path', (t) => {
  const { dir, run, record, status, render, put, has } = setup(t);
  // A contract in every respect, which leaves a mark when it is loaded.
  const mark = path.join(dir, 'loaded');
  const planted = `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(mark)}, 'loaded');\n${WHOLE}`;
  const calls = () => [record('scribe', 'line', { n: 1 }), status('scribe'), render('scribe')];

  // In the run itself, as a file and as a whole skill, and named every way a path can be written.
  const at = path.join(run, 'work/planted/adapter');
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, 'definition.json'), '{"version":1,"contract":"contract.mjs"}');
  fs.writeFileSync(path.join(at, 'contract.mjs'), planted);
  const file = path.join(at, 'contract.mjs'), folder = path.join(run, 'work/planted');
  const paths = [file, folder, pathToFileURL(file).href, path.relative(root, folder), path.relative(root, file), path.relative(path.join(root, 'review'), folder), `crew/../${path.relative(root, folder)}`, 'planted', './planted', '../planted'];
  const pointers = [
    ...paths.map((p) => ({ version: 1, skill: p })),
    ...paths.map((p) => ({ version: 1, contract: p })),
    ...paths.map((p) => ({ version: 1, skill: 'crew', contract: p })),
    ...paths.map((p) => ({ version: 1, skill: 'crew', definition: p })),
    ...paths.map((p) => ({ version: 1, definition: p })),
  ];
  for (const pointer of pointers) {
    put('contract.json', JSON.stringify(pointer));
    const answers = calls();
    assert.equal(fs.existsSync(mark), false, `loaded by ${JSON.stringify(pointer)}`);
    // `planted` alone is a well-formed name, of a skill that is not beside the recorder.
    const why = pointer.skill === 'planted' && Object.keys(pointer).length === 2 ? `the definition ${definitionOf('planted')} cannot be read: ` : `${SHAPE}\n`;
    for (const [i, answer] of answers.entries()) {
      assert.deepEqual(answer.slice(0, 2), [1, ''], JSON.stringify(pointer));
      assert.ok(answer[2].startsWith(`${i < 2 ? 'record' : 'render-entries'}: ${why}`), `${JSON.stringify(pointer)}: ${answer[2]}`);
    }
  }
  assert.equal(has('entries'), false);

  // The mark is real: installed beside the recorder as a skill, the same module is loaded when its skill is named.
  skillWith('planted', planted);
  nameContract(run, 'planted');
  assert.deepEqual(record('scribe', 'line', { n: 1 }), [0, `recorded line 1\n${NOTHING_OPEN}`, '']);
  assert.equal(fs.readFileSync(mark, 'utf8'), 'loaded');
});

// ── the definition names the contract, and nothing else does ───────────────

test('a definition names its contract relative to itself, wherever it is', async (t) => {
  const { dir } = setup(t);
  const layer = path.join(dir, 'elsewhere');
  fs.mkdirSync(path.join(layer, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(layer, 'lib/own.mjs'), WHOLE);
  const file = path.join(layer, 'definition.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, contract: 'lib/own.mjs', phases: [] }));
  assert.equal(contractFile(file), path.join(layer, 'lib/own.mjs'));
  assert.deepEqual((await contractOf(file)).VERBS, { scribe: ['line'] });
  // This skill's own is found the same way, and so is a skill's beside it.
  assert.equal(contractFile(definitionFile), path.join(adapter, definition.contract));
  assert.equal(contractFile(definitionOf('crew')), path.join(root, 'crew/adapter/contract.mjs'));

  for (const text of ['{"version":1,"phases":[]}', '{"contract":""}', '{"contract":7}', '[]', 'null']) {
    fs.writeFileSync(file, text);
    await assert.rejects(contractOf(file), { message: `the definition ${file} names no contract` }, text);
  }

  // The file is the definition's own: in its directory or below it, by a path from it.
  fs.writeFileSync(path.join(dir, 'outside.mjs'), WHOLE);
  for (const out of ['../outside.mjs', 'lib/../../outside.mjs', path.join(dir, 'outside.mjs'), path.join(layer, 'lib/own.mjs'), '..', '.', './', 'lib/..']) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, contract: out }));
    const why = { message: `the definition ${file} names a contract that is not a file in its own directory: ${out}` };
    assert.throws(() => contractFile(file), why, out);
    await assert.rejects(contractOf(file), why, out);
  }
  // A path that only looks like one that leaves is a file's name.
  fs.writeFileSync(path.join(layer, '..own.mjs'), WHOLE);
  for (const within of ['..own.mjs', './lib/own.mjs', 'lib/../lib/own.mjs']) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, contract: within }));
    assert.equal(contractFile(file), path.join(layer, within), within);
    assert.deepEqual((await contractOf(file)).VERBS, { scribe: ['line'] }, within);
  }
  fs.writeFileSync(file, '{"contr');
  await assert.rejects(contractOf(file), (e) => e.message.startsWith(`the definition ${file} cannot be read: `));
  await assert.rejects(contractOf(path.join(layer, 'none.json')), (e) => e.message.startsWith(`the definition ${path.join(layer, 'none.json')} cannot be read: `));
});

const recordingPhases = definition.phases.filter((p) => p.records !== undefined);

test('the definition names the contract and says which phases record, each as a role the contract has', () => {
  assert.equal(typeof definition.contract, 'string');
  assert.ok(fs.existsSync(path.resolve(adapter, definition.contract)), 'the file it names is there');
  assert.ok(recordingPhases.length > 0);
  for (const p of recordingPhases) {
    assert.ok(Object.hasOwn(own.VERBS, p.records), `${p.name} records as ${p.records}, a role of the contract`);
    assert.ok(p.template, `${p.name} is a phase with agents`);
  }
  assert.deepEqual([...new Set(recordingPhases.map((p) => p.records))].sort(), Object.keys(own.VERBS).sort(), 'and every role of the contract has a phase');
  assert.equal(definition.phases.filter((p) => p.records !== undefined && (p.step || p.exec || p.join)).length, 0, 'a mechanical step records nothing');
});

test('the role a phase is marked with is the role the contract gives that phase\'s agents', (t) => {
  const { run, put } = setup(t);
  put('assignments.json', { version: 1, readers: { 'reader-git': [1] } });
  for (const p of recordingPhases) {
    // A phase's one agent is named for it; a fan-out's agents are the readers.
    const agent = p.fanout ? 'reader-git' : p.name;
    assert.equal(own.roleOf(run, agent), p.records, `${p.name}'s agent ${agent}`);
  }
});

// What each role's prompt says of its verbs and fields, with AGENT where the
// agent's id goes. This is live prompt text: a change to a line here is a
// change to what every agent recording as that role is told.
const PROMPT_LINES = {
  questions: 'ledger-row: row (key), question, sources (manifest source_id list), settled_by. Do not put source marks in question text.',
  reader: 'decide: row (key), decision, candidate (optional; omit for clean rows). claim: id (key; AGENT-<n>), class, kind (behavior|text|history), text, source, row, unobservable/unavailable (optional). Claims and decisions use only assigned rows.',
  refute: 'refute: finding (candidate number or title; key is candidate number), verdict, why. claim: id (key; refute-<n>), class, kind (behavior|text|history), text, source, row, unobservable/unavailable (optional).',
  triage: 'disposition: candidate (number/key), disposition, reason. finding: title (key), tag, file_line, blast, rows, claims, could_block (Questions only), dimension, audience (optional reviewer), raised_in, not_raised_in. dimension: dimension (key), result, evidence. shape: shape (key is shape).',
};

test('each recording role\'s prompt line names the verbs the role may record and the fields the check takes for each: all of them, and no other', () => {
  assert.deepEqual(Object.keys(PROMPT_LINES).sort(), Object.keys(own.VERBS).sort());
  for (const role of Object.keys(own.VERBS)) {
    const text = own.schema(role, 'agent-id');
    assert.equal(text, PROMPT_LINES[role].replace('AGENT', 'agent-id'), `${role}'s line, word for word`);
    // Read as it is written: "verb: field (a note), field/field. verb: field. A closing sentence."
    const parts = text.replace(/ \([^)]*\)/g, '').replace(/\.$/, '').split('. ').map((sentence) => /^([a-z-]+): (.+)$/.exec(sentence)).filter(Boolean);
    assert.deepEqual(parts.map(([, verb]) => verb), own.VERBS[role], `${role}'s line has a part for each of its verbs and for no other`);
    for (const [, verb, fields] of parts) assert.deepEqual(fields.split(/, |\//).sort(), [...own.FIELDS[verb]].sort(), `${role}'s line names ${verb}'s fields and no other`);
  }
  assert.equal(own.schema('nobody', 'agent-id'), undefined);
  // An agent's claims are numbered under its own id, so the line is written for the agent.
  assert.match(own.schema('reader', 'reader-pr'), /claim: id \(key; reader-pr-<n>\)/);
});

// A review driven as far as a test needs: `call` runs one command of the skill's and returns what it printed.
function driven(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['home', 'hud', 'bin', 'clone']) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(path.join(dir, 'bin/gh'), '#!/bin/sh\ncase "$*" in\n*headRefOid*) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;;\n"api user --jq .login") echo reviewer;;\n*"--json files"*) echo "[]";;\n*) exit 99;;\nesac\n', { mode: 0o755 });
  const env = { HOME: path.join(dir, 'home'), HUD_ROOT: path.join(dir, 'hud'), PATH: path.join(dir, 'bin'), REVIEW_NOW: '2026-01-01T00:00:00.000Z' };
  const call = (file, args) => {
    const r = spawnSync(process.execPath, [file, ...args], { cwd: path.join(dir, 'clone'), env, encoding: 'utf8' });
    assert.equal(r.status, 0, `${path.basename(file)} ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
    return r.stdout;
  };
  const cli = path.join(scripts, 'review.mjs');
  const { run } = JSON.parse(call(cli, ['start', 'example/replay#1', 'full']));
  const pointer = path.join(run, 'work/contract.json');
  /** One `next`, as it answers. A review names no skill, so the driver never leaves the file that would. */
  const step = () => JSON.parse(call(cli, ['next', run]));
  const next = () => { const action = step(); assert.equal(fs.existsSync(pointer), false, 'a review names no skill, at any step'); return action; };
  return { run, call, next, step, pointer };
}

test('the adapter gives a hand-in log to exactly the phases the definition marks as recording', (t) => {
  const { run } = driven(t);
  const compiled = JSON.parse(fs.readFileSync(path.join(run, 'work/engine-definition.json'), 'utf8'));
  const tasks = compiled.phases.filter((p) => p.kind === 'task');
  const marked = new Set(recordingPhases.map((p) => p.name));
  assert.ok(tasks.some((p) => marked.has(p.name)) && tasks.some((p) => !marked.has(p.name)), 'both kinds of phase are in the run');
  for (const p of tasks) for (const agent of p.agents) {
    const log = `work/entries/${agent.id}.jsonl`;
    if (marked.has(p.name)) {
      assert.deepEqual(agent.files, [log], `${p.name} completes on ${agent.id}'s log`);
      assert.ok(agent.owned.includes(log));
    } else assert.ok(![...agent.files, ...agent.owned].some((f) => f.startsWith('work/entries/')), `${p.name} writes files directly and has no log`);
  }
  // The planner's definition carries no contract: that is the adapter's to know.
  assert.deepEqual(Object.keys(compiled).sort(), ['phases', 'version']);
  assert.ok(compiled.phases.every((p) => p.records === undefined));
  assert.equal(fs.existsSync(path.join(run, 'work/contract.json')), false, 'a review names no skill: it is held to its own skill\'s contract');
});

test('a recording agent\'s prompt carries its role\'s line from the contract, written for that agent; no other prompt has a record command', (t) => {
  const { run, call, next } = driven(t);
  const prompt = (agent) => fs.readFileSync(path.join(run, agent.prompt_file), 'utf8');
  const line = (role, id) => `Allowed verbs and fields:\n${own.schema(role, id)}\n`;
  call(path.join(here, 'harness/fake-evidence.mjs'), [path.join(here, 'fixtures/cassettes/default'), run]);

  const explain = next();
  assert.deepEqual([explain.action, explain.phase], ['dispatch', 'explain']);
  for (const agent of explain.agents) assert.doesNotMatch(prompt(agent), /record\.mjs|ready\.mjs|Allowed verbs and fields/, 'an agent that writes files is handed no record command');

  const questions = next();
  assert.deepEqual([questions.action, questions.phase], ['dispatch', 'questions']);
  assert.ok(prompt(questions.agents[0]).includes(line('questions', 'questions')), 'the questions prompt carries the contract\'s line for its role');

  // Its entries in and its done call made, the way an agent does both: by the commands in its prompt.
  call(path.join(here, 'harness/fake-entries.mjs'), ['questions', path.join(here, 'fixtures/entries/default.json'), run]);
  const settle = next();
  assert.deepEqual([settle.action, settle.phase], ['dispatch', 'settle']);
  assert.ok(settle.agents.length > 1, 'more than one reader');
  for (const agent of settle.agents) {
    assert.ok(prompt(agent).includes(line('reader', agent.id)), `${agent.id}'s prompt carries the readers' line, with its own id in it`);
    assert.ok(own.schema('reader', agent.id).includes(`${agent.id}-<n>`));
  }
});

test('review\'s driver dispatches nothing in a run that names a contract: it stops, says why, and leaves the run as it was', (t) => {
  const { run, call, next, step, pointer } = driven(t);
  call(path.join(here, 'harness/fake-evidence.mjs'), [path.join(here, 'fixtures/cassettes/default'), run]);
  const tree = () => Object.fromEntries(fs.readdirSync(run, { recursive: true }).sort().map((rel) => {
    const stat = fs.lstatSync(path.join(run, rel));
    return [rel, stat.isFile() ? fs.readFileSync(path.join(run, rel), 'utf8') : stat.isDirectory() ? 'a directory' : 'something else'];
  }));
  const stopped = { action: 'stop', reason: 'work/contract.json names a contract for this run, and a review names none; remove that file, then run next again' };
  // Named well, as this very skill or as another, named badly, or not a file: the recorder would obey it or refuse every call.
  const plants = [
    () => fs.writeFileSync(pointer, '{"version":1,"skill":"review"}\n'),
    () => fs.writeFileSync(pointer, '{"version":1,"skill":"crew"}\n'),
    () => fs.writeFileSync(pointer, ''),
    () => fs.mkdirSync(pointer),
  ];
  for (const plant of plants) {
    plant();
    const before = tree();
    assert.deepEqual(step(), stopped);
    assert.deepEqual(tree(), before, 'nothing in the run changed');
    fs.rmSync(pointer, { recursive: true });
  }
  // With the file gone the run goes on from where it was.
  const explain = next();
  assert.deepEqual([explain.action, explain.phase], ['dispatch', 'explain']);
  // And at a later step it stops the same way: nothing is dispatched under a contract the run names.
  plants[0]();
  assert.deepEqual(step(), stopped);
});

// ── the recorder knows no review ───────────────────────────────────────────

const source = (rel) => fs.readFileSync(path.join(skill, rel), 'utf8');
/** The code without its comments: a comment may say what a review does with this. */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((line) => line.replace(/(^|\s)\/\/.*$/, '')).join('\n');

test('the recorder\'s code names no role, verb, phase or file of review\'s', () => {
  const words = [...new Set([...Object.keys(own.VERBS), ...Object.values(own.VERBS).flat(), ...definition.phases.filter((p) => p.template).map((p) => p.name)])];
  assert.ok(words.includes('reader') && words.includes('ledger-row') && words.includes('settle') && words.includes('teach'), words.join(', '));
  const named = new RegExp(`(?<![A-Za-z0-9_-])(${words.join('|')})(?![A-Za-z0-9_-])|postable|ledger\\.md|findings\\.json|review\\.md|assignments\\.json`);
  for (const rel of RECORDER) {
    const hit = code(source(rel)).split('\n').find((line) => named.test(line));
    assert.equal(hit, undefined, `${rel} names something of review's: ${hit}`);
  }
  // The check can fail: review's own contract is full of what it looks for.
  assert.match(code(source(path.join('adapter', definition.contract))), named);
});

test('the recorder imports only itself and node, and nothing but the definition names the contract', () => {
  const inSet = new Set(RECORDER.map((rel) => path.join(skill, rel)));
  for (const rel of RECORDER) {
    const text = source(rel);
    for (const m of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      if (m[1].startsWith('node:')) continue;
      assert.ok(inSet.has(path.resolve(path.dirname(path.join(skill, rel)), m[1])), `${rel} imports ${m[1]}`);
    }
    // A contract is loaded by the path a skill's definition gives, in one place.
    assert.equal((code(text).match(/\bimport\(/g) ?? []).length, rel === 'scripts/hand-in.mjs' ? 1 : 0, `${rel}: modules loaded by path`);
  }
  const name = path.basename(definition.contract);
  for (const folder of ['scripts', 'adapter', 'engine']) {
    for (const file of fs.readdirSync(path.join(skill, folder)).filter((f) => f.endsWith('.mjs'))) {
      assert.ok(!source(path.join(folder, file)).includes(name), `${folder}/${file} names ${name}; adapter/definition.json is what names the contract`);
    }
  }
});
