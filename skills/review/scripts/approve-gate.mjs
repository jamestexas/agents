// approve-gate.mjs — never approve before the checks the policy names have
// posted, and never over a required check that is red or a block check with
// an open finding. post.mjs send asks this just before it posts an APPROVE;
// every value comes from the policy's frontmatter, and with no gate key set
// nothing here runs.
//
//   approve_gate_check         a check-run name, or a list of names or globs.
//                              The gate waits for each to have a completed run
//                              on the head. One still running at the deadline
//                              holds the approval; one with no run at all by
//                              then does not (nothing is coming to wait for).
//   approve_gate_wait_min      how long to wait, in minutes (10).
//   approve_gate_skip_title    a template that may hold {head}. A gated run
//                              whose output.title equals it filled in means the
//                              approval exists already.
//   approve_gate_block_checks  names or globs. See the findings clause below.
//   approve_gate_findings_author      the login whose inline comments are
//                              findings (a `[bot]` suffix is optional).
//   approve_gate_findings_heading     a regex with the named groups `check`
//                              and `severity`, matched against a finding's
//                              first line (case ignored).
//   approve_gate_findings_severities  the severities that block (high, medium).
//   approve_gate_findings_preexisting a regex; a finding whose body matches it
//                              is pre-existing and never blocks (case ignored).
//
// The decision, from the runs on the head, in this order:
//
//   1. approved already (the skip title)                       COMMENT
//   2. the PR's required checks (classic branch protection on the base, plus
//      the base's rulesets: GET branches/{base} and rules/branches/{base}).
//      A check that waits on a review is skipped: its name matches
//      data/checks.json's review_gated (codeowners-gate), or its run's title
//      says it waits on a review or an approval. That is the check this
//      approval satisfies. Any other required check failing  COMMENT at once;
//      still pending, or never reported, at the deadline     COMMENT
//   3. a block check that is not success. With no findings author set, it
//      blocks on its own (failed at once, pending at the deadline): COMMENT.
//      With one set, it blocks only when the author has an open inline
//      finding for it: first line matching the heading with `check` equal to
//      the run's name, a blocking severity, not resolved, not outdated, and
//      not pre-existing.                                       COMMENT
//   4. a gated check still running at the deadline             COMMENT
//   otherwise                                                  APPROVE
//
// Holding an approval back is never silence and never a block: the answer is
// {approve: false, reason, lead}, and send posts the same body and findings
// as a COMMENT, led by `lead`, which names the check and its state or its
// finding. A read that fails is not a gate that did not clear: it answers
// {approve: false, unreadable: true}, and send holds the post (nothing goes
// out, the run stays rendered) instead of downgrading it. That covers check
// runs, the required checks, commit statuses, review threads, a findings
// heading that does not compile, and a candidate finding read over REST,
// whose resolution REST cannot tell.
//
// Check runs, required checks and statuses are read over REST only, since the
// GraphQL budget is the one that runs out. Review threads are read over
// GraphQL first (only it has resolved and outdated), then over REST; and only
// when a block check is not success and a findings author is set.
//
// Globs: `*` stays within one `/`-separated segment, a `**` segment matches
// zero or more segments, everything else (spaces, brackets, parens) is
// literal, so a bare name is an exact match.
import { checkRuns, RestError } from './rest-fallback.mjs';
import { runGh as defaultRunGh } from './gh-run.mjs';
import { classifyChecks, REVIEW_GATED } from './freshness.mjs';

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
export const DEFAULT_SEVERITIES = ['high', 'medium'];

/** A run whose title says it waits on a person's review or approval. */
export const AWAITING_REVIEW_TITLE = /\b(?:wait(?:s|ing)?\s+(?:on|for)|needs?|awaiting|requires?)\s+(?:[\w-]+(?:'s)?\s+){0,3}(?:review|approval)\b/i;

// send is synchronous end to end (spawnSync), so its wait is too.
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const done = (r) => r.status === 'completed';
const unique = (xs) => [...new Set(xs)];
const lastLine = (s) => String(s ?? '').trim().split('\n').pop() || '';
const parse = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
const LEAD_TAIL = '(posted as a comment).';
const lead = (what) => `**${what}** ${LEAD_TAIL}`;
const STATE_WORD = { failure: 'failing', neutral: 'neutral', cancelled: 'cancelled', timed_out: 'timed out', action_required: 'waiting on an action', stale: 'stale', skipped: 'skipped', startup_failure: 'failing', error: 'failing' };
const stateWord = (c) => STATE_WORD[String(c ?? '').toLowerCase()] ?? (c ? String(c).toLowerCase() : 'not success');
const bare = (login) => String(login ?? '').replace(/\[bot\]$/i, '').toLowerCase();

/** GET one object over REST, or throw a RestError naming the call. */
function getOne(runGh, p) {
  const r = runGh(['api', p]);
  const v = r.status === 0 ? parse(r.stdout) : undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RestError(`gh api ${p}: ${r.status === 0 ? 'not a JSON object' : lastLine(r.stderr) || `exit ${r.status}`}`);
  return v;
}

/** Every page of a list (`--paginate --slurp`), as an array of pages. */
function pages(runGh, p) {
  const r = runGh(['api', '--paginate', '--slurp', p]);
  const v = r.status === 0 ? parse(r.stdout) : undefined;
  if (!Array.isArray(v)) throw new RestError(`gh api ${p}: ${r.status === 0 ? 'not a JSON array of pages' : lastLine(r.stderr) || `exit ${r.status}`}`);
  return v;
}

/**
 * The required check names for pull requests into base: classic branch
 * protection (GET branches/{base}, readable without admin) and the rules of
 * every ruleset on the branch (GET rules/branches/{base}).
 */
export function requiredChecks(runGh, repo, base) {
  const b = encodeURIComponent(base);
  const branch = getOne(runGh, `repos/${repo}/branches/${b}`);
  const rsc = branch.protection?.required_status_checks ?? {};
  const names = [...(Array.isArray(rsc.contexts) ? rsc.contexts : []), ...(Array.isArray(rsc.checks) ? rsc.checks.map((c) => c?.context) : [])];
  for (const pg of pages(runGh, `repos/${repo}/rules/branches/${b}?per_page=100`)) {
    if (!Array.isArray(pg)) throw new RestError(`gh api repos/${repo}/rules/branches/${b}: a page is not a JSON array`);
    for (const rule of pg) if (rule?.type === 'required_status_checks') names.push(...(rule.parameters?.required_status_checks ?? []).map((c) => c?.context));
  }
  return unique(names.filter((n) => typeof n === 'string' && n));
}

/** Commit statuses at sha ({context, state}), latest per context. */
export function commitStatuses(runGh, repo, sha) {
  return pages(runGh, `repos/${repo}/commits/${sha}/status?per_page=100`).flatMap((pg) => {
    if (!pg || !Array.isArray(pg.statuses)) throw new RestError(`gh api repos/${repo}/commits/${sha}/status: a page has no statuses`);
    return pg.statuses.map((s) => ({ context: s?.context ?? '?', state: s?.state ?? '' }));
  });
}

const THREADS = 'query($o:String!,$r:String!,$n:Int!,$c:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$c){pageInfo{hasNextPage endCursor} nodes{isResolved isOutdated comments(first:1){nodes{author{login} body url}}}}}}}';

/**
 * Each review thread's first comment, with its resolved and outdated state:
 * [{login, body, url, resolved, outdated}]. GraphQL first; refused, REST
 * (pulls/{n}/comments), where resolved is null (REST has no such field) and
 * outdated is a comment whose diff position is gone. Throws a RestError when
 * neither read gives every thread.
 */
export function reviewThreads(runGh, repo, pr) {
  const [o, r] = repo.split('/');
  const out = [];
  let cursor = null;
  let gqlError = null;
  for (let page = 0; page < 20; page += 1) {
    const res = runGh(['api', 'graphql', '-f', `query=${THREADS}`, '-F', `o=${o}`, '-F', `r=${r}`, '-F', `n=${pr}`, ...(cursor ? ['-f', `c=${cursor}`] : [])]);
    const conn = res.status === 0 ? parse(res.stdout)?.data?.repository?.pullRequest?.reviewThreads : undefined;
    if (!conn || !Array.isArray(conn.nodes)) { gqlError = res.status === 0 ? 'no reviewThreads in the response' : lastLine(res.stderr) || `exit ${res.status}`; break; }
    for (const n of conn.nodes) {
      const c = n?.comments?.nodes?.[0] ?? {};
      out.push({ login: c.author?.login ?? null, body: c.body ?? '', url: c.url ?? null, resolved: Boolean(n.isResolved), outdated: Boolean(n.isOutdated) });
    }
    if (!conn.pageInfo?.hasNextPage) return out;
    cursor = conn.pageInfo.endCursor;
    if (!cursor) { gqlError = 'a page says more follow but gives no cursor'; break; }
  }
  gqlError ??= 'more than 20 pages of review threads';
  try {
    const comments = pages(runGh, `repos/${repo}/pulls/${pr}/comments?per_page=100`);
    if (!comments.every(Array.isArray)) throw new RestError(`gh api repos/${repo}/pulls/${pr}/comments: a page is not a JSON array`);
    return comments.flat().filter((c) => !c?.in_reply_to_id).map((c) => ({ login: c?.user?.login ?? null, body: c?.body ?? '', url: c?.html_url ?? null, resolved: null, outdated: c?.position == null, rest: true }));
  } catch (e) {
    if (!(e instanceof RestError)) throw e;
    throw new RestError(`could not read review threads (GraphQL: ${gqlError}; over REST: ${e.message})`);
  }
}

/** The findings policy compiled, or {error} for a heading that cannot work. */
function findingsRule(policy) {
  const author = policy.approve_gate_findings_author ?? '';
  if (!author) return null;
  let heading; let pre = null;
  try { heading = new RegExp(policy.approve_gate_findings_heading ?? '', 'i'); } catch (e) { return { error: `policy approve_gate_findings_heading is not a valid regex: ${e.message}` }; }
  if (!policy.approve_gate_findings_heading || !/\(\?<check>/.test(heading.source) || !/\(\?<severity>/.test(heading.source)) return { error: 'policy approve_gate_findings_heading needs the named groups check and severity' };
  if (policy.approve_gate_findings_preexisting) {
    try { pre = new RegExp(policy.approve_gate_findings_preexisting, 'i'); } catch (e) { return { error: `policy approve_gate_findings_preexisting is not a valid regex: ${e.message}` }; }
  }
  const sev = (policy.approve_gate_findings_severities?.length ? policy.approve_gate_findings_severities : DEFAULT_SEVERITIES).map((x) => String(x).toLowerCase());
  return { author: bare(author), heading, pre, severities: new Set(sev) };
}

/**
 * The open blocking finding for a check, from the threads: {finding} for one
 * that blocks, {unknown} for one that would block but whose resolution could
 * not be read, or {} for none.
 */
function blockingFinding(rule, threads, check) {
  let unknown = null;
  for (const t of threads) {
    if (bare(t.login) !== rule.author || t.outdated !== false) continue;
    const first = String(t.body ?? '').split('\n').find((l) => l.trim()) ?? '';
    const m = first.trim().match(rule.heading);
    if (!m?.groups || String(m.groups.check ?? '').trim().toLowerCase() !== String(check).toLowerCase()) continue;
    const severity = String(m.groups.severity ?? '').trim().toLowerCase();
    if (!rule.severities.has(severity) || (rule.pre && rule.pre.test(t.body ?? ''))) continue;
    if (t.resolved === true) continue;
    const f = { check, severity, url: t.url };
    if (t.resolved === null) unknown ??= f;
    else return { finding: f };
  }
  return unknown ? { unknown } : {};
}

/**
 * One look at the head: a final answer, or null to keep waiting with what is
 * outstanding. ctx: {required, statuses, threads, atDeadline, waitMin,
 * reviewGated}. `required` null (not read) skips the required-checks clause;
 * `threads` undefined, when a findings decision needs them, answers
 * {needThreads: true}.
 */
export function evaluate(policy, runs, head, { required = null, statuses = [], threads, atDeadline = false, waitMin = 0, reviewGated = REVIEW_GATED } = {}) {
  const gates = policy.approve_gate_check ?? [];
  const blocks = policy.approve_gate_block_checks ?? [];
  const gated = runs.filter((r) => gates.some((p) => matchName(p, r.name)));
  const title = policy.approve_gate_skip_title ? policy.approve_gate_skip_title.replaceAll('{head}', head) : '';
  const already = title ? gated.find((r) => r.output?.title === title) : undefined;
  if (already) return { final: { approve: false, reason: `already approved at ${head}: ${already.name} says "${title}"`, lead: lead(`Approval not posted again: ${already.name} says approved at this commit`) } };

  // 2. required checks. With a findings author set, a required check that is
  // also a block check is decided by the findings clause, not here.
  const rule = findingsRule(policy);
  const blocks_ = (name) => blocks.some((p) => matchName(p, name));
  let reqPending = [];
  const req = Array.isArray(required) ? required.filter((name) => !(rule && !rule.error && blocks_(name))) : [];
  if (req.length) {
    const states = req.map((name) => {
      const run = runs.find((r) => r.name === name);
      if (run) return { name, state: done(run) ? String(run.conclusion ?? '') : String(run.status ?? 'pending'), awaiting: AWAITING_REVIEW_TITLE.test(String(run.output?.title ?? '')) };
      const st = statuses.find((s) => s.context === name);
      if (st) return { name, state: String(st.state ?? ''), awaiting: false };
      return { name, state: 'EXPECTED', missing: true, awaiting: false };
    });
    const considered = states.filter((c) => !c.awaiting);
    const { failing, pending } = classifyChecks(considered.map((c) => ({ name: c.name, state: c.state.toUpperCase() })), reviewGated);
    if (failing.length) {
      const detail = failing.map((n) => `${n} (${considered.find((c) => c.name === n).state.toLowerCase()})`);
      return { final: { approve: false, reason: `required check(s) failing: ${detail.join(', ')}`, lead: lead(`Approval held: ${failing[0]} is failing`) } };
    }
    reqPending = pending.map((n) => considered.find((c) => c.name === n));
  }

  // 3. block checks.
  if (rule?.error) return { final: { approve: false, unreadable: true, reason: rule.error } };
  const blocking = runs.filter((r) => blocks.some((p) => matchName(p, r.name)));
  const notSuccess = blocking.filter((r) => (done(r) ? r.conclusion !== 'success' : atDeadline));
  if (!rule) {
    const failed = blocking.filter((r) => done(r) && r.conclusion !== 'success');
    if (failed.length) return { final: { approve: false, reason: `blocking check(s) not success: ${failed.map((r) => `${r.name} (${r.conclusion ?? 'no conclusion'})`).join(', ')}`, lead: lead(`Approval held: ${failed[0].name} is ${stateWord(failed[0].conclusion)}`) } };
  } else if (notSuccess.length) {
    if (threads === undefined) return { final: null, needThreads: true };
    for (const r of notSuccess) {
      const b = blockingFinding(rule, threads, r.name);
      const state = done(r) ? (r.conclusion ?? 'no conclusion') : 'pending';
      if (b.finding) {
        return { final: { approve: false, reason: `${r.name} (${state}) has an open ${b.finding.severity} finding: ${b.finding.url ?? 'no link'}`, lead: `**Approval held: ${r.name} has an open ${b.finding.severity} finding** (${b.finding.url ?? 'no link'}), posted as a comment.`, finding: b.finding } };
      }
      if (b.unknown) return { final: { approve: false, unreadable: true, reason: `${r.name} (${state}) has a ${b.unknown.severity} finding (${b.unknown.url ?? 'no link'}) whose resolution could not be read: review threads were read over REST, which has no resolved state` } };
    }
  }

  // 4. what is still outstanding.
  const missing = gates.filter((p) => !gated.some((r) => matchName(p, r.name)));
  const pendingGated = gated.filter((r) => !done(r)).map((r) => r.name);
  const pendingBlock = rule ? [] : blocking.filter((r) => !done(r)).map((r) => r.name);
  const pendingReq = reqPending.map((c) => c.name);
  const waitingBlock = rule ? blocking.filter((r) => !done(r)).map((r) => r.name) : [];
  if (!atDeadline) {
    if (!missing.length && !pendingGated.length && !pendingBlock.length && !pendingReq.length && !waitingBlock.length) return { final: { approve: true, reason: null } };
    return { final: null, missing, pending: unique([...pendingGated, ...pendingBlock, ...pendingReq, ...waitingBlock]) };
  }
  const notes = missing.map((p) => `${p}: no run after ${waitMin} min`);
  const withNotes = (a) => (notes.length ? { ...a, notes } : a);
  const parts = [];
  if (pendingReq.length) parts.push(`required ${reqPending.map((c) => (c.missing ? `${c.name} has not reported` : `${c.name} pending`)).join(', ')}`);
  if (pendingGated.length || pendingBlock.length) parts.push(`${unique([...pendingGated, ...pendingBlock]).join(', ')} pending`);
  if (!parts.length) return { final: withNotes({ approve: true, reason: null }) };
  const first = reqPending[0] ?? null;
  const what = first ? `${first.name} ${first.missing ? 'has not reported' : 'is pending'}` : `${[...pendingGated, ...pendingBlock][0]} is pending`;
  return { final: withNotes({ approve: false, reason: `after ${waitMin} min at ${head}, ${parts.join('; ')}`, lead: lead(`Approval held: ${what}`) }) };
}

/**
 * Wait up to the policy's minutes for the gate to settle at head. With pr (or
 * base) given, the PR's required checks join the decision; read once, after
 * the first look's check runs.
 * @returns {{approve: boolean, reason: string|null, lead?: string, unreadable?: true, notes?: string[], waited_ms: number, head: string}}
 */
export function approvalGate(policy, { runGh = defaultRunGh, repo, pr, base, head, now = Date.now, sleep = sleepSync, intervalMs = DEFAULT_INTERVAL_MS, reviewGated = REVIEW_GATED } = {}) {
  const start = now();
  const waitMin = Math.max(0, Number(policy.approve_gate_wait_min ?? 10));
  const deadline = start + waitMin * 60_000;
  const answer = (a) => ({ ...a, waited_ms: now() - start, head });
  let required = null;
  let threads;
  for (;;) {
    let runs; let statuses = [];
    try {
      runs = checkRuns(runGh, repo, head);
    } catch (e) {
      if (!(e instanceof RestError)) throw e;
      return answer({ approve: false, unreadable: true, reason: `could not read check runs at ${head}: ${e.message}` });
    }
    // The required checks, once, after the first look's runs.
    if (required === null && (pr != null || base)) {
      try {
        const ref = base || getOne(runGh, `repos/${repo}/pulls/${pr}`).base?.ref;
        if (!ref) throw new RestError(`gh api repos/${repo}/pulls/${pr}: no base ref`);
        required = requiredChecks(runGh, repo, ref);
      } catch (e) {
        if (!(e instanceof RestError)) throw e;
        return answer({ approve: false, unreadable: true, reason: `could not read the required checks: ${e.message}` });
      }
    }
    if (required?.some((n) => !runs.some((r) => r.name === n))) {
      try {
        statuses = commitStatuses(runGh, repo, head);
      } catch (e) {
        if (!(e instanceof RestError)) throw e;
        return answer({ approve: false, unreadable: true, reason: `could not read commit statuses at ${head}: ${e.message}` });
      }
    }
    const atDeadline = deadline - now() <= 0;
    const ctx = { required, statuses, atDeadline, waitMin, reviewGated };
    let look = evaluate(policy, runs, head, ctx);
    if (look.needThreads) {
      // Read once per gate: a finding resolved during the wait is seen at
      // the next send.
      try {
        threads ??= reviewThreads(runGh, repo, pr);
      } catch (e) {
        if (!(e instanceof RestError)) throw e;
        return answer({ approve: false, unreadable: true, reason: e.message });
      }
      look = evaluate(policy, runs, head, { ...ctx, threads });
    }
    if (look.final) return answer(look.final);
    sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
}
