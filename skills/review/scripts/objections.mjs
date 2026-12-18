#!/usr/bin/env node
// objections.mjs — what other reviewers still hold against a PR, and whether
// a review body settles it. One definition, used by the evidence (phase 1
// writes evidence/pr/objections.json), by `post.mjs stage` (against the
// run's, or the recheck's, PR context) and by `post.mjs send` (against the
// live PR), so all three agree on what blocks an approval.
//
// A standing objection is, for each other person (not the viewer, not the
// PR's author, not a bot):
//   - changes_requested: their latest review that took a position
//     (APPROVED, CHANGES_REQUESTED or DISMISSED; COMMENTED and PENDING take
//     none) is CHANGES_REQUESTED, at any head. It stands until they approve
//     or it is dismissed: a commit pushed since does not clear it on GitHub
//     and does not clear it here.
//   - thread: a review thread they started that is unresolved and not
//     outdated.
//   - thread_unknown: a review thread they started whose resolved state could
//     not be read (`resolved: null`: a REST read, rest-fallback.mjs, since
//     REST carries no resolution). It may be an open objection, so it refuses
//     an APPROVE, and no Settles line settles it: nobody read what it says
//     about the thread. It clears when the thread is read over GraphQL again.
//
// An approval goes over them only when the body names each such person on a
// line of its own:
//
//   Settles @octo-reviewer: the nil check they asked for is in abc1234
//
// One line per login settles every objection of that login. The line is
// public and mentions them; that is the point: the person whose objection is
// set aside hears why.
//
// Except another person's changes-requested. A Settles line settles their
// open threads, but goes over their CHANGES_REQUESTED review only when the
// review policy opts in (`settles_overrides_changes_requested: true`; the
// default is false): an approval over someone's block is a decision the
// operator makes once, in the policy, not one a line in a body makes. Without
// it the approval is refused; the ways on are a COMMENT or REQUEST_CHANGES,
// asking them to re-review or dismiss their review, or the policy key.
//
// Settlement records (work/settlements.json): the evidence-backed path.
// A Settles line is free text, and any text after the colon passes
// settledIn. The records path takes the judgment ("this reply settles
// that objection") from the model and checks the reference:
//
//   [{ "login": "octo-reviewer",
//      "objection_id": "<objectionId(o): the thread's or review's url>",
//      "evidence": { "kind": "thread|review|comment|commit", "ref": "<url or sha>" },
//      "why": "optional: the one-line reason shown publicly" }]
//
// validateSettlements checks each reference exists in the evidence index
// (postable.mjs evidenceIndex: context.json, objections.json, the PR's
// commits) and belongs to that objection: a thread reply must be in the
// objection's own thread (for a changes-requested, a thread that login
// started), a review must be that login's, a conversation comment must be
// by that login or mention them, a commit must be one of the PR's commits.
// settledByRecords is settledIn over records: each objection needs its own
// valid record, not one line per login. settlementLines writes the public
// `Settles @login: ...` lines from the records, so the body says exactly
// what the records hold, and checkSettleLines compares a body against them.
//
// post.mjs should switch from settledIn(body, ...) to settledByRecords
// (readSettlements(run), objections, index, opts) plus checkSettleLines(body,
// settlements), and pass { records: true } to refusals. settledIn stays for
// existing callers (post.mjs, followup.mjs) until then.
//
//   objections.mjs evidence <context.json>   print the objections.json
//                                            evidence/pr/ keeps (exit 127
//                                            when there is no PR context)
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isBotLogin } from './bots.mjs';
import { mentions } from './logins.mjs';
import { normalizeUrl } from './postable.mjs';

const POSITION = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

/**
 * Objections other people hold.
 * @param {object} o
 * @param {{login: string, state: string, at?: string, commit?: string, url?: string, bot?: boolean}[]} o.reviews
 * @param {{login: string, resolved: boolean, outdated: boolean, path?: string, line?: number, url?: string, at?: string, bot?: boolean}[]} o.threads
 * @returns {{login: string, kind: 'changes_requested'|'thread', url?: string, path?: string, line?: number, at?: string, head?: string, at_head?: boolean}[]}
 */
export function standingObjections({ reviews = [], threads = [], viewer = null, author = null, head = null } = {}) {
  const same = (a, b) => Boolean(a && b && String(a).toLowerCase() === String(b).toLowerCase());
  const other = (x) => x?.login && !x.bot && !isBotLogin(x.login) && !same(x.login, viewer) && !same(x.login, author);
  const out = [];
  const latest = new Map();
  const byAt = (a, b) => String(a.at ?? '').localeCompare(String(b.at ?? ''));
  for (const r of [...reviews].filter(other).sort(byAt)) {
    if (POSITION.has(String(r.state ?? '').toUpperCase())) latest.set(r.login.toLowerCase(), r);
  }
  for (const r of latest.values()) {
    if (String(r.state).toUpperCase() !== 'CHANGES_REQUESTED') continue;
    out.push({
      login: r.login, kind: 'changes_requested', url: r.url ?? null, at: r.at ?? null,
      head: r.commit ?? null, at_head: r.commit && head ? r.commit === head : null,
    });
  }
  for (const t of threads.filter(other)) {
    if (t.resolved || t.outdated) continue;
    const kind = t.resolved === null ? 'thread_unknown' : 'thread';
    out.push({ login: t.login, kind, url: t.url ?? null, path: t.path ?? null, line: t.line ?? null, at: t.at ?? null });
  }
  return out;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The settle line for a login, as a regex over a whole body. */
export const settleLine = (login) => new RegExp(`^\\s*[-*]?\\s*Settles\\s+@${escapeRe(login)}(?![\\w-])\\s*:\\s*\\S`, 'im');

/**
 * Splits objections into those the body settles and those it does not; a
 * thread_unknown is never settled. A changes_requested is settled only when
 * settlesChangesRequested (the policy's settles_overrides_changes_requested)
 * is true; otherwise it stays unsettled with `held: true`, so refusals() can
 * say that a Settles line alone does not go over it.
 */
export function settledIn(body, objections = [], { settlesChangesRequested = false } = {}) {
  const text = String(body ?? '');
  const settled = []; const unsettled = [];
  for (const o of objections) {
    if (o.kind === 'changes_requested' && !settlesChangesRequested) { unsettled.push({ ...o, held: true, line: settleLine(o.login).test(text) }); continue; }
    (o.kind !== 'thread_unknown' && settleLine(o.login).test(text) ? settled : unsettled).push(o);
  }
  return { settled, unsettled };
}

const OPT_IN_KEY = 'settles_overrides_changes_requested: true';

/** The body's settle lines for these logins, verbatim, in order. */
export function settleLines(body, logins) {
  const lines = String(body ?? '').split('\n');
  return lines.filter((l) => logins.some((who) => settleLine(who).test(l)));
}

/**
 * One refusal per login with an unsettled objection. `records: true` words
 * the fix for the settlement-records path (work/settlements.json) instead of
 * a Settles line in post.md.
 */
export function refusals(unsettled, { records = false } = {}) {
  const by = new Map();
  for (const o of unsettled) {
    const k = o.login;
    const e = by.get(k) ?? { cr: false, held: false, line: false, older: false, threads: 0, unknown: 0 };
    if (o.kind === 'changes_requested') {
      e.cr = true;
      if (o.held) e.held = true;
      if (o.line) e.line = true;
      if (o.at_head === false) e.older = true;
    } else if (o.kind === 'thread_unknown') e.unknown += 1; else e.threads += 1;
    by.set(k, e);
  }
  return [...by].flatMap(([who, e]) => {
    const unknown = e.unknown ? [`${who} started ${e.unknown} review thread(s) whose resolved state could not be read (GraphQL unavailable; REST does not carry it), so they may still stand and no Settles line can settle them; recheck after the GraphQL rate limit resets, or post COMMENT`] : [];
    if (!e.cr && !e.threads) return unknown;
    // Placed last, so the refusal still opens the way it always has.
    const older = e.older ? ` (${who}'s changes-requested is at an older head: GitHub keeps it standing across pushes until they review again or it is dismissed)` : '';
    const ways = `post COMMENT or REQUEST_CHANGES, ask ${who} to re-review or dismiss their review, or set \`${OPT_IN_KEY}\` in the review policy`;
    // The body has the line, and only the policy stands in the way: say so
    // plainly; their threads, if any, that line already settles.
    if (e.held && e.line) return [`${who}'s changes-requested stands, and a Settles line does not approve over another person's changes-requested unless the review policy opts in; ${ways}${older}`, ...unknown];
    const what = [e.cr ? 'changes-requested' : null, e.threads ? `${e.threads} open thread(s)` : null].filter(Boolean).join(' and ');
    const verb = !e.cr && e.threads === 1 ? 'stands' : e.cr && !e.threads ? 'stands' : 'stand';
    const held = e.held ? `; a Settles line alone does not go over a changes-requested: ${ways}` : '';
    const how = records ? `add a record to work/settlements.json for each of ${who}'s objections, naming the reply, review, comment or commit that settles it` : `settle it in post.md with \`Settles @${who}: <why>\``;
    return [`${who}'s ${what} ${verb}; ${how}, or post COMMENT/REQUEST_CHANGES${held}${older}`, ...unknown];
  });
}

// ---- settlement records

const EVIDENCE_KINDS = new Set(['thread', 'review', 'comment', 'commit']);
const sameLogin = (a, b) => Boolean(a && b && String(a).toLowerCase() === String(b).toLowerCase());
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * An objection's identity, as a settlement record names it: the thread's or
 * review's url, else `<kind>:<login>` (a review read without a url; one
 * changes-requested per login stands, so that is unique), with path and
 * line for a thread.
 */
export function objectionId(o) {
  if (o?.url) return o.url;
  return o?.kind === 'changes_requested' ? `changes_requested:${o.login}` : `${o?.kind}:${o?.login}:${o?.path ?? ''}:${o?.line ?? ''}`;
}

const sameId = (a, b) => normalizeUrl(a) === normalizeUrl(b);

/** Why this evidence item does not belong to this objection, or null when it does. */
function notBelonging(hit, o) {
  const who = o.login;
  if (hit.kind === 'thread') {
    if (o.kind === 'thread') return hit.thread?.url && o.url && sameId(hit.thread.url, o.url) ? null : `the reply is in another thread (${hit.thread?.url ?? 'unknown'}), not the objection's own (${o.url ?? 'no url'})`;
    return sameLogin(hit.thread?.starter, who) ? null : `the thread was started by ${hit.thread?.starter ?? 'someone unknown'}, not ${who}`;
  }
  if (hit.kind === 'review') return sameLogin(hit.login, who) ? null : `the review is ${hit.login ?? 'someone unknown'}'s, not ${who}'s`;
  if (hit.kind === 'comment') return sameLogin(hit.login, who) || mentions(hit.body, who) ? null : `the comment is neither by ${who} nor mentions @${who}`;
  return `unknown evidence kind ${hit.kind}`;
}

/**
 * Checks settlement records against the standing objections and the
 * evidence index.
 * @param {object[]} settlements work/settlements.json
 * @param {object[]} objections standingObjections(...)
 * @param {ReturnType<import('./postable.mjs').evidenceIndex>} index
 * @returns {{ok: boolean, records: object[], errors: {index: number, login: string|null, objection_id: string|null, reason: string}[]}}
 *   records: the valid ones, each with `objection` (the matched objection)
 *   and `resolved` (the evidence item, or `{kind: 'commit', sha}`).
 */
export function validateSettlements(settlements, objections = [], index) {
  const errors = []; const records = [];
  if (!Array.isArray(settlements)) return { ok: false, records, errors: [{ index: -1, login: null, objection_id: null, reason: 'settlements must be a list of records' }] };
  settlements.forEach((rec, i) => {
    const login = typeof rec?.login === 'string' && rec.login.trim() ? rec.login.trim().replace(/^@/, '') : null;
    const id = typeof rec?.objection_id === 'string' && rec.objection_id.trim() ? rec.objection_id.trim() : null;
    const fail = (reason) => errors.push({ index: i, login, objection_id: id, reason });
    if (!login) return fail('no login');
    if (!id) return fail('no objection_id');
    const ev = rec.evidence;
    if (!ev || typeof ev !== 'object') return fail('no evidence: a settlement must name the reply, review, comment or commit that settles it');
    if (!EVIDENCE_KINDS.has(ev.kind)) return fail(`evidence.kind must be one of ${[...EVIDENCE_KINDS].join(', ')}, not ${JSON.stringify(ev.kind ?? null)}`);
    if (typeof ev.ref !== 'string' || !ev.ref.trim()) return fail('no evidence.ref');
    const o = objections.find((x) => sameId(objectionId(x), id));
    if (!o) return fail(`no standing objection ${id}`);
    if (!sameLogin(o.login, login)) return fail(`objection ${id} belongs to ${o.login}, not ${login}`);
    if (o.kind === 'thread_unknown') return fail(`objection ${id} is a thread whose resolved state could not be read; no record settles it`);
    if (ev.kind === 'commit') {
      const sha = index?.commit(ev.ref);
      if (!sha) return fail(`${ev.ref} is not one of the PR's commits`);
      records.push({ ...rec, login, objection_id: id, objection: o, resolved: { kind: 'commit', sha } });
      return undefined;
    }
    const hit = index?.resolve(ev.ref) ?? null;
    if (!hit) return fail(`${ev.ref} is not in the evidence (no such thread comment, review or conversation comment)`);
    if (hit.kind !== ev.kind) return fail(`${ev.ref} is a ${hit.kind}, not a ${ev.kind}`);
    const why = notBelonging(hit, o);
    if (why) return fail(`${ev.ref} does not belong to objection ${id}: ${why}`);
    records.push({ ...rec, login, objection_id: id, objection: o, resolved: hit });
    return undefined;
  });
  return { ok: errors.length === 0, records, errors };
}

/**
 * settledIn over settlement records: an objection is settled only by a
 * valid record naming it. A thread_unknown is never settled; a
 * changes_requested only when settlesChangesRequested, and otherwise stays
 * unsettled with `held: true` and `line: true` when a valid record names it
 * (so refusals() says the policy, not the record, stands in the way).
 * @returns {{settled: object[], unsettled: object[], errors: object[]}} errors as validateSettlements gives them
 */
export function settledByRecords(settlements, objections = [], index, { settlesChangesRequested = false } = {}) {
  const v = validateSettlements(settlements, objections, index);
  const named = (o) => v.records.some((r) => r.objection === o);
  const settled = []; const unsettled = [];
  for (const o of objections) {
    if (o.kind === 'changes_requested' && !settlesChangesRequested) { unsettled.push({ ...o, held: true, line: named(o) }); continue; }
    (o.kind !== 'thread_unknown' && named(o) ? settled : unsettled).push(o);
  }
  return { settled, unsettled, errors: v.errors };
}

const evidenceText = (rec) => oneLine(rec?.evidence?.ref);

/**
 * The public settle lines, one per login in order of first appearance:
 * `Settles @login: <why> (<ref>); <ref>` — each record's why (when given)
 * and its reference. Validate the records first; this only writes them.
 * @param {object[]} settlements
 * @returns {string[]}
 */
export function settlementLines(settlements = []) {
  const by = new Map();
  for (const rec of Array.isArray(settlements) ? settlements : []) {
    const login = oneLine(rec?.login).replace(/^@/, '');
    const ref = evidenceText(rec);
    if (!login || !ref) continue;
    const k = login.toLowerCase();
    const e = by.get(k) ?? { login, parts: [] };
    const why = oneLine(rec.why);
    e.parts.push(why ? `${why} (${ref})` : ref);
    by.set(k, e);
  }
  return [...by.values()].map((e) => `Settles @${e.login}: ${e.parts.join('; ')}`);
}

const ANY_SETTLE = /^\s*[-*]?\s*Settles\s+@[\w[\]-]+\s*:/i;
const bare = (l) => l.trim().replace(/^[-*]\s*/, '').trim();

/**
 * Whether the body's settle lines are exactly the ones the records write:
 * `missing` are generated lines the body lacks, `extra` are Settles lines in
 * the body no record supports (trimmed, as written).
 */
export function checkSettleLines(body, settlements = []) {
  const expected = settlementLines(settlements);
  const have = String(body ?? '').split('\n').filter((l) => ANY_SETTLE.test(l)).map((l) => l.trim());
  const haveBare = new Set(have.map(bare));
  const want = new Set(expected);
  const missing = expected.filter((l) => !haveBare.has(l));
  const extra = have.filter((l) => !want.has(bare(l)));
  return { ok: missing.length === 0 && extra.length === 0, missing, extra };
}

/**
 * work/settlements.json for a run: `{settlements, error}`. No file is no
 * records (an empty list), not an error.
 */
export function readSettlements(run) {
  const file = path.join(run, 'work', 'settlements.json');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { settlements: [], error: null };
    return { settlements: [], error: `work/settlements.json: ${e.message}` };
  }
  let doc;
  try { doc = JSON.parse(text); } catch (e) { return { settlements: [], error: `work/settlements.json is not JSON: ${e.message}` }; }
  if (!Array.isArray(doc)) return { settlements: [], error: 'work/settlements.json must be a list of settlement records' };
  return { settlements: doc, error: null };
}

/**
 * Reviews and threads from pr-context's document (evidence/pr/context.json).
 * threadsKnown is false when the thread query did not run or failed.
 */
export function fromContext(context) {
  const reviews = (Array.isArray(context?.reviews?.items) ? context.reviews.items : [])
    .filter((r) => r.kind === 'review')
    .map((r) => ({ login: r.author, state: r.state, at: r.at ?? null, commit: r.commit ?? null, url: r.url ?? null, bot: r.is_bot === true }));
  const threads = (Array.isArray(context?.threads?.items) ? context.threads.items : []).map((t) => {
    const first = t.comments?.[0] ?? {};
    // `unknown` (a REST read) stays null: unread is not unresolved, nor resolved
    const unknown = t.state === 'unknown';
    return { login: first.author ?? null, resolved: unknown ? null : (t.resolved ?? t.state === 'resolved'), outdated: unknown ? null : Boolean(t.outdated), path: t.path ?? null, line: t.line ?? null, url: first.url ?? null, at: first.at ?? null, bot: first.is_bot === true };
  });
  return {
    reviews, threads,
    author: context?.pr?.author ?? null,
    reviewsKnown: ['ok', 'empty'].includes(context?.reviews?.status),
    threadsKnown: ['ok', 'empty'].includes(context?.threads?.status),
  };
}

/** Reviews from `gh pr view --json reviews`. */
export function fromLiveReviews(reviews) {
  return (Array.isArray(reviews) ? reviews : []).map((r) => ({
    login: r?.author?.login ?? null, state: r?.state ?? null, at: r?.submittedAt ?? null,
    commit: r?.commit?.oid ?? null, url: r?.url ?? null, bot: r?.author?.__typename === 'Bot',
  }));
}

/** The GraphQL query send runs for the live PR's threads. */
export const THREADS_QUERY = 'query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved isOutdated path line comments(first:1){nodes{author{login __typename} url createdAt}}}}}}}';

/**
 * Threads from THREADS_QUERY's response, or {error} when it cannot be read
 * whole: a page left unread could hold the objection that matters.
 */
export function fromLiveThreads(response) {
  const conn = response?.data?.repository?.pullRequest?.reviewThreads;
  if (!conn || !Array.isArray(conn.nodes)) return { error: 'no reviewThreads in the response' };
  if (conn.pageInfo?.hasNextPage) return { error: 'more than 100 review threads; only the first page was read' };
  return {
    threads: conn.nodes.map((n) => {
      const c = n?.comments?.nodes?.[0] ?? {};
      return { login: c.author?.login ?? null, resolved: Boolean(n.isResolved), outdated: Boolean(n.isOutdated), path: n.path ?? null, line: n.line ?? null, url: c.url ?? null, at: c.createdAt ?? null, bot: c.author?.__typename === 'Bot' };
    }),
  };
}

/** The objections.json phase 1 keeps. The viewer is not known yet: no login is excluded but the author. */
export function evidenceDoc(context, head = null) {
  const c = fromContext(context);
  return {
    author: c.author,
    head,
    reviews_known: c.reviewsKnown,
    threads_known: c.threadsKnown,
    note: 'the operator\'s own login is not excluded here (unknown at phase 1); post.mjs excludes it. An APPROVE must carry `Settles @<login>: <why>` for every other login listed.',
    objections: standingObjections({ reviews: c.reviews, threads: c.threads, author: c.author, head }),
  };
}

function main(argv) {
  const [verb, file, head] = argv;
  if (verb !== 'evidence' || !file) { console.error('usage: objections.mjs evidence <context.json> [<head>]'); return 2; }
  let context;
  try { context = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error(`no PR context: ${e.message}`); return 127; }
  process.stdout.write(`${JSON.stringify(evidenceDoc(context, head ?? null), null, 2)}\n`);
  return 0;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
