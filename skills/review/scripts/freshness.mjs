#!/usr/bin/env node
// freshness.mjs <run> <recheck-run> — phase 7's look at the live PR, after
// the artifact is rendered and before anything is posted. The artifact was
// computed from a snapshot; three things move under it while the review runs,
// and each one changes what may be posted:
//
//   state     the PR is no longer open (merged or closed): there is nothing
//             left to review, and a merged PR keeps its head and its green
//             checks, so the other axes cannot catch it. Exit 1; do not post.
//   head      the PR head sha moved: the review is of a commit that is no
//             longer the PR. Exit 1; re-review, do not post.
//   checks    a check that failed in the recheck snapshot caps the verdict
//             at COMMENT: an approval on a red PR asserts something the review
//             did not see. A check still running (or in an unknown state), or
//             a checks probe that was UNAVAILABLE, is listed and does not cap:
//             GitHub's required checks already gate the merge, so the reviewer
//             approves "presuming checks pass". A check that waits on a review
//             (a codeowners or approval gate) is listed apart, failing or not:
//             it waits *because* the approval has not been posted.
//             FRESHNESS_REVIEW_GATED (a regex) overrides which check names
//             count as such.
//   activity  reviews, PR comments, or thread comments posted since the
//             original snapshot by anyone but the viewer: each must be read
//             before posting, and a finding it already raises is referenced,
//             not repeated.
//
// The state and checks come from the recheck's GraphQL probes (core/pr-shas,
// core/pr-checks), or from their REST fallbacks (`-rest`, rest-fallback.mjs)
// when GraphQL refused; freshness.json's `read_over_rest` lists which, and
// one rest_recheck record goes to $HUD_ROOT/fallbacks.jsonl (fallbacks.mjs)
// with each GraphQL probe's own reason.
//
// Writes <run>/work/freshness.json and prints one line per axis plus one per
// new activity item. Exit 0 unless the PR is not open, the head moved, or an
// input is missing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBot } from './bots.mjs';
import { recordFallback } from './fallbacks.mjs';

// The rule itself is data, ../data/checks.json, shared with the hud's
// pull-request command (hud/loops/github-prs.mjs), which reads the same file:
// which check names wait on a review, and which states fail or pass.
const RULES = JSON.parse(fs.readFileSync(new URL('../data/checks.json', import.meta.url), 'utf8'));
const FAILING = new Set(RULES.failing_states);
const PASSING = new Set(RULES.passing_states);
export const REVIEW_GATED = new RegExp(RULES.review_gated, RULES.review_gated_flags);

const firstLine = (s) => String(s ?? '').split('\n').find((l) => l.trim())?.trim().slice(0, 120) ?? '';

/**
 * Sorts checks ({name, state}) into failing, still running and waiting on a
 * review, by the rule above; passing checks are dropped. post.mjs send sorts
 * the live PR's checks with this too, so both read a check the same way.
 */
export function classifyChecks(checks, reviewGated = REVIEW_GATED) {
  const failing = []; const pending = []; const awaitingReview = [];
  for (const c of Array.isArray(checks) ? checks : []) {
    const st = String(c?.state ?? '').toUpperCase();
    if (PASSING.has(st)) continue;
    if (reviewGated.test(String(c?.name ?? ''))) awaitingReview.push(c.name);
    else if (FAILING.has(st)) failing.push(c.name);
    else pending.push(c.name);
  }
  return { failing, pending, awaitingReview };
}

export function assess({ origTarget, origContext, recheckTarget, recheckContext, checks, checksStatus, viewer, prState, reviewGated = REVIEW_GATED }) {
  const then = origTarget?.head ?? null;
  const now = recheckTarget?.head ?? null;
  const head = { then, now, moved: Boolean(then && now && then !== now) };
  // Unknown (no pr-shas) is not treated as closed: the head check still runs,
  // and a missing state is printed so the operator sees it was not checked.
  const state = { value: prState ?? null, open: prState == null || String(prState).toUpperCase() === 'OPEN' };

  const { failing, pending, awaitingReview } = checksStatus === 'RAN' ? classifyChecks(checks, reviewGated) : { failing: [], pending: [], awaitingReview: [] };
  const checksOut = { status: checksStatus ?? 'UNAVAILABLE', failing, pending, awaiting_review: awaitingReview };

  const since = origContext?.generated_at ?? null;
  const newer = (at) => since === null || (at && at > since);
  const notViewer = (a) => !viewer || a !== viewer;
  const activity = [];
  for (const r of recheckContext?.reviews?.items ?? []) {
    if (newer(r.at) && notViewer(r.author)) activity.push({ kind: r.kind ?? 'review', author: r.author, bot: isBot(r), at: r.at, where: null, text: firstLine(r.body) });
  }
  for (const t of recheckContext?.threads?.items ?? []) {
    for (const c of t.comments ?? []) {
      if (newer(c.at) && notViewer(c.author)) activity.push({ kind: 'thread', author: c.author, bot: isBot(c), at: c.at, where: `${t.path}:${t.line}`, text: firstLine(c.body) });
    }
  }
  activity.sort((a, b) => String(a.at).localeCompare(String(b.at)));

  const capped = failing.length > 0;
  return { since, state, head, checks: checksOut, activity, verdict_cap: capped ? 'COMMENT' : null, postable: state.open && !head.moved };
}

const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };

/**
 * The recheck's probe for one read: the GraphQL one when it ran, else its
 * REST fallback (`<name>-rest`, review-evidence.sh) when that ran, else the
 * GraphQL one as it was recorded, so its status still says it was not seen.
 */
export function pickProbe(manifest, name) {
  const probes = Array.isArray(manifest?.probes) ? manifest.probes : [];
  const primary = probes.find((p) => p.name === name);
  if (primary?.status === 'RAN') return { name, status: 'RAN', rest: false };
  const fallback = probes.find((p) => p.name === `${name}-rest`);
  if (fallback?.status === 'RAN') return { name: fallback.name, status: 'RAN', rest: true };
  return primary ? { name, status: primary.status, rest: false } : null;
}

function main() {
  const [run, recheck] = process.argv.slice(2);
  if (!run || !recheck) { console.error('usage: freshness.mjs <run-dir> <recheck-run-dir>'); process.exit(2); }
  const ev = (r, f) => path.join(r, 'evidence', f);
  const origTarget = readJSON(ev(run, 'target.json'));
  const recheckTarget = readJSON(ev(recheck, 'target.json'));
  if (!origTarget || !recheckTarget) { console.error('freshness: target.json missing in the run or the recheck'); process.exit(1); }
  const manifest = readJSON(ev(recheck, 'manifest.json'));
  const shas = pickProbe(manifest, 'core/pr-shas');
  const checksProbe = pickProbe(manifest, 'core/pr-checks');
  const contextRest = manifest?.probes?.some((p) => p.name === 'core/pr-context-rest' && p.status === 'RAN') ?? false;
  const rest = [shas, checksProbe].filter((p) => p?.rest).map((p) => p.name).concat(contextRest ? ['core/pr-context-rest'] : []);
  const result = assess({
    origTarget, recheckTarget,
    origContext: readJSON(ev(run, 'pr/context.json')),
    recheckContext: readJSON(ev(recheck, 'pr/context.json')),
    checks: checksProbe ? readJSON(ev(recheck, `probes/${checksProbe.name}.out`)) : undefined,
    checksStatus: checksProbe?.status,
    viewer: readJSON(path.join(run, 'state.json'))?.viewer ?? null,
    // the GraphQL file is read whatever the manifest says, as before; the
    // REST one only when its probe ran in the GraphQL one's place
    prState: readJSON(ev(recheck, `probes/${shas?.rest ? shas.name : 'core/pr-shas'}.out`))?.data?.repository?.pullRequest?.state ?? null,
    ...(process.env.FRESHNESS_REVIEW_GATED ? { reviewGated: new RegExp(process.env.FRESHNESS_REVIEW_GATED, 'i') } : {}),
  });
  if (rest.length) {
    result.read_over_rest = rest;
    const s = readJSON(path.join(run, 'state.json')) ?? {};
    const probes = Array.isArray(manifest?.probes) ? manifest.probes : [];
    const why = rest.map((name) => {
      const primary = probes.find((p) => p.name === name.replace(/-rest$/, ''));
      return `${primary?.name ?? name}: ${primary?.reason || primary?.err || primary?.status || 'not run'}`;
    });
    recordFallback({ kind: 'rest_recheck', pr: s.repo && s.pr ? `${s.repo}#${s.pr}` : null, head: recheckTarget?.head ?? s.head ?? null, from: 'GraphQL', to: 'REST', reason: why.join('; '), changed_outcome: false });
  }
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.writeFileSync(path.join(run, 'work', 'freshness.json'), JSON.stringify(result, null, 2) + '\n');

  const { state, head, checks, activity } = result;
  if (rest.length) console.log(`read over REST (GraphQL refused): ${rest.join(', ')}${contextRest ? '; review threads\' resolved state is unknown over REST' : ''}`);
  if (state.value === null) console.log('state: not checked (no pr-shas in the recheck)');
  else console.log(state.open ? 'state: OPEN — ok' : `state: ${state.value} — nothing to post`);
  console.log(head.moved ? `head: moved ${head.then} → ${head.now} — re-review, do not post` : `head: unchanged ${head.now} — ok`);
  if (checks.status !== 'RAN') console.log(`checks: ${checks.status} — not seen; not capped, required checks gate the merge`);
  else {
    if (checks.failing.length) console.log(`checks: ${checks.failing.length} failing (${checks.failing.join(', ')}) — verdict capped at COMMENT`);
    if (checks.pending.length) console.log(`checks: ${checks.pending.length} still running (${checks.pending.join(', ')}) — not capped; required checks gate the merge`);
    if (!checks.failing.length && !checks.pending.length) console.log('checks: all passing — ok');
  }
  if (checks.awaiting_review?.length) console.log(`checks: ${checks.awaiting_review.length} waiting on a review (${checks.awaiting_review.join(', ')}) — not capped; the approval is what they wait for`);
  console.log(`activity: ${activity.length} new item(s) since ${result.since ?? 'the snapshot'}${activity.length ? ' — read each before posting' : ' — ok'}`);
  for (const a of activity) console.log(`  - ${a.at} ${a.kind} ${a.author}${a.where ? ` ${a.where}` : ''}: ${a.text}`);
  process.exit(result.postable ? 0 : 1);
}

// Run as a script, not when imported by a test. Real paths, because the skill
// is normally reached through a symlink.
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();
