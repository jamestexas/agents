#!/usr/bin/env node
// post.mjs — phase 7's mechanics, with no model in them. A run's review
// reaches the PR only through here, so every rule about what may be posted
// lives in one place and the writer of the body never holds the credential.
//
//   post.mjs <run> stage          check the run, build the exact payload,
//                                 write work/post.payload.json, print it
//   post.mjs <run> send <head>    post the staged payload, if the live PR is
//                                 still open at <head>; record it in state.json
//
// What the model still writes is the body, work/post.md: the summary's
// TL;DR, verdict and next steps in the policy's shape, with any new activity
// on the PR already weighed. Everything here is a check on it, not a
// judgement of it.
//
// stage refuses, naming every reason, when:
//   - the run has not rendered, or was a --fast first look (PRELIMINARY), or
//     a replay pinned to an earlier head (--at), or
//     a prior-only check (notify-only by design);
//   - the run was already posted;
//   - check.mjs fails;
//   - work/freshness.json is missing, or says the PR closed or the head moved;
//   - there is no posting policy, or the PR's author is discuss-only in it;
//   - work/post.md is missing or empty;
//   - a person (not a bot) reviewed or opened a thread since the run read the
//     PR, and work/post.md does not name them: the operator okayed the review
//     they saw, so what came in after goes back to them and into the body;
//   - the verdict is APPROVE and another person (not the operator, not the
//     author, not a bot) holds a standing objection that work/post.md does
//     not settle: their latest review that took a position is
//     CHANGES_REQUESTED (at any head; COMMENTED does not clear it), or a
//     thread they started is unresolved and not outdated. A line
//     `Settles @<login>: <why>` settles every objection of that login, except
//     a changes-requested, which it goes over only when the policy sets
//     `settles_overrides_changes_requested: true`; one refusal per login
//     otherwise. Read from the recheck's PR context when
//     there is one, else the run's; unreadable threads refuse the approval
//     too. Skipped when a failed check caps the approval at COMMENT anyway.
//     See scripts/objections.mjs.
// The event is the run's verdict, capped at COMMENT when freshness saw a
// failed check, unless the policy says `failed_checks: cap_if_automerge` and
// auto-merge is off on the PR: then nothing merges on the approval alone, the
// approval stands, and the body names the failing checks. Each posted finding becomes an inline comment on its first
// line when that line is in the diff, and a bullet in the body otherwise:
// GitHub refuses a review whose comment sits off the diff.
//
// A follow-up directory (state.json mode `followup`, from followup.mjs) is
// staged by its own rules: followup.mjs check instead of check.mjs, refused
// for FULL REVIEW or a moved head, and always a COMMENT with no inline
// comments (an APPROVE verdict is posted as a comment and says so). send
// lets it through over the operator's own review at this head, the one it
// follows up, and records it in the follow-up's state.json.
//
// send refuses any APPROVE while the live PR is a draft.
//
// send refuses unless the staged payload is for <head>, the live PR is open
// at <head>, the run is not posted yet, and the PR is not the operator's own
// (stage only, by policy), and, for an approval staged over failing checks,
// unless auto-merge is still off, and unless no person has reviewed since
// it was staged. The head is an argument on purpose: whoever asks
// to post names the commit they read, and nothing else gets posted.
//
// send also asks again what stage asked, against the policy as it is now and
// the live PR, so a payload staged earlier cannot carry a post past a rule
// that has since come to apply: no policy, or the author discuss-only in it,
// or the operator's own PR under `own: stage`; a person who reviewed since the
// run read the PR and whom the staged body does not name; and, for an
// approval, a check failing now that the payload did not weigh (stage would
// cap it, or name it with auto-merge off), and another person's standing
// objection on the live PR (its reviews, and its review threads over GraphQL)
// that the staged body does not settle with a `Settles @<login>:` line, so a
// changes-requested that landed after staging is caught however loosely the
// body names them. Threads that cannot be read refuse an approval, never a
// COMMENT or REQUEST_CHANGES. When GraphQL refuses (`gh pr view` reads it
// too), the live PR and its threads are read over REST (rest-fallback.mjs) in
// the same shape; REST has no thread resolution, so another person's thread
// read that way refuses an approval (objections.mjs thread_unknown). Whoever calls send without
// previewing first is held to every check a preview would have made.
//
// The policy is $HUD_ROOT/review-policy.md. Its YAML-ish frontmatter carries
// the rules a script can check; the prose below it is for the model:
//
//   ---
//   prefix: "🤖 "                # start of every posted body and comment
//   discuss_only: [someone*]     # authors never posted to (globs)
//   own: stage                   # the operator's own PRs: stage, never send
//   failed_checks: cap           # cap: a failed check caps APPROVE at COMMENT
//                                # cap_if_automerge: only while auto-merge is
//                                # on (or unknown); otherwise approve and name
//                                # the failing checks in the body
//   render: node ~/bin/theme.mjs # optional: rewrites the body (below)
//   settles_overrides_changes_requested: false
//                                # true: a `Settles @<login>:` line lets an
//                                # APPROVE go over that person's standing
//                                # CHANGES_REQUESTED review. false (default):
//                                # it settles their open threads only, and the
//                                # approval is refused until they re-review or
//                                # their review is dismissed
//   bot_marker: "<!-- example-bot: bot=octo-cat v=1 -->"
//                                # optional: the last line of every posted
//                                # body (review, inline comments, follow-ups,
//                                # and replies piped through `post.mjs mark`),
//                                # added once; unset, bodies are unchanged
//   approve_gate_check: [Example gate]
//                                # optional: names or globs; an APPROVE waits
//                                # until a matching check run on the head has
//                                # completed (approve-gate.mjs)
//   approve_gate_wait_min: 10    # how long send waits for them (minutes)
//   approve_gate_skip_title: "Approved at {head}"
//                                # a gated run with this output.title (with
//                                # {head} filled in) means approved already
//   approve_gate_block_checks: ["security/*"]
//                                # a matching run that is not success, or
//                                # still pending at the deadline, holds the
//                                # approval back
//   request_changes: allow       # comment: a REQUEST_CHANGES verdict is posted
//                                # as a COMMENT (same body and findings); any
//                                # other value is treated as comment, warned
//   ---
//
// The approval gate never refuses and never blocks: when it holds an APPROVE
// back (a gated check missing or pending at the deadline, approved already at
// the head, a blocking check not success, check runs unreadable, or the head
// moved off the staged one by the end of the wait, re-read over REST), send
// posts the same body and findings as a COMMENT, prints `gate: ...` and writes
// the reason to work/post.gate.json. Globs: `*` stays within a `/` segment,
// `**` spans segments, a bare name is exact. Check runs are read over REST.
//
// Every body leaves through outgoing(): stage builds the payload with it and
// send builds the request with it, so the marker is never skipped or doubled.
//
// render, when set, is a shell command stage runs with the payload as JSON
// on stdin ({run, repo, pr, head, author, event, body, comments,
// approved_over_failing}); what it prints replaces the body. A non-zero
// exit, empty output or a timeout keeps the plain body, and the payload says
// which. It changes the body only: the event, the inline comments and every
// check above stand, and the rendered body is checked again: it gets the
// prefix, and an off-diff finding or a failing check the approval must name
// that it dropped is added back. stage prints the rendered payload, and send
// posts exactly that, so the CLI and the MCP tools post the same thing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyChecks, REVIEW_GATED } from './freshness.mjs';
import { check as followupCheck } from './followup.mjs';
import { postedAtHead } from './posted-at-head.mjs';
import { classify, lineRange } from './postable.mjs';
import { isBot, isBotLogin } from './bots.mjs';
import { fromContext, fromLiveReviews, fromLiveThreads, refusals, settledIn, settleLines, standingObjections, THREADS_QUERY } from './objections.mjs';
import { approvalGate, gateConfigured } from './approve-gate.mjs';
import { runGh } from './gh-run.mjs';
import { livePr as restLivePr, liveThreads as restLiveThreads, readPull, RestError } from './rest-fallback.mjs';
import { recordFallback } from './fallbacks.mjs';

const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } };

/** The policy's checkable rules from its frontmatter; null when there is no policy. */
export function parsePolicy(text) {
  if (typeof text !== 'string') return null;
  const policy = { prefix: '', discuss_only: [], own: 'stage', failed_checks: 'cap', render: null, settles_overrides_changes_requested: false, bot_marker: '', approve_gate_check: [], approve_gate_wait_min: 10, approve_gate_skip_title: '', approve_gate_block_checks: [], request_changes: 'allow' };
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return policy;
  for (const line of fm[1].split('\n')) {
    // bot_marker is taken whole: an HTML-comment marker holds no YAML comment.
    const bm = line.match(/^bot_marker:\s*(.*?)\s*$/);
    if (bm) { policy.bot_marker = bm[1].replace(/^(["'])(.*)\1$/, '$2'); continue; }
    const m = line.match(/^(\w+):\s*(.*?)\s*(#.*)?$/);
    if (!m) continue;
    const [, key, raw] = m;
    const unquote = (v) => v.trim().replace(/^(["'])(.*)\1$/, '$2');
    // A [list] of names, quoted or not; a bare value is one name (a check
    // name may hold a comma only inside quotes).
    const names = (v) => (/^\[.*\]$/.test(v.trim()) ? (v.trim().slice(1, -1).match(/"[^"]*"|'[^']*'|[^,]+/g) ?? []) : [v]).map(unquote).filter(Boolean);
    if (key === 'discuss_only') policy.discuss_only = raw.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
    else if (key === 'prefix') policy.prefix = unquote(raw);
    else if (key === 'own') policy.own = unquote(raw);
    else if (key === 'failed_checks') policy.failed_checks = unquote(raw);
    else if (key === 'render') policy.render = unquote(raw) || null;
    // Only a literal true opts in: anything else keeps the guard.
    else if (key === 'settles_overrides_changes_requested') policy.settles_overrides_changes_requested = unquote(raw).toLowerCase() === 'true';
    else if (key === 'approve_gate_check') policy.approve_gate_check = names(raw);
    else if (key === 'approve_gate_block_checks') policy.approve_gate_block_checks = names(raw);
    else if (key === 'approve_gate_skip_title') policy.approve_gate_skip_title = unquote(raw);
    else if (key === 'request_changes') {
      // allow (default) or comment; anything else fails closed to comment.
      const v = unquote(raw).toLowerCase();
      if (REQUEST_CHANGES.includes(v)) policy.request_changes = v;
      else { policy.request_changes = 'comment'; policy.request_changes_warning = `policy request_changes: ${unquote(raw)} is not allow or comment; treated as comment`; }
    }
    else if (key === 'approve_gate_wait_min') {
      const n = Number(unquote(raw));
      if (unquote(raw) !== '' && Number.isFinite(n) && n >= 0) policy.approve_gate_wait_min = n;
    }
  }
  if (!FAILED_CHECKS.includes(policy.failed_checks)) policy.failed_checks = 'cap';
  return policy;
}

const glob = (pattern, s) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i').test(s);

/** Right-side line numbers each file's hunks cover, from a unified diff. */
export function diffLines(patch) {
  const out = new Map();
  let file = null;
  let line = 0;
  for (const l of String(patch ?? '').split('\n')) {
    if (l.startsWith('+++ ')) {
      file = l.startsWith('+++ b/') ? l.slice(6) : null;
      if (file && !out.has(file)) out.set(file, new Set());
      continue;
    }
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { line = Number(h[1]); continue; }
    if (!file || !line) continue;
    if (l.startsWith('-')) continue;
    if (l.startsWith('+') || l.startsWith(' ')) { out.get(file).add(line); line += 1; }
  }
  return out;
}

const FAILED_CHECKS = ['cap', 'cap_if_automerge'];
const REQUEST_CHANGES = ['allow', 'comment'];
export const RC_DOWNGRADE = 'policy request_changes: comment';
/** A REQUEST_CHANGES event the policy posts as a COMMENT, else the event itself. */
const rcEvent = (policy, event) => (event === 'REQUEST_CHANGES' && policy?.request_changes === 'comment' ? 'COMMENT' : event);
const withPrefix = (prefix, s) => (prefix && !s.startsWith(prefix) ? `${prefix}${s}` : s);

/**
 * The policy's bot_marker as the last line of s, exactly once: a body that
 * already ends with it is left as it is, so staging and then sending never
 * doubles it. No marker, s unchanged.
 */
export function withMarker(marker, s) {
  if (!marker) return s;
  const body = String(s ?? '');
  if (body.trimEnd().endsWith(marker)) return body;
  return body.trim() ? `${body.trimEnd()}\n\n${marker}` : marker;
}

/**
 * Every body that leaves the skill passes through here: a review's body and
 * each of its inline comments, marked as the policy says. stage builds the
 * payload with it and send builds the request it posts with it, so a payload
 * staged before the marker was set is marked at send. No marker, the review
 * object itself comes back, byte for byte.
 */
export function outgoing(policy, review) {
  const marker = policy?.bot_marker ?? '';
  if (!marker) return review;
  return { ...review, body: withMarker(marker, review.body), ...(Array.isArray(review.comments) ? { comments: review.comments.map((c) => ({ ...c, body: withMarker(marker, c.body) })) } : {}) };
}
const EVENTS = { APPROVE: 'APPROVE', COMMENT: 'COMMENT', REQUEST_CHANGES: 'REQUEST_CHANGES' };

/**
 * The payload for a run, or the reasons it may not be posted.
 * @returns {{ok: true, payload: object} | {ok: false, reasons: string[]}}
 */
export function stage(run, { root = process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), runCheck, autoMerge = defaultAutoMerge, runRender = defaultRender } = {}) {
  const reasons = [];
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  if (s.mode === 'followup') return stageFollowup(run, s, { root, runCheck: runCheck ?? ((d) => followupCheck(d).ok) });
  runCheck ??= defaultCheck;
  if (s.phase !== 'rendered' && s.phase !== 'posted') reasons.push(`the run has not rendered (phase ${s.phase ?? 'unknown'})`);
  if (s.verdict === 'PRELIMINARY' || s.mode === 'fast') reasons.push('a --fast first look (PRELIMINARY) is never posted');
  if (s.pinned) reasons.push(`the run is pinned to an earlier head (${String(s.pinned).slice(0, 12)}): a replay is never posted`);
  if (s.mode === 'prior-only') reasons.push('a prior-only check is notify-only: it is shown to the operator, never posted; approve by hand or run a full re-review');
  if (s.posted) reasons.push(`the run was already posted: ${s.posted.url ?? 'see state.json'}`);
  if (!runCheck(run)) reasons.push('check.mjs fails; fix the run before posting');

  const fresh = readJSON(path.join(run, 'work', 'freshness.json'));
  if (!fresh) reasons.push('no work/freshness.json; run freshness.mjs against a recheck first');
  else {
    if (!fresh.state?.open) reasons.push(`the PR is ${String(fresh.state?.value ?? 'not open').toLowerCase()}`);
    if (fresh.head?.moved) reasons.push(`the head moved since the review (${fresh.head.then} -> ${fresh.head.now}); re-review`);
  }

  const policy = parsePolicy(readText(path.join(root, 'review-policy.md')));
  const context = readJSON(path.join(run, 'evidence', 'pr', 'context.json'));
  const author = context?.pr?.author ?? null;
  const own = Boolean(author && s.viewer && author === s.viewer);
  if (!policy) reasons.push(`no posting policy at ${path.join(root, 'review-policy.md')}; nothing is posted without one`);
  else if (author && policy.discuss_only.some((p) => glob(p, author))) reasons.push(`${author} is discuss-only in the policy: present the review, never post it`);

  const body = readText(path.join(run, 'work', 'post.md'))?.trim();
  if (!body) reasons.push('no work/post.md: the body is written before staging');

  // What another person reviewed or asked since the run read the PR. The
  // operator okayed the review they saw, so the body must show this was
  // weighed: it names each such reviewer. Plain PR comments and bots do not
  // count; they rarely change a verdict and would make every post a roll call.
  const newActivity = (fresh?.activity ?? []).filter((a) => (a.kind === 'review' || a.kind === 'thread') && !isBot(a));
  if (body) {
    const by = new Map();
    for (const a of newActivity) by.set(a.author, (by.get(a.author) ?? 0) + 1);
    for (const [who, n] of by) {
      if (!body.includes(who)) reasons.push(`${who} posted ${n} item(s) since the review, and work/post.md does not name them; show them to the operator, then weigh them in the body`);
    }
  }

  const verdict = EVENTS[s.verdict];
  if (!verdict && s.verdict !== 'PRELIMINARY') reasons.push(`no verdict to post (${s.verdict ?? 'none'})`);

  // Another reviewer's standing objection: an approval goes over it only when
  // the body names it and says why it is settled. The recheck's context is
  // the newer read of the PR when there is one. A cap that will turn this
  // approval into a COMMENT whatever happens makes the question moot.
  const surelyCapped = fresh?.verdict_cap === 'COMMENT' && policy?.failed_checks === 'cap';
  let objections = null;
  if (verdict === 'APPROVE' && !surelyCapped) {
    const recheckContext = readJSON(path.join(run, 'recheck', 'evidence', 'pr', 'context.json'));
    const ctx = recheckContext ?? context;
    if (!ctx) reasons.push('no PR context to check other reviewers\' objections against; not approving blind');
    else {
      const c = fromContext(ctx);
      if (!c.threadsKnown) reasons.push(`could not read review threads (${ctx.threads?.status ?? 'missing'}); not approving blind`);
      objections = standingObjections({ reviews: c.reviews, threads: c.threads, viewer: s.viewer ?? null, author: c.author ?? author, head: s.head ?? null });
      if (body) reasons.push(...refusals(settledIn(body, objections, { settlesChangesRequested: policy?.settles_overrides_changes_requested === true }).unsettled));
    }
  }
  if (reasons.length) return { ok: false, reasons };

  const failing = Array.isArray(fresh.checks?.failing) ? fresh.checks.failing : [];
  const failedCap = fresh.verdict_cap === 'COMMENT' && verdict === 'APPROVE';
  // Asked only when it decides something. Unknown counts as on: the cap is
  // the safe side, and send asks again before posting.
  const prRef = `${s.repo}#${s.pr}`;
  const auto = failedCap && policy.failed_checks === 'cap_if_automerge' ? autoMerge(s.repo, s.pr, (why) => recordFallback({ kind: 'rest_recheck', pr: prRef, head: s.head, from: 'GraphQL (gh pr view autoMergeRequest)', to: 'REST', reason: why, changed_outcome: false }, { root })) : undefined;
  const overFailing = failedCap && auto === false;
  const capEvent = failedCap && !overFailing ? 'COMMENT' : verdict;
  const event = rcEvent(policy, capEvent);
  const downgraded = event !== capEvent ? { downgraded: RC_DOWNGRADE } : {};
  const lines = diffLines(readText(path.join(run, 'evidence', 'git', 'diff.patch')));
  const texts = readJSON(path.join(run, 'work', 'post.comments.json')) ?? {};
  const findings = readJSON(path.join(run, 'work', 'findings.json'));
  const posted = Array.isArray(findings) ? classify(findings, context).filter((f) => f.disposition === 'post') : [];
  const comments = [];
  const offDiff = [];
  for (const f of posted) {
    const text = typeof texts[f.title] === 'string' ? texts[f.title] : `**${f.tag}:** ${f.title}\n\n${String(f.blast ?? '').trim()}`;
    const r = lineRange(f.file_line);
    if (r && lines.get(r.path)?.has(r.to) && lines.get(r.path)?.has(r.from)) {
      comments.push({ path: r.path, ...(r.from !== r.to ? { start_line: r.from, start_side: 'RIGHT' } : {}), line: r.to, side: 'RIGHT', body: withPrefix(policy.prefix, text) });
    } else {
      offDiff.push(`- **${f.tag}** (\`${f.file_line ?? '?'}\`): ${f.title}`);
    }
  }
  const unnamed = overFailing ? failing.filter((c) => !body.includes(c)) : [];
  const checksSentence = `Approving with ${failing.length === 1 ? 'a check' : 'checks'} failing at this commit: ${failing.map((c) => `\`${c}\``).join(', ')}. Auto-merge is off, so this approval does not merge it.`;
  const checksLine = unnamed.length ? [checksSentence] : [];
  const plainBody = [body, ...(offDiff.length ? ['', ...offDiff] : []), ...(checksLine.length ? ['', ...checksLine] : [])].join('\n');
  let finalBody = plainBody;
  let render = null;
  if (policy.render) {
    const input = { run, repo: s.repo, pr: Number(s.pr), head: s.head, author, event, body: withPrefix(policy.prefix, plainBody), comments, approved_over_failing: overFailing ? failing : null };
    const r = runRender(policy.render, JSON.stringify(input));
    const out = r.status === 0 ? String(r.stdout ?? '').trim() : '';
    if (out) {
      // What the render dropped that the post must still say goes back in.
      const dropped = posted.filter((f) => offDiff.some((l) => l.includes(f.title)) && !out.includes(f.title)).map((f) => offDiff.find((l) => l.includes(f.title)));
      const unnamedNow = overFailing ? failing.filter((c) => !out.includes(c)) : [];
      // A settle line the approval stands on, if the render lost it.
      const settles = event === 'APPROVE' && objections?.length ? settleLines(body, [...new Set(objections.map((o) => o.login))]) : [];
      const lostSettles = settles.filter((l) => !settledIn(out, [{ login: l.match(/Settles\s+@([\w-]+)/i)?.[1] ?? '' }]).settled.length);
      finalBody = [out, ...(dropped.length ? ['', ...dropped] : []), ...(unnamedNow.length ? ['', checksSentence] : []), ...(lostSettles.length ? ['', ...lostSettles] : [])].join('\n');
      render = { command: policy.render, status: 'rendered', restored: dropped.length + (unnamedNow.length ? 1 : 0) + lostSettles.length };
    } else {
      const why = r.timedOut ? 'timed out' : r.status !== 0 ? `exit ${r.status}${r.stderr ? `: ${String(r.stderr).trim().split('\n').pop()}` : ''}` : 'empty output';
      render = { command: policy.render, status: `fell back to the plain body: ${why}` };
      recordFallback({ kind: 'render_fallback', pr: prRef, head: s.head, from: 'rendered body', to: 'plain body', reason: `render command ${policy.render}: ${why}`, changed_outcome: true }, { root });
    }
  }
  const out = outgoing(policy, { body: withPrefix(policy.prefix, finalBody), comments });
  return {
    ok: true,
    payload: {
      repo: s.repo, pr: Number(s.pr), head: s.head, author, own_pr: own, stage_only: own && policy.own !== 'send',
      event, ...downgraded, capped: capEvent !== verdict ? `${verdict} capped at COMMENT: a check failed${auto === null ? ' (auto-merge state unknown)' : auto ? ' and auto-merge is on' : ''}` : null,
      approved_over_failing: overFailing ? failing : null,
      render,
      auto_merge: auto ?? null,
      new_activity: newActivity,
      // Other reviewers' objections this approval settles by name (null: not an approval).
      objections: objections ? objections.map((o) => ({ login: o.login, kind: o.kind, url: o.url ?? null })) : null,
      // When the run read the PR: send weighs reviews after it the same way.
      since: fresh.since ?? null,
      staged_at: new Date().toISOString(),
      viewer: s.viewer ?? null,
      body: out.body, comments: out.comments,
    },
  };
}

/** true when auto-merge is set on the PR, false when it is not, null when unknown. */
/** Why a follow-up is only ever a comment, said where it is capped. */
export const FOLLOWUP_CAP = 'APPROVE posted as COMMENT: a follow-up never approves; approve by hand once you agree';

/**
 * A follow-up pass (followup.mjs) as a payload. A follow-up answers replies
 * to a review the operator already posted at this head, without re-reading
 * the code, so it is posted as a COMMENT and never as an approval or a block:
 * those stay a full review's, or the operator's own by hand. An APPROVE
 * verdict (every point settled) is posted as a comment that says so.
 */
function stageFollowup(run, s, { root, runCheck }) {
  const reasons = [];
  if (s.phase !== 'rendered' && s.phase !== 'posted') reasons.push(`the follow-up has not finished (phase ${s.phase ?? 'unknown'}); run followup.mjs finish`);
  if (s.posted) reasons.push(`the follow-up was already posted: ${s.posted.url ?? 'see state.json'}`);
  if (!runCheck(run)) reasons.push('followup.mjs check fails; fix the draft before posting');
  const doc = readJSON(path.join(run, 'evidence', 'followup.json'));
  if (!doc) reasons.push('no evidence/followup.json; run followup.mjs gather first');
  else if (!doc.same_head) reasons.push('the head moved since your review: a follow-up is never posted over new code; run a full review');
  if (s.verdict === 'FULL REVIEW') reasons.push('the follow-up escalates to a full review: run one; the follow-up itself is not posted');
  else if (s.verdict !== 'APPROVE' && s.verdict !== 'COMMENT') reasons.push(`no verdict to post (${s.verdict ?? 'none'})`);
  const policy = parsePolicy(readText(path.join(root, 'review-policy.md')));
  const author = doc?.author ?? null;
  const viewer = s.viewer ?? doc?.viewer ?? null;
  const own = Boolean(author && viewer && author === viewer);
  if (!policy) reasons.push(`no posting policy at ${path.join(root, 'review-policy.md')}; nothing is posted without one`);
  else if (author && policy.discuss_only.some((p) => glob(p, author))) reasons.push(`${author} is discuss-only in the policy: present the review, never post it`);
  const body = readText(path.join(run, 'work', 'post.md'))?.trim();
  if (!body) reasons.push('no work/post.md: the body is written before staging');
  if (reasons.length) return { ok: false, reasons };
  return {
    ok: true,
    payload: {
      repo: s.repo, pr: Number(s.pr), head: s.head, author, own_pr: own, stage_only: own && policy.own !== 'send',
      followup: true,
      event: 'COMMENT', capped: s.verdict === 'APPROVE' ? FOLLOWUP_CAP : null,
      approved_over_failing: null, render: null, auto_merge: null, new_activity: [], objections: null,
      // Your last review: every other person's review since it must be named, as send checks.
      since: s.since ?? doc.since ?? null,
      staged_at: new Date().toISOString(),
      viewer,
      ...outgoing(policy, { body: withPrefix(policy.prefix, body), comments: [] }),
    },
  };
}

function defaultAutoMerge(repo, pr, noteRest = () => {}) {
  const r = gh(['pr', 'view', String(pr), '-R', repo, '--json', 'autoMergeRequest']);
  const v = r.status === 0 ? readJSONText(r.stdout) : undefined;
  if (v) return Boolean(v.autoMergeRequest);
  // `gh pr view` reads GraphQL; pulls/{n} carries auto_merge too
  const why = lastErr(r);
  try {
    const out = Boolean(readPull(gh, repo, pr).auto_merge);
    noteRest(why);
    return out;
  } catch (e) {
    noteRest(`${why}; over REST: ${e.message}`);
    return null;
  }
}

/** gh's own last line of complaint, never a bare "exit null". */
const lastErr = (r) => String(r?.stderr ?? '').trim().split('\n').pop() || (r?.status === null || r?.status === undefined ? 'gh did not run' : `exit ${r.status}`);

const RENDER_TIMEOUT_MS = 30_000;
function defaultRender(command, input) {
  const r = spawnSync('sh', ['-c', command], { encoding: 'utf8', input, timeout: RENDER_TIMEOUT_MS });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', timedOut: r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM' };
}

function defaultCheck(run) {
  return spawnSync('node', [path.join(here, 'check.mjs'), run], { encoding: 'utf8' }).status === 0;
}

const gh = (args, input) => runGh(args, { input });

const DOWNGRADE_NOTE = {
  APPROVE: '**Approval waits on required checks** (posted as a comment).',
  REQUEST_CHANGES: '**Changes requested** (posted as a comment).',
};

/** body with note as its first paragraph, after the policy prefix when the body starts with it. */
function withNote(prefix, body, note) {
  const text = String(body ?? '');
  if (prefix && text.startsWith(prefix)) return `${prefix}${note}\n\n${text.slice(prefix.length).replace(/^\s+/, '')}`;
  return `${note}\n\n${text}`;
}

/**
 * The live PR's checks as {name, state}, from `gh pr view --json
 * statusCheckRollup`: a check run (name, conclusion once complete, else its
 * status) or a commit status (context, state). null when GitHub gave none.
 *
 * The rollup lists every run at the head, so a check re-run after a failure
 * appears twice. Only the latest run of each check decides, as in
 * `gh pr checks` (which stage reads): one per workflow and name, the latest
 * by when it completed (else started), a later entry winning a tie. Reading
 * the earlier failed run refused an approval over a check that had passed.
 */
export function rollupChecks(rollup) {
  if (!Array.isArray(rollup)) return null;
  const latest = new Map();
  const when = (c) => Date.parse(c?.completedAt || c?.startedAt || '') || 0;
  rollup.forEach((c) => {
    const name = c?.name ?? c?.context ?? '?';
    const key = `${c?.workflowName ?? ''}\u0000${name}`;
    const prev = latest.get(key);
    if (!prev || when(c) >= when(prev.c)) latest.set(key, { c, name });
  });
  return [...latest.values()].map(({ c, name }) => ({ name, state: c?.conclusion || c?.state || c?.status || '' }));
}

/**
 * Posts a staged payload if the live PR is still open at head. Every fallback
 * taken on the way is recorded in $HUD_ROOT/fallbacks.jsonl (fallbacks.mjs):
 * the gate's downgrade or hold, the policy's REQUEST_CHANGES downgrade, and
 * one rest_recheck for a send whose reads went over REST. A record that
 * cannot be written changes nothing here.
 */
export function send(run, head, opts = {}) {
  const root = opts.root ?? (process.env.HUD_ROOT || path.join(os.homedir(), 'hud'));
  const notes = [];
  const result = sendOnce(run, head, { ...opts, root }, (n) => notes.push(n));
  const rest = notes.filter((n) => n.kind === 'rest_recheck');
  for (const n of notes.filter((x) => x.kind !== 'rest_recheck')) recordFallback(n, { root });
  if (rest.length) recordFallback({ ...rest[0], from: 'GraphQL', to: 'REST', reason: rest.map((n) => `${n.from}: ${n.reason}`).join('; ') }, { root });
  return result;
}

function sendOnce(run, head, { root, runGh = gh, record, gate: gateOpts = {} }, fallback) {
  const payload = readJSON(path.join(run, 'work', 'post.payload.json'));
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  const reasons = [];
  if (!payload) return { ok: false, reasons: ['nothing staged: run `post.mjs <run> stage` first'] };
  // Read from the run as well as the payload, so an edited payload cannot
  // turn a follow-up into an approval.
  const followup = s.mode === 'followup' || payload.followup === true;
  record ??= followup ? recordFollowup : defaultRecord;
  if (followup && payload.event !== 'COMMENT') reasons.push(`a follow-up is posted only as a COMMENT, not ${payload.event}; stage it again`);
  if (!head || head !== payload.head) reasons.push(`the staged review is for ${payload.head}, not ${head || '(no head given)'}`);
  if (s.posted) reasons.push(`the run was already posted: ${s.posted.url ?? 'see state.json'}`);
  if (payload.stage_only) reasons.push('the operator\'s own PR: staged, not posted');
  // The policy as it is now, not as it was when this was staged.
  const policy = parsePolicy(readText(path.join(root, 'review-policy.md')));
  const author = payload.author ?? readJSON(path.join(run, 'evidence', 'pr', 'context.json'))?.pr?.author ?? null;
  const viewer = payload.viewer ?? s.viewer;
  if (!policy) reasons.push(`no posting policy at ${path.join(root, 'review-policy.md')}; nothing is posted without one`);
  else {
    if (author && policy.discuss_only.some((p) => glob(p, author))) reasons.push(`${author} is discuss-only in the policy: present the review, never post it`);
    if (!payload.stage_only && author && viewer && author === viewer && policy.own !== 'send') reasons.push('the operator\'s own PR: staged, not posted');
  }
  if (reasons.length) return { ok: false, reasons };
  const live = runGh(['pr', 'view', String(payload.pr), '-R', payload.repo, '--json', 'state,isDraft,headRefOid,autoMergeRequest,reviews,statusCheckRollup']);
  let now = live.status === 0 ? readJSONText(live.stdout) : undefined;
  const fb = { pr: `${payload.repo}#${payload.pr}`, head: payload.head };
  if (!now && live.status !== 0) {
    // `gh pr view` reads GraphQL, whose budget is spent apart from REST's:
    // read the same fields over REST (rest-fallback.mjs), in the same shape.
    fallback({ ...fb, kind: 'rest_recheck', from: 'the live PR (gh pr view)', reason: lastErr(live), changed_outcome: false });
    try {
      now = restLivePr(runGh, payload.repo, payload.pr);
    } catch (e) {
      if (!(e instanceof RestError)) throw e;
      return { ok: false, reasons: [`could not read the live PR: ${live.stderr.trim().split('\n').pop() || 'gh failed'}; over REST: ${e.message}`] };
    }
  }
  if (!now) return { ok: false, reasons: [`could not read the live PR: ${live.stderr.trim().split('\n').pop() || 'gh failed'}`] };
  if (now.state !== 'OPEN') reasons.push(`the PR is ${String(now.state).toLowerCase()}`);
  if (now.headRefOid !== payload.head) reasons.push(`the head moved to ${now.headRefOid}; re-review`);
  // A draft is not asking to be merged yet: nothing approves one.
  if (payload.event === 'APPROVE' && now.isDraft === true) reasons.push('the PR is a draft: nothing approves a draft; send once it is marked ready for review');
  // Posted by hand since staging (the web UI, gh api): a second review at the
  // same head would duplicate it. Record it instead, so the run shows posted.
  // A follow-up answers the review you already posted at this head, so only
  // a review of yours after that one (the follow-up's `since`) is a duplicate.
  // Without a `since`, the strict rule: any review of yours at this head.
  const atHead = followup && payload.since ? (Array.isArray(now.reviews) ? now.reviews : []).filter((r) => String(r?.submittedAt ?? r?.submitted_at ?? '') > payload.since) : now.reviews;
  const mine = postedAtHead(atHead, payload.viewer ?? s.viewer, payload.head);
  if (mine) {
    // `gh pr view` carries no review url; the PR's page is the link then.
    const url = mine.url ?? `https://github.com/${payload.repo}/pull/${payload.pr}`;
    record(run, url, mine.state);
    return { ok: false, reasons: [`you already posted ${mine.state} at this head: ${url}; recorded it on the run, nothing sent`] };
  }
  if (payload.approved_over_failing && now.autoMergeRequest !== null) reasons.push('auto-merge is on now (or unreadable), and this approval was staged over failing checks; stage again');
  // A check failing now that the staged approval did not weigh: stage would
  // cap the approval at COMMENT, or, with auto-merge off under
  // cap_if_automerge, name the check in the body. Either way, not this payload.
  if (payload.event === 'APPROVE') {
    const checks = rollupChecks(now.statusCheckRollup);
    const gated = process.env.FRESHNESS_REVIEW_GATED ? new RegExp(process.env.FRESHNESS_REVIEW_GATED, 'i') : REVIEW_GATED;
    const weighed = new Set(Array.isArray(payload.approved_over_failing) ? payload.approved_over_failing : []);
    const unweighed = checks ? classifyChecks(checks, gated).failing.filter((c) => !weighed.has(c)) : [];
    if (unweighed.length) reasons.push(`${unweighed.length === 1 ? 'a check is' : 'checks are'} failing now that the staged approval did not weigh (${unweighed.join(', ')}); stage again`);
  }
  const humans = (Array.isArray(now.reviews) ? now.reviews : []).filter((r) => r?.author?.login && r.author.login !== viewer && !isBotLogin(r.author.login));
  // A review that landed after staging was seen by no one who okayed this post.
  const late = new Set(payload.staged_at ? humans.filter((r) => r.submittedAt > payload.staged_at).map((r) => r.author.login) : []);
  for (const who of late) reasons.push(`${who} reviewed after this was staged; stage again and weigh it`);
  // One since the run read the PR must be named in the body, as stage requires;
  // a payload staged from an older freshness look may not have seen it.
  if (payload.since) {
    const unnamed = new Set(humans.filter((r) => r.submittedAt > payload.since && !late.has(r.author.login) && !String(payload.body ?? '').includes(r.author.login)).map((r) => r.author.login));
    for (const who of unnamed) reasons.push(`${who} reviewed since the review, and the staged body does not name them; stage again and weigh it`);
  }
  // Another reviewer's standing objection, read from the live PR: a
  // changes-requested that landed after staging, or one the body names only
  // loosely, is caught here by the same rule stage applies. Threads come from
  // GraphQL (gh pr view has no resolved state); unreadable, no approval.
  if (payload.event === 'APPROVE') {
    const t = runGh(['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-F', `o=${payload.repo.split('/')[0]}`, '-F', `r=${payload.repo.split('/')[1]}`, '-F', `n=${payload.pr}`]);
    let threads = t.status === 0 ? fromLiveThreads(readJSONText(t.stdout)) : { error: t.stderr.trim().split('\n').pop() || 'gh failed' };
    if (t.status !== 0) {
      fallback({ ...fb, kind: 'rest_recheck', from: 'review threads (GraphQL)', reason: lastErr(t), changed_outcome: false });
      // Over REST, every thread's resolved state is unknown: one another
      // person started refuses the approval (objections.mjs thread_unknown);
      // the rest decide as the GraphQL read would.
      try {
        threads = { threads: restLiveThreads(runGh, payload.repo, payload.pr) };
      } catch (e) {
        if (!(e instanceof RestError)) throw e;
        threads = { error: `${threads.error}; over REST: ${e.message}` };
      }
    }
    if (threads.error) reasons.push(`could not read review threads (${threads.error}); not approving blind`);
    else {
      const objections = standingObjections({ reviews: fromLiveReviews(now.reviews), threads: threads.threads, viewer, author, head: payload.head });
      const prefix = policy?.prefix ?? '';
      const body = String(payload.body ?? '');
      reasons.push(...refusals(settledIn(prefix && body.startsWith(prefix) ? body.slice(prefix.length) : body, objections, { settlesChangesRequested: policy?.settles_overrides_changes_requested === true }).unsettled));
    }
  }
  if (reasons.length) return { ok: false, reasons };
  // The approval gate (approve-gate.mjs), last, so nothing refused above is
  // waited on: an APPROVE waits for the policy's checks at the live head (the
  // one just read, which is the staged head) and, if they do not settle it,
  // goes out as a COMMENT with the same body and findings, the reason
  // recorded. Never a refusal, never REQUEST_CHANGES.
  let event = payload.event;
  let gate;
  if (event === 'APPROVE' && gateConfigured(policy)) {
    gate = approvalGate(policy, { runGh, repo: payload.repo, head: now.headRefOid, ...gateOpts });
    // The wait can be minutes: before approving, ask again over REST whether
    // the head is still the one staged. Moved or unreadable, a COMMENT.
    if (gate.approve) {
      try {
        const sha = readPull(runGh, payload.repo, payload.pr).head?.sha;
        if (sha !== payload.head) gate = { ...gate, approve: false, reason: `head moved during gate wait (${payload.head} -> ${sha ?? 'unknown'})` };
      } catch (e) {
        if (!(e instanceof RestError)) throw e;
        gate = { ...gate, approve: false, unreadable: true, reason: `could not re-read the head after the gate: ${e.message}` };
      }
    }
    // A read that failed says nothing about the checks: hold the post rather
    // than downgrade it. Nothing goes out, the run stays rendered, and the next
    // send tries again.
    if (gate.unreadable) {
      try { fs.writeFileSync(path.join(run, 'work', 'post.gate.json'), `${JSON.stringify({ ...gate, event: 'held' }, null, 2)}\n`); } catch { /* the result still carries it */ }
      fallback({ ...fb, kind: 'gate_held', from: 'APPROVE', to: 'held (nothing posted)', reason: gate.reason, changed_outcome: true });
      return { ok: false, held: true, reasons: [`held, not posted: ${gate.reason}`], gate };
    }
    if (!gate.approve) event = 'COMMENT';
    try { fs.writeFileSync(path.join(run, 'work', 'post.gate.json'), `${JSON.stringify({ ...gate, event }, null, 2)}\n`); } catch { /* the result still carries it */ }
  }
  // request_changes: comment posts a REQUEST_CHANGES as a COMMENT, as the
  // policy says now; one staged as a COMMENT under it carries its reason.
  const warnings = policy?.request_changes_warning ? [policy.request_changes_warning] : [];
  let downgraded = payload.downgraded ?? null;
  if (rcEvent(policy, event) !== event) { event = 'COMMENT'; downgraded = RC_DOWNGRADE; }
  if (downgraded) {
    try { fs.writeFileSync(path.join(run, 'work', 'post.policy.json'), `${JSON.stringify({ from: 'REQUEST_CHANGES', event, reason: downgraded, warnings }, null, 2)}\n`); } catch { /* the result still carries it */ }
  }
  const extra = { ...(gate ? { gate } : {}), ...(downgraded ? { downgraded } : {}), ...(warnings.length ? { warnings } : {}) };
  // A downgraded verdict says so where the author reads first, so a COMMENT
  // never reads as the approval (or change request) its body was written as.
  // The note is generic on purpose: the reason, with its check names and
  // errors, stays in the run's files.
  const note = gate && !gate.approve ? DOWNGRADE_NOTE.APPROVE : downgraded ? DOWNGRADE_NOTE.REQUEST_CHANGES : null;
  const body = note ? withNote(policy?.prefix ?? '', payload.body, note) : payload.body;
  const r = runGh(['api', `repos/${payload.repo}/pulls/${payload.pr}/reviews`, '--input', '-'], JSON.stringify(outgoing(policy, { commit_id: payload.head, event, body, comments: payload.comments })));
  const out = r.status === 0 ? readJSONText(r.stdout) : undefined;
  if (!out?.html_url) return { ok: false, reasons: [`GitHub refused the review: ${r.stderr.trim().split('\n').pop() || r.stdout.trim().slice(0, 200)}`], ...extra };
  // What went out differs from what was staged: recorded once it is out.
  if (gate && !gate.approve) fallback({ ...fb, kind: 'gate_downgrade', from: 'APPROVE', to: 'COMMENT', reason: gate.reason, changed_outcome: true });
  if (downgraded) fallback({ ...fb, kind: 'request_changes_downgrade', from: 'REQUEST_CHANGES', to: 'COMMENT', reason: downgraded, changed_outcome: true });
  record(run, out.html_url, out.state);
  return { ok: true, url: out.html_url, state: out.state, ...extra };
}

const readJSONText = (t) => { try { return JSON.parse(t); } catch { return undefined; } };

/**
 * A posted follow-up, written into its own state.json: a follow-up directory
 * is not a /review run, so state.mjs's phase machine is not its record.
 * `phase: posted` is what followup.mjs still-waiting reads as handled.
 */
export function recordFollowup(run, url, state) {
  const file = path.join(run, 'state.json');
  const s = readJSON(file) ?? {};
  fs.writeFileSync(file, `${JSON.stringify({ ...s, phase: 'posted', posted: { url, state, at: new Date().toISOString() } }, null, 2)}\n`);
}

function defaultRecord(run, url, state) {
  spawnSync('node', [path.join(here, 'state.mjs'), run, 'posted', `url=${url}`, `state=${state}`], { stdio: 'inherit' });
}

function main(argv) {
  if (argv[0] === 'mark') {
    // A body posted outside stage/send (an --engage reply through `gh api`):
    // stdin in, the same text with the policy's bot_marker out.
    const text = fs.readFileSync(0, 'utf8');
    const policy = parsePolicy(readText(path.join(process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), 'review-policy.md')));
    const marked = outgoing(policy, { body: text }).body;
    process.stdout.write(marked === text ? text : `${marked}\n`);
    return 0;
  }
  const [run, verb, head] = argv;
  if (!run || !['stage', 'send'].includes(verb)) {
    console.error('usage: post.mjs <run> stage | post.mjs <run> send <head> | post.mjs mark < body');
    return 2;
  }
  const r = verb === 'stage' ? stage(run) : send(run, head);
  if (!r.ok) {
    if (r.held) console.error(`gate: held, nothing posted; the run stays rendered, send again later: ${r.gate.reason}`);
    else if (r.gate) console.error(`gate: ${r.gate.approve ? 'passed' : `APPROVE would post as COMMENT: ${r.gate.reason}`}`);
    for (const why of r.reasons) console.error(`refused: ${why}`);
    return 1;
  }
  if (verb === 'stage') {
    fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), `${JSON.stringify(r.payload, null, 2)}\n`);
    const p = r.payload;
    const over = p.approved_over_failing ? ` (failing checks, auto-merge off: ${p.approved_over_failing.join(', ')})` : '';
    if (p.render) console.log(`render: ${p.render.status}${p.render.restored ? ` (${p.render.restored} dropped item(s) added back)` : ''}`);
    const policy = parsePolicy(readText(path.join(process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), 'review-policy.md')));
    if (p.event === 'APPROVE' && gateConfigured(policy)) console.log(`gate: send waits up to ${policy.approve_gate_wait_min} min for ${[...policy.approve_gate_check, ...policy.approve_gate_block_checks].join(', ')} at the head, and posts a COMMENT if they do not clear it`);
    if (policy?.request_changes_warning) console.error(`warning: ${policy.request_changes_warning}`);
    if (p.downgraded) console.log(`REQUEST_CHANGES will post as COMMENT: ${p.downgraded}`);
    console.log(`${p.repo}#${p.pr} at ${p.head}: ${p.event}${p.capped ? ` (${p.capped})` : ''}${over}, ${p.comments.length} inline comment(s)${p.stage_only ? ', stage only (own PR)' : ''}`);
    console.log('---');
    console.log(p.body);
    for (const c of p.comments) console.log(`--- ${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}\n${c.body}`);
    return 0;
  }
  for (const w of r.warnings ?? []) console.error(`warning: ${w}`);
  if (r.downgraded) console.log(`REQUEST_CHANGES posted as COMMENT: ${r.downgraded}`);
  if (r.gate) console.log(r.gate.approve ? `gate: passed at ${r.gate.head}` : `gate: APPROVE posted as COMMENT: ${r.gate.reason}`);
  console.log(`posted ${r.state}: ${r.url}`);
  return 0;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
