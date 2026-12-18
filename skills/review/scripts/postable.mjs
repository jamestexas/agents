#!/usr/bin/env node
// postable.mjs <run-dir> — which confirmed findings may reach the PR.
//
//   post            the default: phase 7 stages it into the review.
//   reviewer        `audience: "reviewer"` in findings.json. Triage sets it for
//                   sibling-PR sequencing (merge order, conflicting edits):
//                   useful for the operator to know, but the authors handle
//                   their own sequencing, so it is not the reviewer's comment
//                   to make.
//   already-raised  an existing review thread sits on the finding's lines
//                   (same path, the thread's line inside the finding's range),
//                   or triage matched one by subject and wrote `raised_in`.
//                   Repeating it adds noise; the operator can +1 the thread.
//                   Triage writes `raised_in: false` when a thread sits on the
//                   lines but raises a different point: a line match is only a
//                   guess at the subject, and it must not swallow a new finding.
//
// `raised_in` is the model's judgment that an existing item raises the same
// point; whether that item exists is checked here. The url must resolve in
// the evidence index (evidenceIndex: thread comments, reviews and
// conversation comments from evidence/pr/context.json). One that does not
// resolve suppresses nothing: the finding keeps the disposition the line
// match gives it and carries `unresolved_raised_in: <url>`, and postable.json
// lists every such finding. A fabricated url can therefore never keep a
// finding off the PR.
//
// reclassify() is the classification half of the recheck: findings that
// would post and whose lines a thread now covers that the review's own
// context did not hold. Deciding what to do with them is the caller's.
//
// Neither held-back kind decides the verdict, with one exception: an
// already-raised Blocking finding whose thread is still open (openBlockers)
// keeps the verdict from APPROVE. Someone else raising a blocker does not make
// it go away. check.mjs's audience gate enforces both. Writes
// <run>/work/postable.json and prints the counts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const firstLine = (s) => String(s ?? '').split('\n').find((l) => l.trim())?.trim() ?? null;

/** The first `path:line` or `path:from-to` in a file_line cell, or null. */
export function lineRange(fileLine) {
  const m = String(fileLine ?? '').match(/([^\s;,`]+?):(\d+)(?:-(\d+))?/);
  if (!m) return null;
  const from = Number(m[2]);
  return { path: m[1], from, to: m[3] ? Number(m[3]) : from };
}

/** Every thread whose line falls inside the finding's first location. */
function matchThreads(f, threads) {
  const r = lineRange(f.file_line);
  if (!r) return [];
  return threads.filter((t) => t.path === r.path && Number.isInteger(t.line) && t.line >= r.from && t.line <= r.to);
}

const matchThread = (f, threads) => matchThreads(f, threads)[0] ?? null;

/**
 * A review-item url in one canonical spelling, so the forms GitHub uses for
 * the same item compare equal: host and path lowercased, query and trailing
 * slash dropped, and a review comment's `/files#r<id>` read as
 * `#discussion_r<id>`. A string that is not a url comes back trimmed.
 * @param {string} url
 * @returns {string}
 */
export function normalizeUrl(url) {
  const raw = String(url ?? '').trim();
  let u;
  try { u = new URL(raw); } catch { return raw; }
  let frag = u.hash.replace(/^#/, '').toLowerCase();
  let p = u.pathname.toLowerCase().replace(/\/+$/, '');
  const rc = frag.match(/^r(\d+)$/);
  if (rc) frag = `discussion_r${rc[1]}`;
  if (frag.startsWith('discussion_r')) p = p.replace(/\/(files|changes)$/, '');
  return `${u.protocol}//${u.host.toLowerCase()}${p}${frag ? `#${frag}` : ''}`;
}

/** A thread's identity across two reads of the PR: its id, else its first comment's url. */
const threadKey = (t) => (t?.id ? `id:${t.id}` : t?.comments?.[0]?.url ? `url:${normalizeUrl(t.comments[0].url)}` : null);

const SHA = /^[0-9a-f]{7,40}$/;

/**
 * Every review item a reference may name, keyed by normalized url.
 *
 * Items: `{kind, url, login, at, body, ...}` where kind is
 *   - 'thread'  a comment in a review thread; carries
 *               `thread: {id, url, path, line, starter}` (url and starter are
 *               the thread's first comment's), and `source`, the thread
 *               object as context.json holds it;
 *   - 'review'  a review (any state); carries `state` and `commit`;
 *   - 'comment' a conversation comment on the PR.
 * objections.json's objections add their urls when the context lacks them
 * (kind 'review' for a changes_requested, 'thread' otherwise). Commits are
 * shas or `git log --format='%H …'` lines (evidence/probes/core/commits.out).
 *
 * @param {object|undefined} context evidence/pr/context.json
 * @param {{objections?: object[]|{objections: object[]}, commits?: string[]}} [extra]
 * @returns {{items: object[], resolve: (url: string) => object|null, commit: (ref: string) => string|null}}
 */
export function evidenceIndex(context, { objections = null, commits = [] } = {}) {
  const byUrl = new Map();
  const add = (item) => {
    if (typeof item.url !== 'string' || !item.url.trim()) return;
    const k = normalizeUrl(item.url);
    if (!byUrl.has(k)) byUrl.set(k, item);
  };
  for (const t of Array.isArray(context?.threads?.items) ? context.threads.items : []) {
    const cs = Array.isArray(t.comments) ? t.comments : [];
    const thread = { id: t.id ?? null, url: cs[0]?.url ?? null, path: t.path ?? null, line: t.line ?? null, starter: cs[0]?.author ?? null };
    for (const c of cs) add({ kind: 'thread', url: c.url, login: c.author ?? null, at: c.at ?? null, body: c.body ?? '', thread, source: t });
  }
  for (const r of Array.isArray(context?.reviews?.items) ? context.reviews.items : []) {
    if (r.kind === 'review') add({ kind: 'review', url: r.url, login: r.author ?? null, at: r.at ?? null, body: r.body ?? '', state: r.state ?? null, commit: r.commit ?? null });
    else if (r.kind === 'comment') add({ kind: 'comment', url: r.url, login: r.author ?? null, at: r.at ?? null, body: r.body ?? '' });
  }
  const os = Array.isArray(objections) ? objections : Array.isArray(objections?.objections) ? objections.objections : [];
  for (const o of os) {
    if (o?.kind === 'changes_requested') add({ kind: 'review', url: o.url, login: o.login ?? null, at: o.at ?? null, body: '', state: 'CHANGES_REQUESTED', commit: o.head ?? null, from: 'objections' });
    else if (o?.url) add({ kind: 'thread', url: o.url, login: o.login ?? null, at: o.at ?? null, body: '', thread: { id: null, url: o.url, path: o.path ?? null, line: o.line ?? null, starter: o.login ?? null }, from: 'objections' });
  }
  const shas = [...new Set((Array.isArray(commits) ? commits : [])
    .map((l) => String(l ?? '').trim().split(/\s+/)[0].toLowerCase())
    .filter((s) => /^[0-9a-f]{40}$/.test(s)))];
  return {
    items: [...byUrl.values()],
    resolve: (url) => (typeof url === 'string' && url.trim() ? byUrl.get(normalizeUrl(url)) ?? null : null),
    commit: (ref) => {
      const r = String(ref ?? '').trim().toLowerCase();
      if (!SHA.test(r)) return null;
      const hits = shas.filter((s) => s.startsWith(r));
      return hits.length === 1 ? hits[0] : null;
    },
  };
}

/** Whether a thread is still open: true, false, or null when the context does not say. */
const isOpen = (t) => (typeof t?.state === 'string' ? t.state !== 'resolved' : null);

function raisedFrom(t, author) {
  const cs = t.comments ?? [];
  const reply = author ? [...cs].reverse().find((c) => c.author === author) : null;
  return {
    url: cs[0]?.url ?? null,
    where: `${t.path}:${t.line}`,
    answer: reply ? firstLine(reply.body) : null,
    open: isOpen(t),
  };
}

/**
 * Each finding with a `disposition` (post | reviewer | already-raised) and,
 * when already raised, `raised: {url, where, answer, open, kind, by}`. A
 * `raised_in` that does not resolve in the evidence index is ignored for the
 * disposition and kept as `unresolved_raised_in`.
 * @param {object[]} findings work/findings.json
 * @param {object|undefined} context evidence/pr/context.json, if any
 * @param {ReturnType<typeof evidenceIndex>} [index] defaults to evidenceIndex(context)
 */
export function classify(findings, context, index = evidenceIndex(context)) {
  const threads = Array.isArray(context?.threads?.items) ? context.threads.items : [];
  const author = context?.pr?.author ?? null;
  return findings.map((f) => {
    if (f.audience === 'reviewer') return { ...f, disposition: 'reviewer' };
    let g = f;
    if (typeof f.raised_in === 'string' && f.raised_in) {
      const hit = index.resolve(f.raised_in);
      if (hit?.kind === 'thread' && hit.source) return { ...f, disposition: 'already-raised', raised: { ...raisedFrom(hit.source, author), url: f.raised_in, kind: 'thread', by: hit.thread.starter } };
      if (hit) return { ...f, disposition: 'already-raised', raised: { url: f.raised_in, where: hit.thread ? `${hit.thread.path}:${hit.thread.line}` : null, answer: null, open: null, kind: hit.kind, by: hit.login } };
      // Not an item the evidence holds: it suppresses nothing.
      g = { ...f, unresolved_raised_in: f.raised_in };
    }
    // Triage read the thread on these lines and it raises something else.
    if (f.raised_in === false) return { ...g, disposition: 'post' };
    const t = matchThread(g, threads);
    if (t) return { ...g, disposition: 'already-raised', raised: raisedFrom(t, author) };
    return { ...g, disposition: 'post' };
  });
}

/** Findings whose raised_in named nothing the evidence holds: `{title, raised_in}`. */
export const unresolvedRaisedIn = (rs) => rs.filter((r) => r.unresolved_raised_in).map((r) => ({ title: r.title, raised_in: r.unresolved_raised_in }));

/**
 * The classification half of the recheck: findings that would post against
 * the review's context and whose first location now has a thread the
 * review's context did not hold (matched by thread id, else first comment
 * url). Each comes back as `{finding, threads: [{id, url, where, login, open}]}`;
 * the caller decides what each needs (a disposition before posting).
 * @param {object[]} findings work/findings.json
 * @param {object|undefined} originalContext evidence/pr/context.json
 * @param {object|undefined} recheckContext recheck/evidence/pr/context.json
 */
export function reclassify(findings, originalContext, recheckContext) {
  const before = new Set((Array.isArray(originalContext?.threads?.items) ? originalContext.threads.items : []).map(threadKey).filter(Boolean));
  const fresh = (Array.isArray(recheckContext?.threads?.items) ? recheckContext.threads.items : []).filter((t) => !before.has(threadKey(t)));
  if (!fresh.length) return [];
  const out = [];
  for (const f of classify(findings, originalContext)) {
    if (f.disposition !== 'post') continue;
    const hits = matchThreads(f, fresh);
    if (!hits.length) continue;
    const { disposition, ...finding } = f;
    out.push({
      finding,
      threads: hits.map((t) => ({ id: t.id ?? null, url: t.comments?.[0]?.url ?? null, where: `${t.path}:${t.line}`, login: t.comments?.[0]?.author ?? null, open: isOpen(t) })),
    });
  }
  return out;
}

/**
 * Already-raised Blocking findings whose thread is not known to be resolved:
 * a blocker the PR still carries, whoever raised it.
 */
export const openBlockers = (rs) => rs.filter((r) => r.disposition === 'already-raised' && r.tag === 'Blocking' && r.raised?.open !== false);

const tryJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };

const readLines = (p) => { try { return fs.readFileSync(p, 'utf8').split('\n'); } catch { return []; } };

/**
 * The evidence index for a run directory: the recheck's PR context first
 * (the newer read, whose threads carry later replies), then the run's own,
 * then evidence/pr/objections.json, and the PR's commits from both
 * evidence/probes/core/commits.out files. Missing files contribute nothing.
 * @param {string} run
 */
export function runEvidenceIndex(run) {
  const contexts = [path.join(run, 'recheck', 'evidence', 'pr', 'context.json'), path.join(run, 'evidence', 'pr', 'context.json')].map(tryJSON).filter(Boolean);
  const merged = {
    threads: { items: contexts.flatMap((c) => (Array.isArray(c?.threads?.items) ? c.threads.items : [])) },
    reviews: { items: contexts.flatMap((c) => (Array.isArray(c?.reviews?.items) ? c.reviews.items : [])) },
  };
  return evidenceIndex(merged, {
    objections: tryJSON(path.join(run, 'evidence', 'pr', 'objections.json')) ?? null,
    commits: [path.join(run, 'recheck', 'evidence', 'probes', 'core', 'commits.out'), path.join(run, 'evidence', 'probes', 'core', 'commits.out')].flatMap(readLines),
  });
}

/** Classified findings for a run, or undefined when findings.json is unusable. */
export function classifyRun(run) {
  const findings = tryJSON(path.join(run, 'work', 'findings.json'));
  if (!Array.isArray(findings)) return undefined;
  return classify(findings, tryJSON(path.join(run, 'evidence', 'pr', 'context.json')));
}

export const counts = (rs) => `${rs.filter((r) => r.disposition === 'post').length} to post, ${rs.filter((r) => r.disposition === 'reviewer').length} reviewer-only, ${rs.filter((r) => r.disposition === 'already-raised').length} already raised`;

function main() {
  const run = process.argv[2];
  if (!run) { console.error('usage: postable.mjs <run-dir>'); process.exit(2); }
  const rs = classifyRun(run);
  if (!rs) { console.error('postable: work/findings.json missing or not a JSON array'); process.exit(1); }
  const doc = {
    post: rs.filter((r) => r.disposition === 'post'),
    reviewer: rs.filter((r) => r.disposition === 'reviewer'),
    already_raised: rs.filter((r) => r.disposition === 'already-raised'),
    unresolved_raised_in: unresolvedRaisedIn(rs),
  };
  fs.writeFileSync(path.join(run, 'work', 'postable.json'), `${JSON.stringify(doc, null, 2)}\n`);
  console.log(counts(rs));
  if (doc.unresolved_raised_in.length) console.log(`${doc.unresolved_raised_in.length} unresolved raised_in (named no review item in the evidence, so suppressed nothing): ${doc.unresolved_raised_in.map((u) => `"${u.title}" -> ${u.raised_in}`).join('; ')}`);
}

// Real paths on both sides: node resolves import.meta.url, but the skill
// is normally reached through a symlink.
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();
