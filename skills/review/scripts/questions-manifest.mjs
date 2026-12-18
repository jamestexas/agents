#!/usr/bin/env node
// questions-manifest.mjs — the ledger rows the evidence makes mandatory, made
// by script so the question budget is arithmetic and not a model's count.
//
//   questions-manifest.mjs <run> [--engage] [--mode <mode>]
//       writes <run>/work/questions-manifest.json and prints one summary
//       line, plus an `overflow:` line when the mandatory rows that spend the
//       budget exceed it. Exit 0 either way (overflow is a result, recorded
//       in the file); 1 when evidence/manifest.json is missing; 2 on usage.
//
// Run after `prior-context.mjs write` and before phase 2. The mode is --mode,
// else state.json's, else `default`; --engage as for prior-context.mjs write.
//
// One row per mandatory source (SKILL.md phase 2, prompts/questions.md):
//
//   kind               source_id                budget_exempt  from
//   prior-finding      prior:<n>                true           the last run's findings (prior-context.mjs)
//   prior-legacy       prior-legacy:<file>      true           a legacy artifact in the PR folder
//   thread             thread:<url|path:line>   true           the {{THREADS}} list's thread lines
//   review             review:<url|author@at>   true           the {{THREADS}} list's review lines
//   operator           operator                 true           operator.md holds input (not `(none)`)
//   probe-failed       probe:<pack/name>        false          a FAILED probe in manifest.json
//   probe-unavailable  probe:<pack/name>        false          an UNAVAILABLE probe (they count, SKILL.md)
//   sibling            sibling:#<M>             false          a `## #M` section of core/sibling-prs.out
//   base-drift         base-drift               false          core/base-drift.out lists commits
//   failing-check      check:<name>             false          a failing check by freshness.mjs's classifyChecks
//   rule-file-changed  rule:<path>              false          a rules.json rule file the PR edits
//   deep-skip          deep-skip                false          the "is skipping deep safe" row, unless deep
//
// Thread, review and prior rows come from prior-context.mjs's gather(), the
// same entries `write` prints, so the two cannot drift. Rows the prompt asks
// for by judgment (a rule the diff plausibly touches, mechanism overlap, a
// disclosed hazard, a time budget) are not here: whether they apply is the
// model's call.
//
// The document:
//   { version: 1, mode, budget: <8 light | 14 | null deep>,
//     rows: [{source_id, kind, budget_exempt, settler}],
//     counted: <rows with budget_exempt false>, exempt: <the rest>,
//     remaining: <budget - counted, floored at 0; null when unbounded>,
//     overflow: {over, counted, budget, excess} }
// `overflow.over` is true when counted > budget: the mandatory rows alone do
// not fit, and the run must say so rather than drop one silently.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyChecks, pickProbe } from './freshness.mjs';
import { gather } from './prior-context.mjs';

export const BUDGETS = { light: 8, deep: null };
export const DEFAULT_BUDGET = 14;
/** {{MAX_QUESTIONS}} for a mode: 8 under light, unbounded under deep, 14 otherwise. */
export const budgetFor = (mode) => (Object.hasOwn(BUDGETS, mode) ? BUDGETS[mode] : DEFAULT_BUDGET);

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

const PRIOR_SETTLER = {
  'prior-finding': 'probes/core/since-last-review.out + the cited file (+ prior/post.md when posted)',
  'prior-legacy': 'prior/legacy/<file>',
  thread: 'the diff hunk or worktree file the thread names',
  review: 'the diff hunk or worktree file the review names',
};

/**
 * The required-question manifest for a run.
 * @param {string} run
 * @param {{mode?: string, engage?: boolean}} o
 */
export function buildManifest(run, { mode, engage = false } = {}) {
  const ev = (...p) => path.join(run, 'evidence', ...p);
  const manifest = readJSON(ev('manifest.json'));
  if (!manifest) throw new Error(`${ev('manifest.json')} missing or not JSON`);
  const resolved = mode ?? readJSON(path.join(run, 'state.json'))?.mode ?? 'default';
  const budget = budgetFor(resolved);
  const probes = Array.isArray(manifest.probes) ? manifest.probes : [];
  const ran = (name) => probes.find((p) => p.name === name)?.status === 'RAN';
  const rows = [];
  const add = (source_id, kind, budget_exempt, settler) => rows.push({ source_id, kind, budget_exempt, settler });

  for (const e of gather(run, { engage, write: false })) {
    const settler = e.kind === 'prior-legacy' ? `prior/legacy/${e.source_id.slice('prior-legacy:'.length)}` : PRIOR_SETTLER[e.kind];
    add(e.source_id, e.kind, true, settler);
  }

  const op = (readText(path.join(run, 'operator.md')) ?? '').trim();
  if (op && op !== '(none)') add('operator', 'operator', true, 'per (operator) line, as for any row');

  for (const p of probes) {
    if (p.status !== 'FAILED' && p.status !== 'UNAVAILABLE') continue;
    add(`probe:${p.name}`, p.status === 'FAILED' ? 'probe-failed' : 'probe-unavailable', false, `${p.file ?? `probes/${p.name}.out`} + ${p.err ?? `probes/${p.name}.err`}`);
  }

  if (ran('core/sibling-prs')) {
    const out = readText(ev('probes', 'core', 'sibling-prs.out')) ?? '';
    for (const m of out.matchAll(/^## #(\d+)\b/gm)) add(`sibling:#${m[1]}`, 'sibling', false, `probes/core/sibling-prs.out section #${m[1]} + this change's hunk for the shared file`);
  }

  if (ran('core/base-drift')) {
    const out = (readText(ev('probes', 'core', 'base-drift.out')) ?? '').trim();
    if (out && !out.startsWith('none:')) add('base-drift', 'base-drift', false, 'probes/core/base-drift.out + the files both sides touch');
  }

  const checksProbe = pickProbe(manifest, 'core/pr-checks');
  if (checksProbe?.status === 'RAN') {
    const checks = readJSON(ev('probes', `${checksProbe.name}.out`));
    for (const name of classifyChecks(checks).failing) add(`check:${name}`, 'failing-check', false, `the check's log or failure probe, else probes/core/check-summaries.out, + git/diff.patch`);
  }

  const rules = readJSON(ev('rules.json'))?.rules;
  for (const r of Array.isArray(rules) ? rules : []) {
    if (r?.changed_in_pr === true && r.path) add(`rule:${r.path}`, 'rule-file-changed', false, `${r.copy ?? `rules/${r.path}`} + rules/head/${r.path}`);
  }

  if (resolved !== 'deep') add('deep-skip', 'deep-skip', false, 'git/files + git/diff.patch (+ probes/go-graph/modmap-impact.out or probes/structure-*/paths.out)');

  const counted = rows.filter((r) => !r.budget_exempt).length;
  const over = budget != null && counted > budget;
  return {
    version: 1,
    mode: resolved,
    budget,
    rows,
    counted,
    exempt: rows.length - counted,
    remaining: budget == null ? null : Math.max(0, budget - counted),
    overflow: { over, counted, budget, excess: over ? counted - budget : 0 },
  };
}

function main(argv) {
  const run = argv[0];
  const flags = argv.slice(1);
  const mi = flags.indexOf('--mode');
  const mode = mi >= 0 ? flags[mi + 1] : undefined;
  if (!run || run.startsWith('--') || (mi >= 0 && !mode)) {
    console.error('usage: questions-manifest.mjs <run> [--engage] [--mode <mode>]');
    return 2;
  }
  let doc;
  try { doc = buildManifest(run, { mode, engage: flags.includes('--engage') }); } catch (e) { console.error(`questions-manifest: ${e.message}`); return 1; }
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.writeFileSync(path.join(run, 'work', 'questions-manifest.json'), `${JSON.stringify(doc, null, 2)}\n`);
  const cap = doc.budget == null ? 'no budget (deep)' : `the ${doc.mode} budget of ${doc.budget}`;
  console.log(`questions-manifest: ${doc.rows.length} required row(s), ${doc.counted} against ${cap}, ${doc.exempt} exempt`);
  if (doc.overflow.over) console.log(`overflow: ${doc.counted} budgeted rows are required, the ${doc.mode} budget is ${doc.budget} (${doc.overflow.excess} over)`);
  return 0;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
