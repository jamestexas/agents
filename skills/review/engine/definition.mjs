import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value !== null && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
export const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const equal = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const own = (value, key) => Object.hasOwn(value, key);
const fail = message => { throw new Error(`definition: ${message}`); };
const keys = (value, allowed, label) => {
  if (!object(value)) fail(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${label}: unknown key ${key}`);
};
const name = value => typeof value === 'string' && /^[a-z][a-z0-9-]*$/.test(value);
export function relativeFile(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\\') && !value.includes('\0')
    && !path.posix.isAbsolute(value) && value.split('/').every(p => p && p !== '.' && p !== '..')
    && !/^[A-Za-z]:/.test(value);
}
const paths = (list, label) => {
  if (!Array.isArray(list) || !list.length || !list.every(relativeFile) || new Set(list).size !== list.length) fail(`${label}: expected unique relative file paths`);
};
const argv = a => {
  if (!Array.isArray(a) || !a.length || !a.every(v => typeof v === 'string' && !v.includes('\0')) || !a[0]) fail('argv must be a nonempty string array');
};
const overlap = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

export function jobs(phase) {
  return phase.kind === 'task' ? phase.agents
    : [{ id: 'process', files: phase.files, owned: phase.owned }];
}

export function loadDefinition(files) {
  const units = { phases: new Map(), templates: new Map() };
  for (const file of files) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    keys(doc, ['version', 'phases', 'templates'], file);
    if (doc.version !== 1) fail('unsupported version');
    for (const kind of ['phases', 'templates']) {
      if (!Array.isArray(doc[kind] ?? [])) fail(`${kind} must be an array`);
      const seen = new Set();
      for (const unit of doc[kind] ?? []) {
        if (!object(unit) || !name(unit.name)) fail(`invalid ${kind} name`);
        if (seen.has(unit.name)) fail(`duplicate ${kind} name ${unit.name}`);
        seen.add(unit.name); units[kind].set(unit.name, unit);
      }
    }
  }
  const phases = [...units.phases.values()];
  if (!phases.length) fail('at least one phase is required');
  const templates = [...units.templates.values()];
  for (const t of templates) {
    keys(t, ['name', 'path'], 'template');
    if (!relativeFile(t.path)) fail('template path must be relative');
  }
  const allOwned = [];
  const prompts = [];
  const joined = new Set();
  for (const [index, p] of phases.entries()) {
    if (p.kind === 'join') {
      keys(p, ['name', 'kind', 'task'], p.name);
      const target = phases.slice(0, index).find(t => t.name === p.task);
      if (!target?.sidecar || joined.has(p.task)) fail(`${p.name}: join must name a preceding, unjoined sidecar`);
      joined.add(p.task); continue;
    }
    if (p.kind === 'command') {
      keys(p, ['name', 'kind', 'argv', 'replay', 'accept_exit'], p.name);
      argv(p.argv);
      if (!['safe', 'never'].includes(p.replay)) fail(`${p.name}: explicit replay contract required`);
      if (p.accept_exit !== undefined && (!Array.isArray(p.accept_exit) || !p.accept_exit.length || !p.accept_exit.every(c => Number.isInteger(c) && c >= 0 && c <= 255))) fail('invalid accept_exit');
      continue;
    }
    if (!['task', 'exec'].includes(p.kind)) fail(`unknown kind ${p.kind}`);
    keys(p, ['name', 'kind', 'agents', 'argv', 'files', 'owned', 'budget_s', 'clock', 'retries', 'timeout', 'sidecar'], p.name);
    if (!(p.budget_s === null || (Number.isFinite(p.budget_s) && p.budget_s > 0))) fail(`${p.name}: budget_s must be positive or null`);
    if (![0, 1].includes(p.retries)) fail(`${p.name}: retries must be 0 or 1`);
    if (!['stop', 'continue'].includes(p.timeout)) fail(`${p.name}: timeout must be stop or continue`);
    if (p.sidecar !== undefined && typeof p.sidecar !== 'boolean') fail('sidecar must be boolean');
    if (p.clock !== undefined && !['dispatch', 'join'].includes(p.clock)) fail('invalid clock');
    if (p.clock === 'join' && !p.sidecar) fail('join clock requires a sidecar');
    if (p.kind === 'exec') {
      if (p.agents !== undefined) fail('exec cannot have agents');
      argv(p.argv);
    } else {
      if (p.argv !== undefined || p.files !== undefined || p.owned !== undefined) fail('task paths belong to agents');
      if (!Array.isArray(p.agents) || !p.agents.length) fail('task requires agents');
    }
    const ids = new Set();
    for (const j of jobs(p)) {
      if (p.kind === 'task') {
        keys(j, ['id', 'prompt_file', 'model', 'effort', 'files', 'owned'], 'agent');
        if (!relativeFile(j.prompt_file)) fail('prompt_file must be relative');
        if (!own(j, 'model') || !own(j, 'effort') || ![j.model, j.effort].every(v => v === null || (typeof v === 'string' && v.length > 0))) fail('model/effort must be null or nonempty strings');
        prompts.push(j.prompt_file);
      }
      if (!name(j.id) || ids.has(j.id)) fail('agent IDs must be unique names');
      ids.add(j.id); paths(j.files, 'files'); paths(j.owned, 'owned');
      if (!j.files.every(f => j.owned.includes(f))) fail('completion files must be owned');
      for (const f of j.owned) {
        if (allOwned.some(o => overlap(o, f))) fail(`overlapping output ownership: ${f}`);
        allOwned.push(f);
      }
    }
  }
  for (const p of phases) if (p.sidecar && !joined.has(p.name)) fail(`orphan sidecar ${p.name}`);
  if (prompts.some(p => allOwned.some(o => overlap(p, o)))) fail('owned output overlaps a prompt');
  return { version: 1, phases, templates };
}
