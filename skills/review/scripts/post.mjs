#!/usr/bin/env node
// post.mjs — phase 7's mechanics, with no model in them. A run's review
// reaches the PR only through here, so every rule about what may be posted
// lives in one place and the writer of the body never holds the credential.
//
//   post.mjs <run> stage          check the run, build the exact payload,
//                                 write work/post.payload.json, print it
//   post.mjs <run> send <head>    post the staged payload, if the live PR is
//                                 still open at <head>; record it in state.json
//   post.mjs <run> settles        print the Settles lines work/settlements.json
//                                 generates, for work/post.md to carry verbatim
//   post.mjs reply <owner/repo#N> <comment-id> < body
//                                 an --engage reply to a review comment's
//                                 thread, marked, with the posting token
//   post.mjs mark < body          the body with the policy's bot_marker
//
// What the model still writes is the body, work/post.md: the summary's
// TL;DR, verdict and next steps in the policy's shape, with any new activity
// on the PR already weighed; and its judgments, in files: the findings, and
// the settlement records. Everything here computes what follows from them
// (post-gates.mjs) and refuses a mismatch; none of it is a judgement.
//
// stage refuses, naming every reason, when:
//   - the run has not rendered, or was a --fast first look (PRELIMINARY), or
//     a replay pinned to an earlier head (--at), or
//     a prior-only check (notify-only by design);
//   - the run was already posted;
//   - check.mjs fails;
//   - work/freshness.json is missing, or says the PR closed or the head moved;
//   - there is no posting policy, or the PR's author is discuss-only in it;
//   - work/post.md is missing or empty, or states a verdict on its
//     **Verdict** line (verdict.mjs parseVerdict) other than the run's;
//   - the verdict, recomputed, is not the run's (post-gates.mjs
//     verdictRefusals): work/verdict.json missing, disagreeing with
//     state.json, or stale (its inputs_digest is not the digest of
//     findings.json and the PR context now); or expectedVerdict over the
//     newest PR read (the recheck's context when there is one, else the
//     run's) gives another verdict. An APPROVE the findings allow but an
//     objection holds is left to the objection refusals below;
//   - a finding that would post has a thread on its lines that the snapshot
//     did not hold (postable.mjs reclassify), and the finding neither names
//     it in raised_in nor lists it in not_raised_in: the reviewer re-triages;
//   - a person (not a bot) reviewed or opened a thread since the run read the
//     PR, and the body does not name them (logins.mjs: bounded, any case),
//     checked on work/post.md and again on the final, rendered body: the
//     operator okayed the review they saw, so what came in after goes back
//     to them and into the body;
//   - work/settlements.json does not validate (objections.mjs
//     validateSettlements: each record's evidence must exist in the run's
//     evidence index and belong to that objection), or the body's Settles
//     lines are not exactly the ones the records generate (checkSettleLines),
//     whatever the verdict: the lines are public;
//   - the verdict is APPROVE and another person (not the operator, not the
//     author, not a bot) holds a standing objection no valid settlement
//     record settles: their latest review that took a position is
//     CHANGES_REQUESTED (at any head; COMMENTED does not clear it), or a
//     thread they started is unresolved and not outdated. Each objection
//     needs its own record; a changes-requested is gone over only when the
//     policy sets `settles_overrides_changes_requested: true`; one refusal
//     per login otherwise. Read from the recheck's PR context when there is
//     one, else the run's; unreadable threads refuse the approval too.
//     Skipped when a failed check caps the approval at COMMENT anyway. See
//     scripts/objections.mjs;
//   - the final body or an inline comment carries what stays in the run: a
//     reviewer-only finding's title, a claim id, a ledger row, a run file's
//     name or an internal heading (post-gates.mjs publicLeaks).
// The event is the run's verdict, capped at COMMENT when freshness saw a
// failed check, unless the policy says `failed_checks: cap_if_automerge` and
// auto-merge is off on the PR: then nothing merges on the approval alone, the
// approval stands, and the body names the failing checks (post-gates.mjs
// failedCheckDecision). A COMMENT made from an approval this way opens, after
// the prefix, with `**Approval withheld: a check failed at this commit**`.
// Each posted finding becomes an inline comment on its first
// line when that line is in the diff, and a bullet in the body otherwise:
// GitHub refuses a review whose comment sits off the diff.
//
// A follow-up directory (state.json mode `followup`, from followup.mjs) is
// staged by its own rules: followup.mjs check instead of check.mjs, refused
// for FULL REVIEW (recorded, or the draft's as check reads it now), a draft
// whose verdict changed since finish, or a moved head, and always a COMMENT
// with no inline comments (an APPROVE verdict is posted as a comment that
// opens with `**Approval withheld: a follow-up never approves**`). send runs
// followup.mjs check again with the same refusals, lets it through over the
// operator's own review at this head, the one it follows up, and records it
// in the follow-up's state.json.
//
// send refuses any APPROVE while the live PR is a draft.
//
// A run counts as posted only by its own record (state.json `posted`, which
// send writes after it posts) or by an operator review at its head submitted
// at or after the run started (`started`): a hand-post of this run, which
// send records instead of duplicating. An earlier review at the same head
// answered an earlier run and never marks a later one posted. A run with no
// readable start refuses to send over any review of yours at its head, and
// records nothing (posted-at-head.mjs postedForRun).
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
// or the operator's own PR under `own: stage`; the verdict recomputed from
// the run's files (as stage does), and the payload's inputs_digest and event
// against the run's; the staged body's Settles lines against the records,
// and its content against the public-content gate; a person who reviewed
// since the run read the PR, or one the payload's new activity lists, whom
// the staged body does not name; and, for an approval, the failed-check
// decision made again with the policy as it is now and auto-merge as the
// live PR reads, a check failing now that the payload did not weigh (stage
// would cap it, or name it with auto-merge off), and another person's
// standing objection on the live PR (its reviews, and its review threads
// over GraphQL) that no settlement record settles, so a changes-requested
// that landed after staging is caught. The live read carries each thread's
// first comment only, so records are validated against the staged run's
// evidence index and matched to live objections by objectionId (a live
// changes-requested read without a url is the staged one by the same login
// submitted at the same moment); a record whose objection no longer stands
// is set aside. Threads that cannot be read refuse an approval, never a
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
//                                # true: a settlement record lets an APPROVE
//                                # go over that person's standing
//                                # CHANGES_REQUESTED review. false (default):
//                                # records settle open threads only, and the
//                                # approval is refused until they re-review or
//                                # their review is dismissed
//   bot_marker: "<!-- example-bot: bot=octo-cat v=1 -->"
//                                # optional: the last line of every posted
//                                # body (review, inline comments, follow-ups,
//                                # and --engage replies through `post.mjs reply`),
//                                # added once; unset, bodies are unchanged
//   approve_gate_check: [Example gate]
//                                # optional: names or globs; an APPROVE waits
//                                # until a matching check run on the head has
//                                # completed (approve-gate.mjs); none by
//                                # the deadline does not hold it
//   approve_gate_wait_min: 10    # how long send waits for them (minutes)
//   approve_gate_pending_max_min: 240
//                                # how long `send --background` (the post
//                                # job, which holds no slot) waits for checks
//                                # still pending; looks back off to every 2 min
//   approve_gate_skip_title: "Approved at {head}"
//                                # a gated run with this output.title (with
//                                # {head} filled in) means approved already
//   approve_gate_block_checks: ["security/*"]
//                                # a matching run that is not success holds
//                                # the approval back (still pending, it waits);
//                                # with a findings author set, only while that
//                                # author has an open blocking finding for it
//   approve_gate_findings_author: "octo-reviewer[bot]"
//   approve_gate_findings_heading: ^\*\*(?<check>[^*]+)\*\* · (?<severity>\w+)
//                                # taken whole (no trailing comment)
//   approve_gate_findings_severities: [high, medium]
//   approve_gate_findings_preexisting: pre-?existing
//   request_changes: allow       # comment: a REQUEST_CHANGES verdict is posted
//                                # as a COMMENT (same body and findings); any
//                                # other value is treated as comment, warned
//   ---
//
// The approval gate never refuses and never blocks: when it holds an APPROVE
// back (a required check failing; approved already at the head; a block check
// failed, or not success with an open finding when a findings author is set;
// or the head moved off the staged one during the wait, re-read over REST),
// send posts the same body and findings as a COMMENT led by the gate's lead
// line, which names the check, prints `gate: ...` and writes the reason to
// work/post.gate.json. Only a failing check caps the verdict: a check still
// pending at the deadline holds the post instead (nothing goes out, the run
// stays rendered, send again later), as does a read that fails. Globs: `*` stays within a `/` segment,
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
import { postedAtHead, postedForRun } from './posted-at-head.mjs';
import { classify, lineRange, runEvidenceIndex } from './postable.mjs';
import { isBot, isBotLogin } from './bots.mjs';
import { checkSettleLines, fromContext, fromLiveReviews, fromLiveThreads, readSettlements, refusals, settlementLines, standingObjections, THREADS_QUERY, validateSettlements } from './objections.mjs';
import { parseVerdict, VERDICTS } from './verdict.mjs';
import { mentions, missingMentions } from './logins.mjs';
import { contexts, failedCheckDecision, knownClaimIds, lineRefusals, NOTES, objectionsIn, recheckRefusals, recordsForLive, reviewLeaks, settleRefusals, verdictRefusals, withNote, withStagedIds } from './post-gates.mjs';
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
  const policy = { prefix: '', discuss_only: [], own: 'stage', failed_checks: 'cap', render: null, settles_overrides_changes_requested: false, bot_marker: '', approve_gate_check: [], approve_gate_wait_min: 10, approve_gate_pending_max_min: 240, approve_gate_skip_title: '', approve_gate_block_checks: [], approve_gate_findings_author: '', approve_gate_findings_heading: '', approve_gate_findings_severities: ['high', 'medium'], approve_gate_findings_preexisting: '', request_changes: 'allow' };
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return policy;
  for (const line of fm[1].split('\n')) {
    // bot_marker is taken whole: an HTML-comment marker holds no YAML comment.
    const bm = line.match(/^bot_marker:\s*(.*?)\s*$/);
    if (bm) { policy.bot_marker = bm[1].replace(/^(["'])(.*)\1$/, '$2'); continue; }
    // The findings regexes are taken whole too: a regex may hold a `#`.
    const rx = line.match(/^(approve_gate_findings_heading|approve_gate_findings_preexisting):\s*(.*?)\s*$/);
    if (rx) { policy[rx[1]] = rx[2].replace(/^(["'])(.*)\1$/, '$2'); continue; }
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
    else if (key === 'approve_gate_findings_author') policy.approve_gate_findings_author = unquote(raw);
    else if (key === 'approve_gate_findings_severities') { const v = names(raw).map((x) => x.toLowerCase()); if (v.length) policy.approve_gate_findings_severities = v; }
    else if (key === 'request_changes') {
      // allow (default) or comment; anything else fails closed to comment.
      const v = unquote(raw).toLowerCase();
      if (REQUEST_CHANGES.includes(v)) policy.request_changes = v;
      else { policy.request_changes = 'comment'; policy.request_changes_warning = `policy request_changes: ${unquote(raw)} is not allow or comment; treated as comment`; }
    }
    else if (key === 'approve_gate_wait_min' || key === 'approve_gate_pending_max_min') {
      const n = Number(unquote(raw));
      if (unquote(raw) !== '' && Number.isFinite(n) && n >= 0) policy[key] = n;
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
// The verdicts a review posts: verdict.mjs's vocabulary, less PRELIMINARY (never posted).
const EVENTS = new Set(VERDICTS.filter((v) => v !== 'PRELIMINARY'));

/**
 * The payload for a run, or the reasons it may not be posted.
 * @returns {{ok: true, payload: object} | {ok: false, reasons: string[]}}
 */
export function stage(run, { root = process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), runCheck, autoMerge = defaultAutoMerge, runRender = defaultRender } = {}) {
  const reasons = [];
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  if (s.mode === 'followup') return stageFollowup(run, s, { root, runCheck: runCheck ?? followupCheck });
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
  const prefix = policy?.prefix ?? '';
  const unprefixed = (b) => (prefix && String(b).startsWith(prefix) ? String(b).slice(prefix.length) : String(b));

  // What another person reviewed or asked since the run read the PR. The
  // operator okayed the review they saw, so the body must show this was
  // weighed: it names each such reviewer (logins.mjs: bounded, any case, so
  // @annette does not name ann). Plain PR comments and bots do not count;
  // they rarely change a verdict and would make every post a roll call.
  const newActivity = (fresh?.activity ?? []).filter((a) => (a.kind === 'review' || a.kind === 'thread') && !isBot(a));
  const required = [...new Set(newActivity.map((a) => a.author).filter(Boolean))];
  if (body) {
    const by = new Map();
    for (const a of newActivity) by.set(a.author, (by.get(a.author) ?? 0) + 1);
    for (const who of missingMentions(body, required, { at: false })) {
      reasons.push(`${who} posted ${by.get(who)} item(s) since the review, and work/post.md does not name them; show them to the operator, then weigh them in the body`);
    }
  }

  const verdict = EVENTS.has(s.verdict) ? s.verdict : undefined;
  if (!verdict && s.verdict !== 'PRELIMINARY') reasons.push(`no verdict to post (${s.verdict ?? 'none'})`);
  // A body whose own verdict line says something else (verdict.mjs's parser).
  const said = body ? parseVerdict(body) : null;
  if (verdict && said && said !== verdict) reasons.push(`work/post.md states ${said} on its **Verdict** line, but the run's verdict is ${verdict}; the body is written for the verdict, never the other way round`);

  // The verdict, recomputed: verdict.json present, current and agreeing with
  // state.json, and the one the findings give over the newest PR read.
  const settlesChangesRequested = policy?.settles_overrides_changes_requested === true;
  const { settlements, error: settleError } = readSettlements(run);
  if (settleError) reasons.push(settleError);
  const index = runEvidenceIndex(run);
  const { recheck: recheckContext } = contexts(run);
  const ctx = recheckContext ?? context;
  const findings = readJSON(path.join(run, 'work', 'findings.json'));
  let inputsDigest = null;
  if (verdict && s.mode !== 'prior-only' && s.mode !== 'fast') {
    const v = verdictRefusals(run, { state: s, settlements, index, settlesChangesRequested });
    reasons.push(...v.reasons);
    inputsDigest = v.inputs_digest;
  }
  // A thread opened on a finding's lines after the snapshot: the reviewer
  // decides whether it raises the same point; nothing posts it silently.
  reasons.push(...recheckRefusals(findings, context, recheckContext));

  // Settlement records: validated against the standing objections and the
  // evidence index whatever the verdict, since the lines they generate are
  // public; and the body's Settles lines exactly the generated ones.
  const standing = objectionsIn(ctx, { viewer: s.viewer ?? null, head: s.head ?? null });
  const settled = settleRefusals({ body: body ?? null, where: 'work/post.md', settlements, objections: standing, index, settlesChangesRequested });
  reasons.push(...settled.reasons);

  // Another reviewer's standing objection: an approval goes over it only by
  // a valid settlement record. The recheck's context is the newer read of
  // the PR when there is one. A cap that will turn this approval into a
  // COMMENT whatever happens makes the question moot.
  const surelyCapped = fresh?.verdict_cap === 'COMMENT' && policy?.failed_checks === 'cap';
  let objections = null;
  if (verdict === 'APPROVE' && !surelyCapped) {
    if (!ctx) reasons.push('no PR context to check other reviewers\' objections against; not approving blind');
    else {
      if (!fromContext(ctx).threadsKnown) reasons.push(`could not read review threads (${ctx.threads?.status ?? 'missing'}); not approving blind`);
      objections = standing;
      reasons.push(...refusals(settled.unsettled, { records: true }));
    }
  }
  if (reasons.length) return { ok: false, reasons };

  const failing = Array.isArray(fresh.checks?.failing) ? fresh.checks.failing : [];
  const failed = fresh.verdict_cap === 'COMMENT';
  // Asked only when it decides something. Unknown counts as on: the cap is
  // the safe side, and send asks again before posting.
  const prRef = `${s.repo}#${s.pr}`;
  const auto = failed && verdict === 'APPROVE' && policy.failed_checks === 'cap_if_automerge' ? autoMerge(s.repo, s.pr, (why) => recordFallback({ kind: 'rest_recheck', pr: prRef, head: s.head, from: 'GraphQL (gh pr view autoMergeRequest)', to: 'REST', reason: why, changed_outcome: false }, { root })) : undefined;
  const decision = failedCheckDecision({ verdict, failed, policy, autoMerge: auto });
  const overFailing = decision.overFailing;
  const capEvent = decision.event;
  const event = rcEvent(policy, capEvent);
  const downgraded = event !== capEvent ? { downgraded: RC_DOWNGRADE } : {};
  const lines = diffLines(readText(path.join(run, 'evidence', 'git', 'diff.patch')));
  const texts = readJSON(path.join(run, 'work', 'post.comments.json')) ?? {};
  // Classified as the verdict was: against the newest read of the PR.
  const classified = Array.isArray(findings) ? classify(findings, ctx) : [];
  const posted = classified.filter((f) => f.disposition === 'post');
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
      // A generated Settles line the render lost.
      const lostSettles = checkSettleLines(unprefixed(out), settlements).missing;
      finalBody = [out, ...(dropped.length ? ['', ...dropped] : []), ...(unnamedNow.length ? ['', checksSentence] : []), ...(lostSettles.length ? ['', ...lostSettles] : [])].join('\n');
      render = { command: policy.render, status: 'rendered', restored: dropped.length + (unnamedNow.length ? 1 : 0) + lostSettles.length };
    } else {
      const why = r.timedOut ? 'timed out' : r.status !== 0 ? `exit ${r.status}${r.stderr ? `: ${String(r.stderr).trim().split('\n').pop()}` : ''}` : 'empty output';
      render = { command: policy.render, status: `fell back to the plain body: ${why}` };
      recordFallback({ kind: 'render_fallback', pr: prRef, head: s.head, from: 'rendered body', to: 'plain body', reason: `render command ${policy.render}: ${why}`, changed_outcome: true }, { root });
    }
  }
  // The final body is checked, not just the draft: what a render printed
  // (or a custom inline comment) is what the author reads.
  const where = render?.status === 'rendered' ? 'the rendered body' : 'work/post.md';
  const late = [
    ...(render?.status === 'rendered' ? lineRefusals(unprefixed(finalBody), settlements, where) : []),
    ...missingMentions(finalBody, required, { at: false }).map((who) => `${where === 'work/post.md' ? 'the body' : where} does not name ${who}, who posted since the review; the post must show it was weighed`),
    ...reviewLeaks({ body: finalBody, comments, bodyWhere: where }, publicKnown(run, findings, classified)),
  ];
  if (late.length) return { ok: false, reasons: late };
  // A COMMENT made from an approval says so first (after the prefix).
  const withPrefixed = withPrefix(policy.prefix, finalBody);
  const opened = capEvent !== verdict ? withNote(policy.prefix, withPrefixed, NOTES.failed_check) : withPrefixed;
  const out = outgoing(policy, { body: opened, comments });
  return {
    ok: true,
    payload: {
      repo: s.repo, pr: Number(s.pr), head: s.head, author, own_pr: own, stage_only: own && policy.own !== 'send',
      // The run's verdict and the digest of the inputs it was computed from:
      // send refuses a payload whose run has moved on since.
      verdict, inputs_digest: inputsDigest,
      event, ...downgraded, capped: capEvent !== verdict ? `${verdict} capped at COMMENT: a check failed${auto === null ? ' (auto-merge state unknown)' : auto ? ' and auto-merge is on' : ''}` : null,
      approved_over_failing: overFailing ? failing : null,
      render,
      auto_merge: auto ?? null,
      new_activity: newActivity,
      // Other reviewers' objections this approval settles (null: not an approval).
      objections: objections ? objections.map((o) => ({ login: o.login, kind: o.kind, url: o.url ?? null })) : null,
      // When the run read the PR: send weighs reviews after it the same way.
      since: fresh.since ?? null,
      staged_at: new Date().toISOString(),
      viewer: s.viewer ?? null,
      body: out.body, comments: out.comments,
    },
  };
}

/** What the public-content gate knows to keep out: reviewer-only titles and claim ids. */
function publicKnown(run, findings, classified) {
  return {
    reviewerTitles: classified.filter((f) => f.disposition === 'reviewer').map((f) => f.title).filter(Boolean),
    claimIds: knownClaimIds(run, findings),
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
  reasons.push(...followupRefusals(s, runCheck(run)));
  const doc = readJSON(path.join(run, 'evidence', 'followup.json'));
  if (!doc) reasons.push('no evidence/followup.json; run followup.mjs gather first');
  else if (!doc.same_head) reasons.push('the head moved since your review: a follow-up is never posted over new code; run a full review');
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
      // An APPROVE posted as a comment says so first, after the prefix.
      ...outgoing(policy, { body: s.verdict === 'APPROVE' ? withNote(policy.prefix, withPrefix(policy.prefix, body), NOTES.followup) : withPrefix(policy.prefix, body), comments: [] }),
    },
  };
}

/**
 * A follow-up's recorded verdict against followup.mjs check as it reads now
 * ({ok, verdict, escalates}): FULL REVIEW is never posted, from the record or
 * from the draft, and a draft whose verdict changed since finish is not the
 * one that was finished. A bare boolean (an injected check) answers `ok` only.
 */
function followupRefusals(s, result) {
  const c = result && typeof result === 'object' ? result : { ok: Boolean(result) };
  const out = [];
  if (!c.ok) out.push('followup.mjs check fails; fix the draft before posting');
  if (s.verdict === 'FULL REVIEW' || s.escalates === true || c.escalates === true) {
    out.push('the follow-up escalates to a full review: run one; the follow-up itself is not posted');
    return out;
  }
  if (s.verdict !== 'APPROVE' && s.verdict !== 'COMMENT') out.push(`no verdict to post (${s.verdict ?? 'none'})`);
  if ('verdict' in c && c.verdict !== s.verdict) out.push(`the follow-up draft now gives ${c.verdict ?? 'no verdict'}, but finish recorded ${s.verdict ?? 'none'}; run followup.mjs finish again`);
  return out;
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

const gh = (args, input, opts = {}) => runGh(args, { input, ...opts });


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

function sendOnce(run, head, { root, runGh = gh, record, gate: gateOpts = {}, background = false, checkFollowup = followupCheck }, fallback) {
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
  // Everything stage computed from the run's files, computed again: a
  // payload whose run moved on since staging is not posted.
  const prefix = policy?.prefix ?? '';
  const stagedBody = String(payload.body ?? '');
  const unprefixed = prefix && stagedBody.startsWith(prefix) ? stagedBody.slice(prefix.length) : stagedBody;
  const settlesChangesRequested = policy?.settles_overrides_changes_requested === true;
  const { settlements, error: settleError } = readSettlements(run);
  const index = runEvidenceIndex(run);
  if (followup) reasons.push(...followupRefusals(s, checkFollowup(run)));
  else {
    const v = verdictRefusals(run, { state: s, settlements, index, settlesChangesRequested });
    reasons.push(...v.reasons);
    if (payload.inputs_digest !== v.inputs_digest) reasons.push('the staged payload was built from other inputs (findings.json or the PR context changed since staging); stage again');
    const from = payload.downgraded ? 'REQUEST_CHANGES' : payload.capped ? 'APPROVE' : payload.event;
    if (from !== s.verdict || (payload.verdict !== undefined && payload.verdict !== s.verdict)) reasons.push(`the staged payload carries ${payload.event}, but the run's verdict is ${s.verdict ?? 'none'}; stage again`);
    if (settleError) reasons.push(settleError);
    reasons.push(...lineRefusals(unprefixed, settlements, 'the staged body'));
    const { context, recheck } = contexts(run);
    const findings = readJSON(path.join(run, 'work', 'findings.json'));
    const classified = Array.isArray(findings) ? classify(findings, recheck ?? context) : [];
    reasons.push(...reviewLeaks({ body: stagedBody, comments: Array.isArray(payload.comments) ? payload.comments : [], bodyWhere: 'the staged body' }, publicKnown(run, findings, classified)));
    const staged = [...new Set((Array.isArray(payload.new_activity) ? payload.new_activity : []).map((a) => a?.author).filter(Boolean))];
    for (const who of missingMentions(stagedBody, staged, { at: false })) reasons.push(`the staged body does not name ${who}, who posted since the review; stage again and weigh it`);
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
  // Posted by hand since the run started (the web UI, gh api): a second
  // review at the same head would duplicate it. Record it instead, so the run
  // shows posted. Only a review submitted since the run started is this
  // run's (posted-at-head.mjs postedForRun): a fresh run at an unchanged head
  // shares it with every earlier review, and an earlier one answered an
  // earlier run, so it neither marks this run posted nor stops the post.
  // A follow-up answers the review you already posted at this head, so only
  // a review of yours after that one (the follow-up's `since`) is a duplicate.
  // A run with no readable start cannot tell a hand-post of itself from an
  // older review: any review of yours at the head refuses the send, and
  // nothing is recorded, so it neither adopts an old review nor posts a
  // possible duplicate. The operator decides.
  let mine;
  if (followup && payload.since) {
    mine = postedAtHead((Array.isArray(now.reviews) ? now.reviews : []).filter((r) => String(r?.submittedAt ?? r?.submitted_at ?? '') > payload.since), viewer, payload.head);
  } else {
    const found = postedForRun(now.reviews, viewer, payload.head, s);
    mine = found.posted;
    if (!mine && found.start === null && found.earlier) {
      return { ok: false, reasons: [`the run has no readable start time, so your ${found.earlier.state} at this head on ${found.earlier.at ?? 'an unknown time'} cannot be told apart from a hand-post of this run; nothing sent, nothing recorded: post by hand, or run a fresh review`] };
    }
  }
  if (mine) {
    // `gh pr view` carries no review url; the PR's page is the link then.
    const url = mine.url ?? `https://github.com/${payload.repo}/pull/${payload.pr}`;
    record(run, url, mine.state);
    return { ok: false, reasons: [`you already posted ${mine.state} at this head: ${url}; recorded it on the run, nothing sent`] };
  }
  if (payload.approved_over_failing && now.autoMergeRequest !== null) reasons.push('auto-merge is on now (or unreadable), and this approval was staged over failing checks; stage again');
  // The failed-check decision stage made, made again with the policy as it
  // is now and auto-merge as the live PR reads (unknown counts as on).
  if (!followup && s.verdict === 'APPROVE') {
    const fresh = readJSON(path.join(run, 'work', 'freshness.json'));
    const failed = Boolean(payload.capped) || Boolean(payload.approved_over_failing) || fresh?.verdict_cap === 'COMMENT';
    const liveAuto = now.autoMergeRequest === null ? false : now.autoMergeRequest ? true : null;
    const d = failedCheckDecision({ verdict: 'APPROVE', failed, policy, autoMerge: liveAuto });
    const stagedEvent = payload.capped ? 'COMMENT' : 'APPROVE';
    // Auto-merge coming on is said just above.
    if (d.event !== stagedEvent && !(payload.approved_over_failing && liveAuto !== false)) reasons.push(`the failed-check policy as it is now (failed_checks: ${policy?.failed_checks ?? 'cap'}) gives ${d.event}, but ${stagedEvent} was staged; stage again`);
  }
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
    const unnamed = new Set(humans.filter((r) => r.submittedAt > payload.since && !late.has(r.author.login) && !mentions(stagedBody, r.author.login, { at: false })).map((r) => r.author.login));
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
      // The live read carries each thread's first comment only, so records
      // are validated against the staged run's evidence index, and matched
      // to the live objections by objectionId.
      const { context, recheck } = contexts(run);
      const known = objectionsIn(recheck ?? context, { viewer, head: payload.head });
      const objections = withStagedIds(standingObjections({ reviews: fromLiveReviews(now.reviews), threads: threads.threads, viewer, author, head: payload.head }), known);
      const settled = settleRefusals({ body: null, where: 'the staged body', settlements: recordsForLive(settlements, objections), objections, index, settlesChangesRequested });
      reasons.push(...settled.reasons, ...refusals(settled.unsettled, { records: true }));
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
    // In the background (the post job: detached, no slot, no model) the wait
    // for pending checks runs to approve_gate_pending_max_min, since a slow
    // presubmit can take hours; in the foreground, approve_gate_wait_min.
    const waitMin = background ? policy.approve_gate_pending_max_min : policy.approve_gate_wait_min;
    gate = approvalGate(policy, { runGh, repo: payload.repo, pr: payload.pr, head: now.headRefOid, reviewGated: process.env.FRESHNESS_REVIEW_GATED ? new RegExp(process.env.FRESHNESS_REVIEW_GATED, 'i') : REVIEW_GATED, waitMin, ...gateOpts });
    // The wait can be minutes: before approving, ask again over REST whether
    // the head is still the one staged. Moved or unreadable, a COMMENT.
    if (gate.approve) {
      try {
        const sha = readPull(runGh, payload.repo, payload.pr).head?.sha;
        if (sha !== payload.head) gate = { ...gate, approve: false, reason: `head moved during gate wait (${payload.head} -> ${sha ?? 'unknown'})`, lead: '**Approval held: the head moved during the gate wait** (posted as a comment).' };
      } catch (e) {
        if (!(e instanceof RestError)) throw e;
        gate = { ...gate, approve: false, unreadable: true, reason: `could not re-read the head after the gate: ${e.message}` };
      }
    }
    // A read that failed says nothing about the checks: hold the post rather
    // than downgrade it. Nothing goes out, the run stays rendered, and the next
    // send tries again.
    // Checks still pending at the deadline are not failing: they never cap
    // the verdict, so the post waits for them the same way.
    if (gate.unreadable || gate.waiting) {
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
  // The gate's note is its lead line, which names the check and its state or
  // its finding (approve-gate.mjs), never a generic "required checks" that
  // would claim a red check where none is; the full reason stays in the run's
  // files.
  const note = gate && !gate.approve ? (gate.lead ?? NOTES.gate) : downgraded ? NOTES.request_changes : null;
  const body = note ? withNote(policy?.prefix ?? '', payload.body, note) : payload.body;
  // The one write: HUD_GH_TOKEN_USE=post makes a loop's gh-token shim use the
  // posting token for it, and for nothing else (hud/gh-token.mjs). Every read
  // above, the checks included, used the read token.
  const r = runGh(['api', `repos/${payload.repo}/pulls/${payload.pr}/reviews`, '--input', '-'], JSON.stringify(outgoing(policy, { commit_id: payload.head, event, body, comments: payload.comments })), { env: { HUD_GH_TOKEN_USE: 'post' } });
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

const policyFile = () => path.join(process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), 'review-policy.md');

/**
 * Replies to a review comment's thread, for --engage: the body gets the
 * policy's bot_marker (as `mark` gives it), and the one POST is marked for
 * the posting token (hud/gh-token.mjs), so a loop whose agents hold only a
 * read token can still reply, through this and nothing else.
 * @returns {{ok: true, url: string} | {ok: false, reason: string}}
 */
export function reply(ref, commentId, text, { runGh = gh, policy = parsePolicy(readText(policyFile())) } = {}) {
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(String(ref ?? ''));
  if (!m) return { ok: false, reason: `not owner/repo#N: ${JSON.stringify(ref)}` };
  if (!/^\d+$/.test(String(commentId ?? ''))) return { ok: false, reason: `not a review comment id: ${JSON.stringify(commentId)}` };
  if (!String(text ?? '').trim()) return { ok: false, reason: 'the reply is empty' };
  const r = runGh(['api', '--method', 'POST', `repos/${m[1]}/${m[2]}/pulls/${m[3]}/comments/${commentId}/replies`, '--input', '-'], JSON.stringify({ body: outgoing(policy, { body: text }).body }), { env: { HUD_GH_TOKEN_USE: 'post' } });
  const out = r.status === 0 ? readJSONText(r.stdout) : undefined;
  if (!out?.html_url) return { ok: false, reason: `GitHub refused the reply: ${String(r.stderr ?? '').trim().split('\n').pop() || String(r.stdout ?? '').trim().slice(0, 200)}` };
  return { ok: true, url: out.html_url };
}

function main(argv) {
  if (argv[0] === 'reply') {
    // An --engage reply: stdin is the body; prints the reply's URL.
    const r = reply(argv[1], argv[2], fs.readFileSync(0, 'utf8'));
    if (!r.ok) {
      console.error(`post.mjs reply: ${r.reason}`);
      return 1;
    }
    console.log(r.url);
    return 0;
  }
  if (argv[0] === 'mark') {
    // A body posted outside stage/send (an --engage reply through `gh api`):
    // stdin in, the same text with the policy's bot_marker out.
    const text = fs.readFileSync(0, 'utf8');
    const policy = parsePolicy(readText(policyFile()));
    const marked = outgoing(policy, { body: text }).body;
    process.stdout.write(marked === text ? text : `${marked}\n`);
    return 0;
  }
  const background = argv.includes('--background');
  const [run, verb, head] = argv.filter((a) => a !== '--background');
  if (!run || !['stage', 'send', 'settles'].includes(verb)) {
    console.error('usage: post.mjs <run> stage | post.mjs <run> send <head> [--background] | post.mjs <run> settles | post.mjs mark < body | post.mjs reply <owner/repo#N> <comment-id> < body');
    return 2;
  }
  if (verb === 'settles') return printSettles(run);
  const r = verb === 'stage' ? stage(run) : send(run, head, { background });
  if (!r.ok) {
    if (r.held) console.error(`gate: held, nothing posted; the run stays rendered, send again later${r.gate.waiting ? ` (waiting on ${r.gate.pending.join(', ')})` : ''}: ${r.gate.reason}`);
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
    if (p.event === 'APPROVE' && gateConfigured(policy)) console.log(`gate: send waits up to ${policy.approve_gate_wait_min} min (${policy.approve_gate_pending_max_min} in the background) for the required checks and ${[...policy.approve_gate_check, ...policy.approve_gate_block_checks].join(', ') || 'no named checks'} at the head; a failing one posts a COMMENT, and one still pending holds the post`);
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

/**
 * `post.mjs <run> settles`: the Settles lines work/settlements.json
 * generates, for the body to carry verbatim. A record that does not validate
 * (against the standing objections of the newest PR read and the run's
 * evidence index) is named on stderr, and nothing is printed.
 */
function printSettles(run) {
  const { settlements, error } = readSettlements(run);
  if (error) { console.error(error); return 1; }
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  const { context, recheck } = contexts(run);
  const v = validateSettlements(settlements, objectionsIn(recheck ?? context, { viewer: s.viewer ?? null, head: s.head ?? null }), runEvidenceIndex(run));
  for (const e of v.errors) console.error(`record ${e.index} (${e.login ?? 'no login'}, ${e.objection_id ?? 'no objection_id'}): ${e.reason}`);
  if (!v.ok) return 1;
  for (const l of settlementLines(settlements)) console.log(l);
  return 0;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
