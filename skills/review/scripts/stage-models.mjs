#!/usr/bin/env node
// stage-models.mjs <stage>  → {"stage","model","effort"} for one dispatch
// stage-models.mjs --all    → the resolved table, every stage
//
// The model and effort each phase's sub-agent runs with. Defaults live in
// ../models.json; the environment overrides them, so an eval can compare
// two settings without editing the skill:
//
//   REVIEW_MODELS=inherit          every stage inherits the session's model
//                                  and effort (the behaviour before the table)
//   REVIEW_MODEL_<STAGE>=opus|sonnet|haiku|inherit
//   REVIEW_EFFORT_<STAGE>=low|medium|high|xhigh|max|default
//
// A null model or effort means "pass nothing": the sub-agent inherits it.
// An unknown stage or value exits 2, so a typo never silently runs a default.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MODELS = Object.freeze(['opus', 'sonnet', 'haiku', 'inherit']);
export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'default']);

export function defaults(file = path.join(here, '..', 'models.json')) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function resolve(stage, env = process.env, table = defaults()) {
  if (!Object.hasOwn(table, stage)) throw new Error(`unknown stage ${stage}; stages: ${Object.keys(table).join(', ')}`);
  const key = stage.toUpperCase();
  const all = env.REVIEW_MODELS;
  if (all !== undefined && all !== '' && all !== 'inherit') throw new Error(`REVIEW_MODELS=${all}: only "inherit" is accepted`);
  let { model = null, effort = null } = table[stage];
  if (all === 'inherit') { model = null; effort = null; }
  const m = env[`REVIEW_MODEL_${key}`];
  if (m !== undefined && m !== '') {
    if (!MODELS.includes(m)) throw new Error(`REVIEW_MODEL_${key}=${m}: expected one of ${MODELS.join(', ')}`);
    model = m === 'inherit' ? null : m;
  }
  const e = env[`REVIEW_EFFORT_${key}`];
  if (e !== undefined && e !== '') {
    if (!EFFORTS.includes(e)) throw new Error(`REVIEW_EFFORT_${key}=${e}: expected one of ${EFFORTS.join(', ')}`);
    effort = e === 'default' ? null : e;
  }
  return { stage, model, effort };
}

export function resolveAll(env = process.env, table = defaults()) {
  return Object.fromEntries(Object.keys(table).map((s) => {
    const { model, effort } = resolve(s, env, table);
    return [s, { model, effort }];
  }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const arg = process.argv[2];
  if (!arg) { console.error('usage: stage-models.mjs <stage> | --all'); process.exit(2); }
  try {
    console.log(JSON.stringify(arg === '--all' ? resolveAll() : resolve(arg)));
  } catch (err) {
    console.error(`stage-models.mjs: ${err.message}`);
    process.exit(2);
  }
}
