// approve-gate.mjs — never approve before the checks the policy names have
// posted. post.mjs send asks this just before it posts an APPROVE; every
// value comes from the policy's frontmatter, and with no gate key set nothing
// here runs.
//
//   approve_gate_check         a check-run name, or a list of names or globs.
//                              Each must have a run on the head that completed.
//   approve_gate_wait_min      how long to wait for them, in minutes (10).
//   approve_gate_skip_title    a template that may hold {head}. A gated run
//                              whose output.title equals it filled in means the
//                              approval exists already.
//   approve_gate_block_checks  names or globs. A matching run that completed
//                              with any conclusion but success, or that is still
//                              pending at the deadline, holds the approval back.
//
// Globs: `*` stays within one `/`-separated segment, a `**` segment matches
// zero or more segments, everything else (spaces, brackets, parens) is
// literal, so a bare name is an exact match.
//
// Holding an approval back is never silence and never a block: the answer is
// {approve: false, reason}, and send posts the same body and findings as a
// COMMENT, recording the reason. A read that fails is not a gate that did not
// clear: it answers {approve: false, unreadable: true}, and send holds the post
// (nothing goes out, the run stays rendered) instead of downgrading it.
// Check runs are read over REST only (`commits/{sha}/check-runs`, every page),
// since the GraphQL budget is the one that runs out.
import { checkRuns, RestError } from './rest-fallback.mjs';

const segMatch = (pat, s) => new RegExp(`^${pat.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`, 's').test(s);

function segsMatch(p, s) {
  if (!p.length) return !s.length;
  if (p[0] === '**') return segsMatch(p.slice(1), s) || (s.length > 0 && segsMatch(p, s.slice(1)));
  return s.length > 0 && segMatch(p[0], s[0]) && segsMatch(p.slice(1), s.slice(1));
}

/** A check-run name against a policy name or glob. */
export function matchName(pattern, name) {
  return segsMatch(String(pattern).split('/'), String(name ?? '').split('/'));
}

/** true when the policy sets any gate key that decides something. */
export const gateConfigured = (policy) => Boolean(policy && (policy.approve_gate_check?.length || policy.approve_gate_block_checks?.length));

export const DEFAULT_INTERVAL_MS = 30_000;

// send is synchronous end to end (spawnSync), so its wait is too.
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const done = (r) => r.status === 'completed';

/** One look at the runs: a final answer, or null to keep waiting, with what is outstanding. */
export function evaluate(policy, runs, head) {
  const gates = policy.approve_gate_check ?? [];
  const blocks = policy.approve_gate_block_checks ?? [];
  const gated = runs.filter((r) => gates.some((p) => matchName(p, r.name)));
  const title = policy.approve_gate_skip_title ? policy.approve_gate_skip_title.replaceAll('{head}', head) : '';
  const already = title ? gated.find((r) => r.output?.title === title) : undefined;
  if (already) return { final: { approve: false, reason: `already approved at ${head}: ${already.name} says "${title}"` } };
  const blocking = runs.filter((r) => blocks.some((p) => matchName(p, r.name)));
  const failed = blocking.filter((r) => done(r) && r.conclusion !== 'success');
  if (failed.length) return { final: { approve: false, reason: `blocking check(s) not success: ${failed.map((r) => `${r.name} (${r.conclusion ?? 'no conclusion'})`).join(', ')}` } };
  const missing = gates.filter((p) => !gated.some((r) => matchName(p, r.name)));
  const pending = [...gated, ...blocking].filter((r) => !done(r)).map((r) => r.name);
  if (!missing.length && !pending.length) return { final: { approve: true, reason: null } };
  return { final: null, missing, pending: [...new Set(pending)] };
}

/**
 * Wait up to the policy's minutes for the gate to settle at head.
 * @returns {{approve: boolean, reason: string|null, waited_ms: number, head: string}}
 */
export function approvalGate(policy, { runGh, repo, head, now = Date.now, sleep = sleepSync, intervalMs = DEFAULT_INTERVAL_MS } = {}) {
  const start = now();
  const waitMs = Math.max(0, Number(policy.approve_gate_wait_min ?? 10)) * 60_000;
  const deadline = start + waitMs;
  const answer = (a) => ({ ...a, waited_ms: now() - start, head });
  for (;;) {
    let runs;
    try {
      runs = checkRuns(runGh, repo, head);
    } catch (e) {
      if (!(e instanceof RestError)) throw e;
      return answer({ approve: false, unreadable: true, reason: `could not read check runs at ${head}: ${e.message}` });
    }
    const look = evaluate(policy, runs, head);
    if (look.final) return answer(look.final);
    const left = deadline - now();
    if (left <= 0) {
      const parts = [];
      if (look.missing.length) parts.push(`${look.missing.join(', ')} missing (no run yet)`);
      if (look.pending.length) parts.push(`${look.pending.join(', ')} pending`);
      return answer({ approve: false, reason: `after ${Math.round(waitMs / 60_000)} min at ${head}, ${parts.join('; ')}` });
    }
    sleep(Math.min(intervalMs, left));
  }
}
