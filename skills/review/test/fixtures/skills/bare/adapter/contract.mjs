// The least a contract can be, for test/contract.test.mjs: one role, one verb,
// and neither optional part (no describeKey, no ROLES). Installed by the tests
// beside a copy of the review skill, like the crew skill next to it.
import { live, load } from '../../review/scripts/hand-in.mjs';

export const VERBS = { scribe: ['line'] };
export const roleOf = (run, agent) => (agent === 'scribe' ? 'scribe' : null);
export const validate = (run, agent, role, verb, entry) => (Number.isInteger(entry.n) ? { key: entry.n } : { errors: ['n must be a whole number'] });
export const openWork = (run, agent) => (live(load(run, agent), 'line').length ? [] : ['no line yet']);
export const render = (run, agent) => [['work/lines.txt', live(load(run, agent), 'line').map((x) => `${x.entry.n}\n`).join('')]];
