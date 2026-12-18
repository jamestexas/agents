#!/usr/bin/env node
// verdict.mjs [<run>] — the verdict a run's findings call for, computed, and
// the one parser for the verdict a summary states. The model supplies the
// judgments (each finding's tag, a Question's `could_block`, which thread
// already raises a finding, whether a body settles an objection); this file
// turns them into the verdict, so check.mjs, `state.mjs finish` and the
// posting layer all reach the same one.
//
// The rule, over postable.mjs's classified findings:
//   1. any posted Blocking finding                      -> REQUEST_CHANGES
//   2. else any already-raised Blocking finding whose
//      thread is not known to be resolved (openBlockers) -> COMMENT, and the
//      verdict line references each one (its ledger row or its thread link).
//      The ask is already in that thread, so it never justifies
//      REQUEST_CHANGES on its own.
//   3. else any posted Question with `could_block: true` -> COMMENT. A
//      Question with no boolean `could_block` counts as one that could:
//      nobody recorded the judgment, and approving over an unknown is the
//      unsafe side.
//   4. else an unsettled standing objection (objections.mjs: another
//      person's changes-requested or open thread that no valid
//      work/settlements.json record settles) -> COMMENT
//   5. else                                              -> APPROVE
// Reviewer-only findings and every other held-back finding never decide it.
// A --fast run is PRELIMINARY. A prior-only run is decided by check.mjs's
// prior-only gate, so here its expected verdict is null.
//
// Run with a run directory, it prints {verdict, reasons, blockers,
// open_raised, questions, objections, inputs_digest} as JSON.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { classify, openBlockers, runEvidenceIndex } from './postable.mjs';
import { fromContext, readSettlements, settledByRecords, standingObjections } from './objections.mjs';

/** Every token a summary's verdict line may carry. */
export const VERDICTS = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT', 'PRELIMINARY'];
const TOKEN = new RegExp(`(?<![\\w])(${VERDICTS.join('|')})(?![\\w])`);
const MARK = '**Verdict**';

/** The first line of a summary that carries `**Verdict**`, or null. */
export function verdictLine(text) {
  return String(text ?? '').split('\n').find((l) => l.includes(MARK)) ?? null;
}

/**
 * The verdict a summary states: the first of VERDICTS that stands as a whole
 * token after `**Verdict**` on the verdict line. Uppercase only, and on that
 * line only; anything else is null, so a summary that does not say is caught
 * rather than guessed at.
 */
export function parseVerdict(text) {
  const line = verdictLine(text);
  if (line === null) return null;
  return line.slice(line.indexOf(MARK) + MARK.length).match(TOKEN)?.[1] ?? null;
}

/** A Question's recorded could_block: true, false, or null when not recorded. */
export const couldBlock = (f) => (typeof f?.could_block === 'boolean' ? f.could_block : null);

const ref = (f) => ({ title: f.title ?? null, file_line: f.file_line ?? null, rows: Array.isArray(f.rows) ? f.rows.map(Number) : [] });
const rowsText = (r) => (r.rows.length ? ` (row${r.rows.length > 1 ? 's' : ''} ${r.rows.join(', ')})` : '');

/**
 * The verdict the findings call for.
 * @param {object} o
 * @param {object[]} o.classified postable.mjs classify()/classifyRun() output
 * @param {{login: string, kind: string, url?: string}[]} [o.objections] standing
 *   objections the body does not settle (objections.mjs settledIn().unsettled)
 * @param {string} [o.mode] state.json mode
 * @returns {{verdict: string|null, reasons: string[], blockers: object[], open_raised: object[], questions: object[], objections: object[]}}
 */
export function expectedVerdict({ classified = [], objections = [], mode } = {}) {
  const rs = Array.isArray(classified) ? classified : [];
  const posted = rs.filter((r) => r.disposition === 'post');
  const blockers = posted.filter((r) => r.tag === 'Blocking').map(ref);
  const open_raised = openBlockers(rs).map((r) => ({ ...ref(r), url: r.raised?.url ?? null }));
  const questions = posted.filter((r) => r.tag === 'Question' && couldBlock(r) !== false).map((r) => ({ ...ref(r), could_block: couldBlock(r) }));
  const objs = (Array.isArray(objections) ? objections : []).map((o) => ({ login: o.login, kind: o.kind, url: o.url ?? null }));
  const out = (verdict, reasons) => ({ verdict, reasons, blockers, open_raised, questions, objections: objs });
  if (mode === 'fast') return out('PRELIMINARY', ['a --fast run stops before refute and triage; its verdict is PRELIMINARY and it is never posted']);
  if (mode === 'prior-only') return out(null, ['a prior-only run is decided by check.mjs\'s prior-only gate (every earlier blocker fixed), not by its findings']);
  if (blockers.length) return out('REQUEST_CHANGES', blockers.map((b) => `"${b.title}"${rowsText(b)} is a posted Blocking finding`));
  if (open_raised.length) return out('COMMENT', open_raised.map((b) => `"${b.title}"${rowsText(b)} is a Blocking finding still open in ${b.url ?? 'an existing thread'}; the ask is already there, so it holds the verdict at COMMENT`));
  if (questions.length) return out('COMMENT', questions.map((q) => (q.could_block
    ? `"${q.title}"${rowsText(q)} is a posted Question whose answer could block this PR (could_block: true)`
    : `"${q.title}"${rowsText(q)} is a posted Question that records no could_block, so it counts as one that could block`)));
  if (objs.length) return out('COMMENT', objs.map((o) => `@${o.login}'s standing ${o.kind === 'changes_requested' ? 'changes-requested' : 'thread'}${o.url ? ` (${o.url})` : ''} is not settled by a settlement record (work/settlements.json)`));
  return out('APPROVE', ['no posted Blocking finding, no open already-raised blocker, no posted Question that could block, and no unsettled objection']);
}

// The ledger rows a verdict line names: each "row N", and each number chained
// to one by a comma, slash, "and" or "or".
const namedRows = (line) => [...String(line).matchAll(/\brows?\s+(\d+(?:\s*(?:,|\/|&|\band\b|\bor\b)\s*(?:rows?\s+)?\d+)*)\b/gi)]
  .flatMap((m) => [...m[1].matchAll(/\d+/g)].map((d) => Number(d[0])));

/**
 * Whether the verdict a summary states is the one the findings call for.
 * @returns {{ok: boolean, actual: string|null, expected: object, problems: string[]}}
 */
export function checkVerdict({ summary, classified, objections, mode }) {
  const expected = expectedVerdict({ classified, objections, mode });
  const actual = parseVerdict(summary);
  const problems = [];
  const why = expected.reasons.join('; ');
  if (expected.verdict === null || expected.verdict === 'PRELIMINARY') return { ok: true, actual, expected, problems };
  if (actual === null) problems.push(`summary.md states no verdict (the **Verdict** line carries none of APPROVE, REQUEST_CHANGES, COMMENT); expected ${expected.verdict}: ${why}`);
  else if (actual !== expected.verdict) {
    let m = `summary.md says ${actual}, but the findings give ${expected.verdict}: ${why}`;
    if (actual === 'REQUEST_CHANGES' && !expected.blockers.length) {
      m += expected.open_raised.length
        ? '; an already-raised blocker never justifies REQUEST_CHANGES on its own'
        : '; no posted finding is Blocking, so REQUEST_CHANGES has nothing to stand on';
    }
    problems.push(m);
  } else if (actual === 'COMMENT' && !expected.blockers.length) {
    const line = verdictLine(summary) ?? '';
    const rows = new Set(namedRows(line));
    for (const b of expected.open_raised) {
      if (b.rows.some((n) => rows.has(n)) || (b.url && line.includes(b.url))) continue;
      problems.push(`the COMMENT verdict line does not reference "${b.title}", the open blocker that holds it; name ${b.rows.length ? `row ${b.rows.join(' or ')}` : 'it'}${b.url ? ` or link ${b.url}` : ''}`);
    }
  }
  return { ok: problems.length === 0, actual, expected, problems };
}

/**
 * A digest of everything the expected verdict is computed from: findings.json
 * as written, and the part of the PR context classification reads (the PR's
 * author and each thread's place, state and comments). A later stage
 * compares it to tell whether a recorded verdict is stale.
 */
export function inputsDigest({ findingsText, context }) {
  const threads = Array.isArray(context?.threads?.items) ? context.threads.items : [];
  const cls = {
    author: context?.pr?.author ?? null,
    threads: threads.map((t) => ({
      path: t?.path ?? null, line: t?.line ?? null, state: t?.state ?? null, resolved: t?.resolved ?? null, outdated: t?.outdated ?? null,
      comments: (t?.comments ?? []).map((c) => ({ url: c?.url ?? null, author: c?.author ?? null, body: c?.body ?? null })),
    })),
  };
  const h = createHash('sha256');
  h.update('review-verdict-inputs/1\n');
  h.update(findingsText === null || findingsText === undefined ? '\u0000missing' : String(findingsText));
  h.update('\n\u0000\n');
  h.update(JSON.stringify(cls));
  return `sha256:${h.digest('hex')}`;
}

const readIf = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const tryJSON = (t) => { try { return JSON.parse(t); } catch { return undefined; } };

/**
 * Everything expectedVerdict needs, read from a run directory.
 * @param {string} run
 * @param {{settlesChangesRequested?: boolean, context?: object}} [opts] the
 *   policy's settles_overrides_changes_requested; a newer PR context (a
 *   recheck's) to classify against instead of evidence/pr/context.json
 * @returns {{classified: object[]|undefined, objections: object[], mode: string|undefined, inputs_digest: string}}
 */
export function runInputs(run, { settlesChangesRequested = false, context: ctxOverride } = {}) {
  const findingsText = readIf(path.join(run, 'work', 'findings.json'));
  const context = ctxOverride ?? tryJSON(readIf(path.join(run, 'evidence', 'pr', 'context.json')));
  const state = tryJSON(readIf(path.join(run, 'state.json'))) ?? {};
  const findings = tryJSON(findingsText);
  const classified = Array.isArray(findings) ? classify(findings, context) : undefined;
  let objections = [];
  if (context) {
    const c = fromContext(context);
    const standing = standingObjections({ reviews: c.reviews, threads: c.threads, viewer: state.viewer ?? null, author: c.author, head: state.head ?? null });
    // Settled only by a valid work/settlements.json record, as post.mjs
    // stage settles them; a Settles line typed into post.md counts for nothing.
    objections = settledByRecords(readSettlements(run).settlements, standing, runEvidenceIndex(run), { settlesChangesRequested }).unsettled;
  }
  return { classified, objections, mode: state.mode, inputs_digest: inputsDigest({ findingsText, context }) };
}

function main() {
  const run = process.argv[2];
  if (!run) { console.error('usage: verdict.mjs <run-dir>'); process.exit(2); }
  const inputs = runInputs(run);
  if (!inputs.classified) { console.error('verdict: work/findings.json missing or not a JSON array'); process.exit(1); }
  console.log(JSON.stringify({ ...expectedVerdict(inputs), inputs_digest: inputs.inputs_digest }, null, 2));
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();
