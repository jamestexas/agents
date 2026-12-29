// A skill that is not review, for test/contract.test.mjs: a planner lists
// steps, and each worker reports on the steps it was given. Its definition,
// beside this file, names this module as its contract, and the tests install
// it beside a copy of the review skill, which is where the import below
// points. It shows what the recorder asks of a contract; no pipeline uses it.
//
//   role     verbs         renders
//   planner  plan          work/plan.md
//   worker   report, note  work/reports/<id>.md, and work/notes/<id>.md while it has notes
//
// A worker is any id work/crew.json gives steps to: {"<id>": [step, ...]}.
// Nothing here handles `withdraw`: that verb is the recorder's.
import fs from 'node:fs';
import path from 'node:path';
import { live, load } from '../../review/scripts/hand-in.mjs';

export const VERBS = { planner: ['plan'], worker: ['report', 'note'] };
export const ROLES = 'planner, or a worker in work/crew.json';

const FIELDS = { plan: ['step', 'text'], report: ['step', 'outcome'], note: ['id', 'text'] };
const OUTCOMES = ['done', 'blocked'];
const crew = (run) => { try { return JSON.parse(fs.readFileSync(path.join(run, 'work', 'crew.json'), 'utf8')); } catch { return {}; } };
const byKey = (a, b) => a.key - b.key;

export function roleOf(run, agent) {
  if (agent === 'planner') return 'planner';
  return Object.hasOwn(crew(run), agent) ? 'worker' : null;
}

export const describeKey = (verb, key) => (verb === 'note' ? `"${key}"` : `step ${key}`);

export function validate(run, agent, role, verb, entry) {
  const errors = Object.keys(entry).filter((k) => !FIELDS[verb].includes(k)).map((k) => `unknown field "${k}"; ${verb} takes ${FIELDS[verb].join(', ')}`);
  const text = (name) => { if (typeof entry[name] !== 'string' || !entry[name].trim()) errors.push(`${name} must be a non-empty string`); };
  if (verb === 'note') {
    text('id'); text('text');
    return errors.length ? { errors } : { key: entry.id };
  }
  if (!Number.isInteger(entry.step) || entry.step < 1) errors.push('step must be a whole number from 1');
  if (verb === 'plan') text('text');
  else {
    if (!OUTCOMES.includes(entry.outcome)) errors.push(`outcome must be one of ${OUTCOMES.join(', ')}`);
    if (!crew(run)[agent].includes(entry.step)) errors.push(`step ${entry.step} was not given to ${agent}`);
  }
  return errors.length ? { errors } : { key: entry.step };
}

export function openWork(run, agent, role) {
  const state = load(run, agent);
  if (role === 'planner') return live(state, 'plan').length ? [] : ['no step planned yet'];
  const reported = new Set(live(state, 'report').map((x) => x.key));
  return crew(run)[agent].filter((n) => !reported.has(n)).map((n) => `step ${n} still needs a report`);
}

export function render(run, agent, role) {
  const state = load(run, agent);
  if (role === 'planner') return [['work/plan.md', live(state, 'plan').sort(byKey).map(({ entry: e }) => `${e.step}. ${e.text}\n`).join('')]];
  const notes = live(state, 'note');
  return [
    [`work/reports/${agent}.md`, live(state, 'report').sort(byKey).map(({ entry: e }) => `- step ${e.step}: ${e.outcome}\n`).join('')],
    [`work/notes/${agent}.md`, notes.length ? notes.map(({ entry: e }) => `${e.id}: ${e.text}\n`).join('') : null],
  ];
}
