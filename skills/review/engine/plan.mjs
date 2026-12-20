#!/usr/bin/env node
// A deterministic planner. The host commits append before performing action.
// No journal writes, subprocess execution, clock reads, or artifact mutations.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadDefinition, digest, equal, object, own, jobs, relativeFile } from './definition.mjs';

const fail = message => { throw new Error(message); };
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const eventDigest = event => digest({ op: event.op, prev: event.prev, at: event.at, data: event.data });
const clone = value => JSON.parse(JSON.stringify(value));

export function plan(definition, input) {
  if (!object(input) || input.version !== 1 || typeof input.run_id !== 'string' || !input.run_id || !timestamp(input.now)
    || !Array.isArray(input.events) || !Array.isArray(input.files) || !input.files.every(relativeFile)) fail('invalid snapshot');
  const now = input.now;
  const nowMs = Date.parse(now);
  const hash = digest(definition);
  let last = null;
  for (const e of input.events) {
    if (!object(e) || typeof e.op !== 'string') fail('invalid journal event');
    if (e.op !== 'engine') continue;
    if (e.id !== eventDigest(e) || e.prev !== (last?.id ?? null)) fail('event digest or chain mismatch');
    if (!timestamp(e.at) || (last && e.at < last.at) || e.at > now) fail('event time is not monotonic');
    last = e;
  }
  if (last && last.data.run_id !== input.run_id) fail('run identity changed');
  if (last && last.data.definition !== hash) fail('definition changed; saved plan cannot be rebound');
  const state = last ? clone(last.data) : {
    version: 1, run_id: input.run_id, definition: hash, cursor: 0,
    tasks: {}, receipts: {}, pending: null, terminal: null,
  };
  const files = new Set(input.files);
  const id = (phase, attempt, kind) => digest([input.run_id, hash, phase, attempt, kind]);
  const phaseByName = name => definition.phases.find(p => p.name === name);
  const finish = (action, reason) => {
    state.pending = null;
    state.terminal = { action, run_id: input.run_id, ...(reason ? { reason } : {}) };
    if (action === 'stop') {
      state.terminal.active = Object.entries(state.tasks).filter(([, t]) => ['running', 'cancelling'].includes(t.status))
        .map(([phase, t]) => ({ phase, handles: t.handles }));
    }
    return state.terminal;
  };
  const offer = action => {
    state.pending = action;
    return action;
  };
  const selectedJobs = (phase, ids) => jobs(phase).filter(j => ids.includes(j.id));
  const owned = (phase, ids) => selectedJobs(phase, ids).flatMap(j => j.owned);
  const base = (p, attempt, kind) => ({ action: kind, id: id(p.name, attempt, kind), phase: p.name, attempt });

  if (input.receipt !== undefined) {
    const r = input.receipt;
    if (!object(r) || typeof r.id !== 'string' || typeof r.status !== 'string') fail('invalid receipt');
    if (Object.keys(r).some(k => !['id', 'status', 'handles', 'exit_code', 'at'].includes(k))) fail('unknown receipt field');
    const previous = state.receipts[r.id];
    if (previous) {
      if (!equal(previous, r)) fail('contradictory receipt');
    } else {
      const a = state.pending;
      if (!a || a.id !== r.id) fail('receipt does not match the pending action');
      if (r.at !== undefined && (!timestamp(r.at) || r.at > now || (last && r.at < last.at))) fail('receipt time is outside the offered/current interval');
      const p = phaseByName(a.phase);
      const task = state.tasks[a.phase];
      const allowed = r.status === 'uncertain' ? ['id', 'status', 'at']
        : ['dispatch', 'exec'].includes(a.action) ? ['id', 'status', 'at', 'handles']
          : a.action === 'command' ? ['id', 'status', 'at', 'exit_code'] : ['id', 'status', 'at'];
      if (Object.keys(r).some(k => !allowed.includes(k))) fail('receipt field does not belong to this action');
      if (r.status === 'uncertain' && ['dispatch', 'exec', 'command'].includes(a.action)) {
        finish('stop', `${a.phase}: uncertain-launch; reconcile the stable action ID before continuing`);
      } else if (['dispatch', 'exec'].includes(a.action)) {
        if (r.status !== 'started') fail('launch receipt must be started');
        const ids = a.agents?.map(j => j.id) ?? ['process'];
        if (!object(r.handles) || !equal(Object.keys(r.handles).sort(), [...ids].sort()) || !Object.values(r.handles).every(v => typeof v === 'string' && v.length > 0)
          || new Set(Object.values(r.handles)).size !== ids.length) fail('receipt handles must identify every launched job exactly once');
        task.status = 'running'; task.started = r.at ?? now; task.handles = r.handles;
        if (p.sidecar && definition.phases[state.cursor]?.name === p.name) state.cursor++;
        state.pending = null;
      } else if (a.action === 'command') {
        if (r.status !== 'completed' || !Number.isInteger(r.exit_code) || r.exit_code < 0 || r.exit_code > 255) fail('command receipt needs a completed exit_code');
        state.pending = null;
        if ((p.accept_exit ?? [0]).includes(r.exit_code)) state.cursor++;
        else finish('stop', `${p.name}: exit ${r.exit_code}`);
      } else if (a.action === 'cancel') {
        if (r.status === 'unavailable') finish('stop', `${p.name}: cancellation-unavailable`);
        else {
          if (r.status !== 'cancelled') fail('cancel receipt must confirm cancelled');
          task.status = 'cleanup';
          offer({ ...base(p, task.attempt, 'cleanup'), files: owned(p, task.missing) });
        }
      } else if (a.action === 'cleanup') {
        if (r.status !== 'completed') fail('cleanup receipt must be completed');
        if (a.files.some(f => files.has(f) || input.files.some(x => x.startsWith(`${f}/`)))) fail('cleanup output files still exist');
        state.pending = null;
        if (task.attempt <= p.retries) {
          task.status = 'new'; task.active = task.missing; task.wait_started = null;
        } else if (p.timeout === 'continue') task.status = 'skipped';
        else finish('stop', `${p.name}: no-output after ${task.attempt} attempt(s)`);
      } else fail('action cannot receive a receipt');
      state.receipts[r.id] = clone(r);
    }
  }

  function taskAction(p, atJoin = false) {
    let t = own(state.tasks, p.name) ? state.tasks[p.name] : null;
    if (!t) {
      const ids = jobs(p).map(j => j.id);
      if (owned(p, ids).some(f => input.files.some(x => x === f || x.startsWith(`${f}/`)))) return finish('stop', `${p.name}: existing-output; a new task must start with clean owned paths`);
      t = { attempt: 0, status: 'new', active: ids, handles: {}, started: null, wait_started: null };
      state.tasks[p.name] = t;
    }
    if (t.status === 'new') {
      t.attempt++;
      t.status = 'offered';
      const a = base(p, t.attempt, p.kind === 'exec' ? 'exec' : 'dispatch');
      a.background = true;
      if (p.kind === 'exec') a.argv = p.argv;
      else a.agents = selectedJobs(p, t.active).map(({ id, prompt_file, model, effort }) => ({ id, prompt_file, model, effort }));
      return offer(a);
    }
    if (['done', 'skipped'].includes(t.status)) return null;
    if (t.status !== 'running') fail(`invalid task state ${t.status}`);
    if (p.sidecar && !atJoin) return null;
    const retained = jobs(p).filter(j => !t.active.includes(j.id));
    if (retained.some(j => j.files.some(f => !files.has(f)))) return finish('stop', `${p.name}: completed-output-missing during retry`);
    const missing = selectedJobs(p, t.active).filter(j => j.files.some(f => !files.has(f)));
    if (!missing.length) { t.status = 'done'; return null; }
    let began = t.started;
    if (p.clock === 'join') {
      t.wait_started ??= now;
      began = t.wait_started;
    }
    const left = p.budget_s === null ? null : p.budget_s - (nowMs - Date.parse(began)) / 1000;
    if (left !== null && left <= 0) {
      t.status = 'cancelling'; t.missing = missing.map(j => j.id);
      return offer({ ...base(p, t.attempt, 'cancel'), handles: Object.fromEntries(t.missing.map(k => [k, t.handles[k]])) });
    }
    return {
      ...base(p, t.attempt, 'wait'), files: missing.flatMap(j => j.files),
      max_s: left === null ? 540 : Math.min(540, left),
    };
  }

  function advance() {
    if (state.terminal) return state.terminal;
    if (state.pending) return state.pending;
    while (state.cursor < definition.phases.length) {
      const p = definition.phases[state.cursor];
      if (p.kind === 'command') return offer({ ...base(p, 1, 'command'), argv: p.argv, replay: p.replay });
      const target = p.kind === 'join' ? phaseByName(p.task) : p;
      const action = taskAction(target, p.kind === 'join');
      if (action) return action;
      state.cursor++;
    }
    return finish('done');
  }
  const action = advance();
  const append = [];
  if (!last || !equal(last.data, state)) {
    const e = { op: 'engine', prev: last?.id ?? null, at: now, data: state };
    append.push({ id: eventDigest(e), ...e });
  }
  return { version: 1, append, action };
}

function main(argv) {
  const marker = argv.indexOf('--snapshot');
  if (marker < 1 || marker !== argv.length - 2) {
    console.error('usage: plan.mjs <definition.json> [layer.json ...] --snapshot <snapshot.json>');
    return 2;
  }
  try {
    const definition = loadDefinition(argv.slice(0, marker));
    const input = JSON.parse(fs.readFileSync(argv[marker + 1], 'utf8'));
    console.log(JSON.stringify(plan(definition, input)));
    return 0;
  } catch (error) {
    console.error(`plan: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
