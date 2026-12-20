#!/usr/bin/env node
// Phase-boundary planning. Emission records a launch; a repeated call waits.
// Eligibility for takeover belongs to the existing owner of the run.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadDefinition, equal, object, own, jobs, relativeFile } from './definition.mjs';

const fail = message => { throw new Error(message); };
const timestamp = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
export function plan(definition, input) {
  if (!object(input) || input.version !== 1 || typeof input.run_id !== 'string' || !input.run_id || !timestamp(input.now)
    || !Array.isArray(input.events) || !Array.isArray(input.files) || !input.files.every(relativeFile)) fail('invalid snapshot');
  if (Object.keys(input).some(k => !['version', 'run_id', 'now', 'events', 'files', 'result', 'resume_id'].includes(k))) fail('unknown snapshot field');
  if (input.resume_id !== undefined && (typeof input.resume_id !== 'string' || !input.resume_id)) fail('invalid resume_id');
  const records = input.events.filter(e => e.op === 'engine');
  const last = records.at(-1);
  if (last && last.data?.recovery !== 'phase-boundaries') fail('legacy run: continue under the old procedure');
  if (last && last.data.run_id !== input.run_id) fail('run identity changed');
  const state = last ? JSON.parse(JSON.stringify(last.data)) : {
    version: 1, recovery: 'phase-boundaries', run_id: input.run_id,
    cursor: 0, tasks: {}, commands: {}, resume_id: null, terminal: null,
  };
  const files = new Set(input.files);
  const prepare = [];
  const finish = (action, reason) => {
    state.terminal = { action, run_id: input.run_id, ...(reason ? { reason } : {}) };
    return state.terminal;
  };
  const base = (p, attempt, action) => ({ action, id: `${input.run_id}/${p.name}/${attempt}`, phase: p.name, attempt });
  const missing = p => jobs(p).filter(j => j.files.some(f => !files.has(f)));
  const dispatch = (p, selected, reset = false) => {
    const t = own(state.tasks, p.name) ? state.tasks[p.name] : (state.tasks[p.name] = { attempt: 0, retries_used: 0 });
    t.attempt++; t.status = 'running'; t.started = input.now; t.wait_started = null; t.resuming = false;
    if (reset) {
      prepare.push({ remove: selected.flatMap(j => j.owned) });
    }
    if (p.sidecar && definition.phases[state.cursor]?.name === p.name) state.cursor++;
    const a = { ...base(p, t.attempt, p.kind === 'exec' ? 'exec' : 'dispatch'), background: true };
    if (p.kind === 'exec') a.argv = p.argv;
    else a.agents = selected.map(({ id, prompt_file, model, effort }) => ({ id, prompt_file, model, effort }));
    return a;
  };

  // Internal command outcomes are supplied by the adapter, not by a model.
  if (input.result !== undefined) {
    const r = input.result;
    if (!object(r) || Object.keys(r).some(k => !['phase', 'exit_code'].includes(k)) || typeof r.phase !== 'string'
      || !Number.isInteger(r.exit_code) || r.exit_code < 0 || r.exit_code > 255) fail('invalid command result');
    if (own(state.commands, r.phase)) {
      if (state.commands[r.phase] !== r.exit_code) fail('conflicting command result');
    } else {
      const p = definition.phases[state.cursor];
      if (p?.kind !== 'command' || p.name !== r.phase) fail('result does not name the current command');
      state.commands[r.phase] = r.exit_code;
      if ((p.accept_exit ?? [0]).includes(r.exit_code)) state.cursor++;
      else finish('stop', `${p.name}: exit ${r.exit_code}`);
    }
  }
  // The adapter supplies the existing stale-takeover event's stable identity.
  // It is not a launch acknowledgement, and the planner never decides staleness.
  if (input.resume_id && input.resume_id !== state.resume_id && !state.terminal) {
    state.resume_id = input.resume_id;
    for (const t of Object.values(state.tasks)) if (t.status === 'running') {
      t.resuming = true; t.retries_used = 0;
    }
  }

  function waitFor(p) {
    if (!own(state.tasks, p.name)) return dispatch(p, jobs(p));
    const t = state.tasks[p.name];
    if (['done', 'skipped'].includes(t.status)) return null;
    const leftJobs = missing(p);
    if (!leftJobs.length) { t.status = 'done'; t.resuming = false; return null; }
    let began = t.started;
    if (p.clock === 'join') { t.wait_started ??= input.now; began = t.wait_started; }
    const left = p.budget_s === null ? null : p.budget_s - (Date.parse(input.now) - Date.parse(began)) / 1000;
    if (left !== null && left <= 0) {
      if (t.retries_used < p.retries) { t.retries_used++; return dispatch(p, leftJobs, true); }
      if (p.timeout === 'continue') { t.status = 'skipped'; return null; }
      return finish('stop', `${p.name}: no-output after retry budget`);
    }
    return { ...base(p, t.attempt, 'wait'), files: jobs(p).flatMap(j => j.files), max_s: left === null ? 540 : Math.min(540, left) };
  }
  function advance() {
    if (state.terminal) return state.terminal;
    // Recreate a missing sidecar first, then the open foreground task.
    for (const p of definition.phases) {
      const t = own(state.tasks, p.name) ? state.tasks[p.name] : null;
      if (!t?.resuming) continue;
      const left = missing(p);
      if (left.length) return dispatch(p, left, true);
      t.status = 'done'; t.resuming = false;
    }
    while (state.cursor < definition.phases.length) {
      const p = definition.phases[state.cursor];
      if (p.kind === 'command') return { ...base(p, 1, 'command'), argv: p.argv };
      const target = p.kind === 'join' ? definition.phases.find(t => t.name === p.task) : p;
      const action = waitFor(target);
      if (action) return action;
      state.cursor++;
    }
    return finish('done');
  }
  const action = advance();
  const append = !last || !equal(last.data, state)
    ? [{ id: `${input.run_id}/engine/${records.length + 1}`, op: 'engine', at: input.now, data: state }] : [];
  return { version: 1, append, prepare, action };
}

function main(argv) {
  const marker = argv.indexOf('--snapshot');
  if (marker < 1 || marker !== argv.length - 2) { console.error('usage: plan.mjs <definition.json> [layer.json ...] --snapshot <snapshot.json>'); return 2; }
  try {
    const definition = loadDefinition(argv.slice(0, marker));
    const input = JSON.parse(fs.readFileSync(argv[marker + 1], 'utf8'));
    console.log(JSON.stringify(plan(definition, input))); return 0;
  } catch (error) { console.error(`plan: ${error.message}`); return 1; }
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
