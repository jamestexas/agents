// post-gates.mjs — the consequences post.mjs computes at stage and at send,
// so the posting layer reaches the verdict, the settlements, the failed-check
// event and the public body the same way the rest of the skill does. The
// model supplies the judgments (findings, settlement records, a disposition
// for a thread that appeared after the snapshot); everything here computes
// what follows from them and names each mismatch as a refusal.
//
//   verdictRefusals   the run's verdict against verdict.mjs: work/verdict.json
//                     present, agreeing with state.json and current (its
//                     inputs_digest), and expectedVerdict over the newest PR
//                     read (the recheck's when there is one, else the run's)
//                     equal to the verdict. Objections count when no valid
//                     settlement record settles them (objections.mjs).
//   settleRefusals    work/settlements.json validated against the objections
//                     and the run's evidence index, and the body's Settles
//                     lines exactly the ones the records generate.
//   recheckRefusals   a finding that would post and whose lines a thread
//                     opened after the snapshot now covers (postable.mjs
//                     reclassify), unless the finding names that thread in
//                     raised_in or lists it in not_raised_in.
//   failedCheckDecision  the event a failed check leaves an approval with.
//   publicLeaks       what must never reach a public body: a reviewer-only
//                     finding's title, a claim id, a ledger row, a run file's
//                     name, an internal heading.
//   withNote / NOTES  the first paragraph that says a COMMENT is not the
//                     approval (or change request) it was written as.
import fs from 'node:fs';
import path from 'node:path';
import { expectedVerdict, runInputs } from './verdict.mjs';
import { checkSettleLines, fromContext, objectionId, settledByRecords, standingObjections } from './objections.mjs';
import { normalizeUrl, reclassify } from './postable.mjs';

const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } };

/** The run's PR context, and the recheck's when there is one. */
export function contexts(run) {
  return {
    context: readJSON(path.join(run, 'evidence', 'pr', 'context.json')),
    recheck: readJSON(path.join(run, 'recheck', 'evidence', 'pr', 'context.json')),
  };
}

/** Standing objections in a PR context (the operator, the author and bots excluded). */
export function objectionsIn(context, { viewer = null, head = null } = {}) {
  if (!context) return [];
  const c = fromContext(context);
  return standingObjections({ reviews: c.reviews, threads: c.threads, viewer, author: c.author, head });
}

/**
 * Why the run's verdict may not be posted as it stands; [] when it may.
 * @param {string} run
 * @param {object} o
 * @param {object} o.state state.json
 * @param {object[]} o.settlements work/settlements.json records
 * @param {object} o.index postable.mjs runEvidenceIndex(run)
 * @param {boolean} o.settlesChangesRequested the policy's opt-in
 * @returns {{reasons: string[], inputs_digest: string|null}}
 */
export function verdictRefusals(run, { state, settlements = [], index, settlesChangesRequested = false }) {
  const reasons = [];
  const verdict = state?.verdict ?? null;
  const base = runInputs(run, { settlesChangesRequested });
  if (!base.classified) return { reasons: ['work/findings.json is missing or not a JSON array; the verdict cannot be recomputed'], inputs_digest: base.inputs_digest };
  const vj = readJSON(path.join(run, 'work', 'verdict.json'));
  if (!vj) reasons.push('no work/verdict.json: run `state.mjs <run> finish` again so the verdict is recorded with a digest of its inputs');
  else {
    if (vj.inputs_digest !== base.inputs_digest) reasons.push(`work/verdict.json is stale: findings.json or the PR context changed since \`state.mjs finish\` recorded ${vj.verdict ?? 'the verdict'}; re-triage if a finding changed, then run finish again`);
    if (vj.verdict !== verdict) reasons.push(`state.json says ${verdict ?? 'no verdict'} but work/verdict.json records ${vj.verdict ?? 'none'}; run finish again`);
  }
  // The newest read decides: the recheck saw the PR later than the snapshot.
  const { context, recheck } = contexts(run);
  const [where, inputs, ctx] = recheck
    ? ['the recheck\'s PR context', runInputs(run, { settlesChangesRequested, context: recheck }), recheck]
    : ['the run\'s PR context', base, context];
  const standing = objectionsIn(ctx, { viewer: state?.viewer ?? null, head: state?.head ?? null });
  const unsettled = settledByRecords(settlements, standing, index, { settlesChangesRequested }).unsettled;
  const e = expectedVerdict({ classified: inputs.classified ?? [], objections: unsettled, mode: state?.mode });
  if (e.verdict !== null && e.verdict !== 'PRELIMINARY' && e.verdict !== verdict) {
    // An APPROVE the findings alone allow, held only by an objection: the
    // objection refusals name it per login, with the way on.
    const findingsOnly = expectedVerdict({ classified: inputs.classified ?? [], objections: [], mode: state?.mode }).verdict;
    if (!(verdict === 'APPROVE' && findingsOnly === 'APPROVE')) {
      reasons.push(`the verdict is ${verdict ?? 'none'}, but recomputed against ${where} the findings give ${e.verdict}: ${e.reasons.join('; ')}; re-triage, then run finish again (a verdict is never edited to pass)`);
    }
  }
  return { reasons, inputs_digest: base.inputs_digest };
}

const quote = (l) => `"${l}"`;

/**
 * Settlement records against the objections, and the body's Settles lines
 * against the records.
 * @param {object} o
 * @param {string|null} o.body the body (without the policy prefix), or null to skip the line check
 * @param {string} o.where how a refusal names the body ("work/post.md", "the staged body")
 * @param {object[]} o.settlements
 * @param {string|null} o.readError readSettlements' error
 * @param {object[]|null} o.objections standing objections to validate against, or null (no approval: lines only)
 * @param {object} o.index
 * @param {boolean} o.settlesChangesRequested
 * @returns {{reasons: string[], unsettled: object[]}}
 */
export function settleRefusals({ body, where, settlements = [], readError = null, objections = null, index, settlesChangesRequested = false }) {
  const reasons = [];
  if (readError) reasons.push(readError);
  let unsettled = [];
  if (objections) {
    const r = settledByRecords(settlements, objections, index, { settlesChangesRequested });
    unsettled = r.unsettled;
    for (const e of r.errors) reasons.push(`work/settlements.json record ${e.index} (${e.login ?? 'no login'}, ${e.objection_id ?? 'no objection_id'}): ${e.reason}`);
  }
  if (body !== null && body !== undefined) reasons.push(...lineRefusals(body, settlements, where));
  return { reasons, unsettled };
}

/** The body's Settles lines against the records' generated lines. */
export function lineRefusals(body, settlements, where) {
  const c = checkSettleLines(body, settlements);
  return [
    ...c.extra.map((l) => `${where} carries a Settles line no settlement record supports: ${quote(l)}; settle through work/settlements.json and paste what \`post.mjs <run> settles\` prints`),
    ...c.missing.map((l) => `${where} lacks the Settles line its settlement records generate: ${quote(l)}; run \`post.mjs <run> settles\` and put its lines in the body`),
  ];
}

/**
 * Settlement records that name a live objection (by objectionId). A record
 * whose objection no longer stands (resolved, re-reviewed) is set aside, not
 * refused: it was validated at stage, and there is nothing left for it to settle.
 */
export function recordsForLive(settlements, live) {
  const ids = new Set(live.map((o) => normalizeUrl(objectionId(o))));
  return (Array.isArray(settlements) ? settlements : []).filter((s) => typeof s?.objection_id === 'string' && ids.has(normalizeUrl(s.objection_id.trim())));
}

/**
 * Live objections with the identity the staged run knows them by. `gh pr
 * view --json reviews` may carry no review url, so a live changes-requested
 * without one takes the url of the staged changes-requested by the same login
 * submitted at the same moment: the same review. One submitted at another
 * moment (re-requested since staging) keeps no url, and no record settles it.
 */
export function withStagedIds(live, staged) {
  const same = (a, b) => Boolean(a && b && String(a).toLowerCase() === String(b).toLowerCase());
  return live.map((o) => {
    if (o.url || o.kind !== 'changes_requested' || !o.at) return o;
    const s = staged.find((x) => x.kind === 'changes_requested' && x.url && same(x.login, o.login) && x.at && Date.parse(x.at) === Date.parse(o.at));
    return s ? { ...o, url: s.url } : o;
  });
}

/**
 * A finding that would post and whose lines a thread opened after the
 * snapshot now covers. The reviewer's disposition lets it through: raised_in
 * naming that thread (already raised: it is not posted) or not_raised_in
 * listing it (read, and it raises a different point).
 */
export function recheckRefusals(findings, context, recheck) {
  if (!recheck || !Array.isArray(findings)) return [];
  const out = [];
  for (const { finding: f, threads } of reclassify(findings, context, recheck)) {
    const named = new Set([...(typeof f.raised_in === 'string' ? [f.raised_in] : []), ...(Array.isArray(f.not_raised_in) ? f.not_raised_in : [])].map(normalizeUrl));
    for (const t of threads) {
      if (t.url && named.has(normalizeUrl(t.url))) continue;
      out.push(`"${f.title}" (${f.file_line ?? '?'}) would post, but a thread opened since the review sits on its lines: ${t.url ?? t.id ?? 'a thread'} by @${t.login ?? 'unknown'} at ${t.where}; re-triage it: set raised_in to that thread if it raises the same point (it is then not posted), or raised_in: false with the thread in not_raised_in if it raises another, then run finish again`);
    }
  }
  return out;
}

/**
 * The event a failed check leaves a verdict with: an APPROVE capped at
 * COMMENT, unless the policy is cap_if_automerge and auto-merge is off (then
 * the approval stands, over the failing checks). Unknown auto-merge counts
 * as on: the cap is the safe side.
 */
export function failedCheckDecision({ verdict, failed, policy, autoMerge }) {
  if (!failed || verdict !== 'APPROVE') return { event: verdict, overFailing: false };
  if (policy?.failed_checks === 'cap_if_automerge' && autoMerge === false) return { event: 'APPROVE', overFailing: true };
  return { event: 'COMMENT', overFailing: false };
}

/** The first paragraph of a COMMENT that is not what its body was written as. */
export const NOTES = {
  gate: '**Approval waits on required checks** (posted as a comment).',
  request_changes: '**Changes requested** (posted as a comment).',
  failed_check: '**Approval withheld: a check failed at this commit** (posted as a comment).',
  followup: '**Approval withheld: a follow-up never approves** (posted as a comment).',
};

/** body with note as its first paragraph, after the policy prefix when the body starts with it. */
export function withNote(prefix, body, note) {
  const text = String(body ?? '');
  if (prefix && text.startsWith(prefix)) return `${prefix}${note}\n\n${text.slice(prefix.length).replace(/^\s+/, '')}`;
  return `${note}\n\n${text}`;
}

// Headings that belong to the run's own files (summary.md, the ledger,
// triage), never to what the author reads.
const INTERNAL_HEADINGS = ['For you only', 'Decision ledger', 'Unverified', 'Triage', 'Candidates', 'Refutations', 'Focus map', 'Questions manifest'];
const HEADING = new RegExp(`^\\s*(?:#{1,6}\\s*|\\*\\*)(${INTERNAL_HEADINGS.map((h) => h.replace(/ /g, '\\s+')).join('|')})\\b`, 'im');
const RUN_FILES = /(?<![\w./-])(?:work\/)?(ledger\.md|claims\.jsonl|findings\.json|triage\.md|refutations\.md|candidates\.md|verdict\.json|settlements\.json)(?![\w-])/;
const LEDGER_ROW = /\b(?:ledger\s+)?rows?\s+#?(\d+)\b/i;
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Claim ids the run knows: work/claims.jsonl's and every finding's `claims`. */
export function knownClaimIds(run, findings = []) {
  const ids = new Set();
  for (const l of String(readText(path.join(run, 'work', 'claims.jsonl')) ?? '').split('\n')) {
    try { const c = JSON.parse(l); if (typeof c?.id === 'string' && c.id.trim()) ids.add(c.id.trim()); } catch { /* not a claim line */ }
  }
  for (const f of Array.isArray(findings) ? findings : []) for (const c of Array.isArray(f?.claims) ? f.claims : []) if (typeof c === 'string' && c.trim()) ids.add(c.trim());
  return [...ids];
}

/**
 * What a public text carries that must stay in the run.
 * @param {string} text
 * @param {string} where how a refusal names the text
 * @param {{reviewerTitles: string[], claimIds: string[]}} known
 * @returns {string[]}
 */
export function publicLeaks(text, where, { reviewerTitles = [], claimIds = [] } = {}) {
  const s = String(text ?? '');
  const out = [];
  for (const t of reviewerTitles) if (t && s.includes(t)) out.push(`${where} names the reviewer-only finding "${t}"; reviewer-only findings stay in the run`);
  for (const id of claimIds) {
    if (new RegExp(`(?<![\\w-])${escapeRe(id)}(?![\\w-])`).test(s)) out.push(`${where} cites claim id ${id}; claim ids stay in the run: say what was checked instead`);
  }
  const row = s.match(LEDGER_ROW);
  if (row) out.push(`${where} cites the ledger (row ${row[1]}); the ledger stays in the run: say what settles it, or link the thread`);
  const file = s.match(RUN_FILES);
  if (file) out.push(`${where} names the run's file ${file[1]}; it stays in the run`);
  const h = s.match(HEADING);
  if (h) out.push(`${where} carries the internal heading "${h[1].replace(/\s+/g, ' ')}"; that section is the operator's, never the author's`);
  return out;
}

/** The public-content gate over a review's body and inline comments. */
export function reviewLeaks({ body, comments = [], bodyWhere }, known) {
  return [
    ...publicLeaks(body, bodyWhere, known),
    ...comments.flatMap((c) => publicLeaks(c.body, `the inline comment on ${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}`, known)),
  ];
}
