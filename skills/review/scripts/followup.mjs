#!/usr/bin/env node
// followup.mjs — the review skill's follow-up pass, with no model in it.
// When the operator has reviewed a PR's current head and people answered
// since (replies, a re-request, a thread resolved) without a push, the
// question is "what is settled now?", not another review of code that has
// not changed. This gathers exactly what that question needs, and checks the
// answer before anyone reads it.
//
//   followup.mjs gather <owner/repo#N> --out <dir> [--viewer <login>]
//                       [--generation <g>] [--new]
//       one GraphQL read of the PR; writes <dir>/evidence/followup.json and
//       <dir>/evidence/followup.md, and <dir>/state.json at phase
//       `gathered`. The generation is the loop's (--generation, else
//       $HUD_LOOP_GENERATION, which hud loop sets for its acts), else
//       `<head>:followup:<latest activity>`. --new moves an ended follow-up
//       in <dir> to <dir>/history/<stamp>/ first.
//   followup.mjs check <dir>
//       the gates below; one line per gate, exit 0 when all pass.
//   followup.mjs finish <dir>
//       runs check, then records phase `rendered` with the verdict and the
//       gate lines in state.json (the done mark a loop reads).
//   followup.mjs still-waiting <dir>
//       exit 0 while the draft still waits on the operator; 3 (with why)
//       once they posted a review at this head after the draft was written,
//       the PR closed, or its head moved; 1 when GitHub cannot be read.
//
// What is gathered, all since the operator's last review:
//   - that review's body and inline comments, and every thread the operator
//     opened that is in it, still open, or resolved by someone else: the
//     points, numbered p1, p2, ...;
//   - every review, conversation comment and thread comment by another
//     person (not a bot, not the operator), with its author: the new items;
//   - re-requests of the operator's review;
//   - who resolved which thread, flagging a thread the PR's author resolved
//     rather than the reviewer who opened it;
//   - the PR body's edits, and its lines added and removed;
//   - other people's standing objections (scripts/objections.mjs).
// No code is read: the head has not moved, so the code is the code that was
// reviewed. A head that moved since the review is said so, and only a full
// review fits it.
//
// The gates (check):
//   points:     work/followup.md has exactly one table row for each point in
//               evidence/followup.json and none for any other id, each
//               `settled`, `partly settled` or `unanswered`. A settled row
//               links a new item (its URL from the evidence's items, and no
//               other URL) and quotes words that appear in that item's body,
//               after whitespace, quote marks and case are normalized; a
//               partly settled one says what is left
//   flags:      every thread resolved by the author is named under
//               `## Resolved by the author` by its own id (t1, t2, ...) or
//               URL, never by a path two flags could share; an id there that
//               is no flag fails
//   verdict:    `**Verdict** APPROVE | COMMENT | FULL REVIEW`; FULL REVIEW
//               (and only it, when the head moved) needs `## Escalation`
//               saying why; APPROVE needs every point settled
//   names:      work/post.md (for APPROVE or COMMENT) names every login that
//               posted a new item, so post.mjs's new-activity rule is met
//               by construction
//   objections: an APPROVE draft settles each other reviewer's standing
//               objection with `Settles @<login>: <why>`, as post.mjs
//               requires
// check returns {ok, lines, verdict, escalates}: `ok` is the gates alone;
// `verdict` is the draft's verdict as it reads now, and `escalates` is true
// for FULL REVIEW, so a stage can compare it with the recorded verdict.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBotLogin } from './bots.mjs';
import { refusals, settledIn, standingObjections } from './objections.mjs';
import { parseVerdict, verdictLine } from './verdict.mjs';
import { operatorLogin } from './viewer.mjs';

export const HANDLED = 3;
export const STATUSES = ['settled', 'partly settled', 'unanswered'];
export const VERDICTS = ['APPROVE', 'COMMENT', 'FULL REVIEW'];
const PR_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;

/** One bounded read: everything a follow-up weighs, nothing of the code. */
export const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    number url state headRefOid body author { login __typename }
    userContentEdits(last: 20) { nodes { editedAt editor { login } diff } }
    reviews(last: 100) { nodes { author { login __typename } state body submittedAt url commit { oid }
      comments(first: 50) { nodes { path line body url createdAt } } } }
    comments(last: 100) { nodes { author { login __typename } body createdAt url } }
    reviewThreads(last: 100) { nodes { isResolved isOutdated resolvedBy { login } path line
      comments(first: 50) { nodes { author { login __typename } body createdAt url } } } }
    timelineItems(last: 20, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent {
      createdAt actor { login } requestedReviewer { ... on User { login } } } } }
  } }
}`;

const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } };
const person = (a) => Boolean(a?.login) && a.__typename !== 'Bot' && !isBotLogin(a.login);
const firstLine = (s) => String(s ?? '').trim().split('\n')[0].slice(0, 200);
const where = (p, l) => `${p ?? '?'}${l ? `:${l}` : ''}`;

/** Lines of `before` not in `after`, and of `after` not in `before`. A summary, not a patch. */
export function lineDiff(before, after) {
  const a = String(before ?? '').split('\n').map((l) => l.trimEnd());
  const b = String(after ?? '').split('\n').map((l) => l.trimEnd());
  const inA = new Set(a);
  const inB = new Set(b);
  return { removed: a.filter((l) => l && !inB.has(l)), added: b.filter((l) => l && !inA.has(l)) };
}

/**
 * The follow-up document from one GraphQL response. Pure.
 * @returns {object} the document, or `{error}` when there is no review of the operator's to follow up
 */
export function build(data, { viewer = null, generation = null } = {}) {
  const pr = data?.repository?.pullRequest;
  if (!pr) return { error: 'no pull request in the response' };
  const me = viewer ?? operatorLogin() ?? data?.viewer?.login ?? null;
  if (!me) return { error: 'could not tell who the operator is' };
  const author = pr.author?.login ?? null;
  const reviews = pr.reviews?.nodes ?? [];
  const mine = reviews.filter((r) => r.author?.login === me && r.state !== 'PENDING').sort((x, y) => String(x.submittedAt).localeCompare(String(y.submittedAt)));
  const last = mine.at(-1);
  if (!last) return { error: `${me} has not reviewed this pull request: nothing to follow up` };
  const since = last.submittedAt;
  const head = pr.headRefOid;
  const lastUrls = new Set((last.comments?.nodes ?? []).map((c) => c.url).filter(Boolean));

  const threads = (pr.reviewThreads?.nodes ?? []).map((t) => {
    const cs = t.comments?.nodes ?? [];
    const opener = cs[0]?.author?.login ?? null;
    return {
      path: t.path ?? null, line: t.line ?? null, resolved: Boolean(t.isResolved), outdated: Boolean(t.isOutdated),
      resolved_by: t.resolvedBy?.login ?? null, opener, opener_bot: !person(cs[0]?.author) && Boolean(opener),
      url: cs[0]?.url ?? null, at: cs[0]?.createdAt ?? null, text: cs[0]?.body ?? '',
      comments: cs.map((c) => ({ by: c.author?.login ?? null, person: person(c.author), at: c.createdAt, body: c.body ?? '', url: c.url ?? null })),
    };
  });

  // The points: the review's own body, then every thread of the operator's
  // still in play. One resolved by the operator was settled before.
  const points = [];
  if (String(last.body ?? '').trim()) points.push({ kind: 'review', text: last.body.trim(), url: last.url ?? null, at: since });
  for (const t of threads) {
    if (t.opener !== me) continue;
    const inLast = lastUrls.has(t.url);
    const byOther = t.resolved && t.resolved_by && t.resolved_by !== me;
    if (!inLast && t.resolved && !byOther) continue;
    points.push({
      kind: 'thread', path: t.path, line: t.line, text: t.text, url: t.url, at: t.at, in_last_review: inLast,
      resolved: t.resolved, resolved_by: t.resolved_by, resolved_by_author: Boolean(t.resolved && t.resolved_by && t.resolved_by === author),
      outdated: t.outdated,
      replies_since: t.comments.filter((c) => c.person && c.by !== me && c.at > since).map(({ by, at, body, url }) => ({ by, at, body, url })),
    });
  }
  points.forEach((p, i) => (p.id = `p${i + 1}`));

  const items = [
    ...reviews.filter((r) => person(r.author) && r.author.login !== me && r.state !== 'PENDING' && r.submittedAt > since)
      .map((r) => ({ kind: 'review', by: r.author.login, at: r.submittedAt, state: r.state, body: r.body ?? '', url: r.url ?? null, head: r.commit?.oid ?? null })),
    ...(pr.comments?.nodes ?? []).filter((c) => person(c.author) && c.author.login !== me && c.createdAt > since)
      .map((c) => ({ kind: 'comment', by: c.author.login, at: c.createdAt, body: c.body ?? '', url: c.url ?? null })),
    ...threads.flatMap((t) => t.comments.filter((c) => c.person && c.by !== me && c.at > since)
      .map((c) => ({ kind: 'thread', by: c.by, at: c.at, body: c.body, url: c.url, path: t.path, line: t.line, opener: t.opener }))),
  ].sort((x, y) => String(x.at).localeCompare(String(y.at)));

  const rerequests = (pr.timelineItems?.nodes ?? [])
    .filter((e) => e?.requestedReviewer?.login === me && e.createdAt > since)
    .map((e) => ({ at: e.createdAt, by: e.actor?.login ?? null }));

  // A thread resolved by the PR's author rather than the reviewer who opened
  // it: the author decided the point was settled. Flagged whoever opened it.
  const resolutions = threads.filter((t) => t.resolved && t.resolved_by)
    .map((t) => ({ path: t.path, line: t.line, opener: t.opener, resolved_by: t.resolved_by, by_author: t.resolved_by === author && t.opener !== author, url: t.url }));
  const flags = resolutions.filter((r) => r.by_author)
    .map((r, i) => ({ id: `t${i + 1}`, ...r, text: `${where(r.path, r.line)}: opened by ${r.opener ?? '?'}, resolved by the author ${r.resolved_by}` }));

  // The PR body: its text as of the review (the last edit at or before it)
  // against now. GitHub keeps the text of each edit, not a patch.
  const edits = (pr.userContentEdits?.nodes ?? []).filter((e) => e?.editedAt).sort((x, y) => String(x.editedAt).localeCompare(String(y.editedAt)));
  const after = edits.filter((e) => e.editedAt > since);
  const then = edits.filter((e) => e.editedAt <= since).at(-1);
  const body = after.length === 0
    ? { changed: false, edits: [] }
    : {
        changed: true,
        edits: after.map((e) => ({ at: e.editedAt, by: e.editor?.login ?? null })),
        ...(then && typeof then.diff === 'string' ? lineDiff(then.diff, pr.body) : { removed: null, added: null, note: 'the text as of the review is not available; read the body as it is now' }),
        now: String(pr.body ?? ''),
      };

  const objections = standingObjections({
    reviews: reviews.map((r) => ({ login: r.author?.login ?? null, state: r.state, at: r.submittedAt, commit: r.commit?.oid ?? null, url: r.url ?? null, bot: !person(r.author) })),
    threads: threads.map((t) => ({ login: t.opener, resolved: t.resolved, outdated: t.outdated, path: t.path, line: t.line, url: t.url, at: t.at, bot: t.opener_bot })),
    viewer: me, author, head,
  });

  const latest = [...items.map((i) => i.at), ...rerequests.map((r) => r.at)].sort().at(-1) ?? since;
  const repo = data?.repository?.nameWithOwner ?? null;
  return {
    schema: 'review.followup/1',
    repo, pr: pr.number, url: pr.url ?? null, state: pr.state ?? null, head, author, viewer: me,
    generation: generation || `${head}:followup:${latest}`,
    since,
    same_head: last.commit?.oid === head,
    last_review: {
      state: last.state, at: since, url: last.url ?? null, head: last.commit?.oid ?? null, body: last.body ?? '',
      comments: (last.comments?.nodes ?? []).map((c) => ({ path: c.path ?? null, line: c.line ?? null, body: c.body ?? '', url: c.url ?? null })),
    },
    points, items, rerequests, resolutions, flags, body, objections,
    // Every login whose new item the draft must name: post.mjs refuses a
    // body that does not name a person who reviewed or opened a thread since.
    logins: [...new Set(items.map((i) => i.by))].sort(),
  };
}

/** The follow-up document as the model reads it. */
export function render(doc) {
  const out = [];
  const q = (s) => String(s ?? '').trim().split('\n').map((l) => `> ${l}`).join('\n');
  out.push(`# Follow-up: ${doc.repo ?? ''}#${doc.pr} at ${String(doc.head).slice(0, 12)}`, '');
  if (!doc.same_head) out.push(`**The head moved** since your review (${String(doc.last_review.head).slice(0, 12)} -> ${String(doc.head).slice(0, 12)}). A follow-up reads replies, not code: the verdict is FULL REVIEW.`, '');
  out.push(`## Your last review: ${doc.last_review.state}, ${doc.since}`, doc.last_review.url ?? '', '');
  if (doc.last_review.body.trim()) out.push(q(doc.last_review.body), '');
  for (const c of doc.last_review.comments) out.push(`- ${where(c.path, c.line)}: ${firstLine(c.body)}`);
  out.push('', '## Points', '');
  if (!doc.points.length) out.push('(none: the review had no body and no thread of yours is in play)');
  for (const p of doc.points) {
    const state = p.kind === 'review' ? 'review body' : `${where(p.path, p.line)}, ${p.resolved ? `resolved by ${p.resolved_by}${p.resolved_by_author ? ' (the author)' : ''}` : 'open'}${p.outdated ? ', outdated' : ''}`;
    out.push(`### ${p.id} (${state})`, p.url ?? '', q(p.text), '');
    for (const r of p.replies_since ?? []) out.push(`- reply by ${r.by}, ${r.at}: ${r.url ?? ''}`, q(r.body), '');
  }
  out.push('## New since your review', '');
  if (!doc.items.length) out.push('(none)');
  for (const i of doc.items) {
    const head = i.kind === 'review' ? `review by ${i.by} (${i.state})` : i.kind === 'thread' ? `thread comment by ${i.by} at ${where(i.path, i.line)}` : `comment by ${i.by}`;
    out.push(`- ${head}, ${i.at}: ${i.url ?? ''}`);
    if (String(i.body).trim()) out.push(q(i.body));
  }
  out.push('', '## Re-requests', '', ...(doc.rerequests.length ? doc.rerequests.map((r) => `- ${r.at} by ${r.by ?? '?'}`) : ['(none)']));
  out.push('', '## Resolved by the author', '', ...(doc.flags.length ? doc.flags.map((f) => `- ${f.id ?? ''} ${f.text} ${f.url ?? ''}`) : ['(none)']));
  out.push('', '## Who resolved what', '', ...(doc.resolutions.length ? doc.resolutions.map((r) => `- ${where(r.path, r.line)}: opened by ${r.opener ?? '?'}, resolved by ${r.resolved_by}`) : ['(none)']));
  out.push('', '## PR body since your review', '');
  if (!doc.body.changed) out.push('unchanged');
  else {
    out.push(`edited ${doc.body.edits.map((e) => `${e.at} by ${e.by ?? '?'}`).join('; ')}`);
    if (doc.body.note) out.push(doc.body.note, '', q(doc.body.now));
    else out.push(...doc.body.removed.map((l) => `- ${l}`), ...doc.body.added.map((l) => `+ ${l}`));
  }
  out.push('', '## Standing objections from others', '', ...(doc.objections.length ? doc.objections.map((o) => `- ${o.login}: ${o.kind === 'changes_requested' ? 'changes requested' : `open thread at ${where(o.path, o.line)}`} ${o.url ?? ''}`) : ['(none)']));
  out.push('', `## The draft must name: ${doc.logins.length ? doc.logins.join(', ') : '(no one)'}`, '');
  return out.join('\n');
}

function gh(args) {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const writeState = (dir, s) => fs.writeFileSync(path.join(dir, 'state.json'), `${JSON.stringify(s, null, 2)}\n`);

/** Reads the PR and writes the follow-up's evidence and its state at `gathered`. */
export function gather(ref, { out, viewer = null, generation = process.env.HUD_LOOP_GENERATION || null, fresh = false, runGh = gh, now = () => new Date().toISOString() } = {}) {
  const m = PR_REF.exec(ref ?? '');
  if (!m) return { ok: false, reason: `a PR is owner/repo#N, not ${ref}` };
  if (!out) return { ok: false, reason: 'give --out <dir>' };
  const prior = readJSON(path.join(out, 'state.json'));
  if (prior && fresh) {
    const dest = path.join(out, 'history', String(prior.ended ?? prior.started ?? now()).replace(/[^0-9A-Za-z]/g, ''));
    fs.mkdirSync(dest, { recursive: true });
    for (const f of ['state.json', 'evidence', 'work']) if (fs.existsSync(path.join(out, f))) fs.renameSync(path.join(out, f), path.join(dest, f));
  }
  const r = runGh(['api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${m[1]}`, '-f', `name=${m[2]}`, '-F', `number=${m[3]}`]);
  if (r.status !== 0) return { ok: false, reason: `gh: ${r.stderr.trim().split('\n').pop() || 'failed'}` };
  let data;
  try {
    data = JSON.parse(r.stdout).data;
  } catch {
    return { ok: false, reason: 'gh printed no JSON' };
  }
  if (data?.repository) data.repository.nameWithOwner = `${m[1]}/${m[2]}`;
  const doc = build(data, { viewer, generation });
  if (doc.error) return { ok: false, reason: doc.error };
  fs.mkdirSync(path.join(out, 'evidence'), { recursive: true });
  fs.mkdirSync(path.join(out, 'work'), { recursive: true });
  fs.writeFileSync(path.join(out, 'evidence', 'followup.json'), `${JSON.stringify(doc, null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'evidence', 'followup.md'), render(doc));
  writeState(out, { schema: 'review.followup-state/1', mode: 'followup', repo: doc.repo, pr: doc.pr, head: doc.head, viewer: doc.viewer, followup: doc.generation, since: doc.since, phase: 'gathered', verdict: null, gates: null, started: now(), ended: null });
  return { ok: true, doc };
}

/** The draft's table rows: `{id, status, evidence}` per row whose first cell names a point. */
export function pointRows(md) {
  const rows = [];
  for (const l of String(md ?? '').split('\n')) {
    if (!l.trim().startsWith('|')) continue;
    const cells = l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const id = cells[0]?.match(/^\**\s*(p\d+)\b/i)?.[1]?.toLowerCase();
    if (!id) continue;
    rows.push({ id, status: String(cells[1] ?? '').replace(/\*/g, '').trim().toLowerCase(), evidence: cells.slice(2).join(' | ').trim() });
  }
  return rows;
}

// The draft's verdict: verdict.mjs's parser (the first whole uppercase token
// after `**Verdict**` on the verdict line), plus the one token only a
// follow-up has, FULL REVIEW, taken when it comes first on that line. A
// token of the full review's (REQUEST_CHANGES, PRELIMINARY) is returned as
// read, and the verdict gate refuses it.
const MARK = '**Verdict**';
const FULL_REVIEW = /(?<![\w])FULL REVIEW(?![\w])/;
export function readVerdict(md) {
  const line = verdictLine(md);
  if (line === null) return null;
  const after = line.slice(line.indexOf(MARK) + MARK.length);
  const shared = parseVerdict(md);
  const full = after.search(FULL_REVIEW);
  const sharedAt = shared ? after.search(new RegExp(`(?<![\\w])${shared}(?![\\w])`)) : -1;
  return full >= 0 && (sharedAt < 0 || full < sharedAt) ? 'FULL REVIEW' : shared;
}
// A quote is "..." or “...”, three characters or more; a URL ends at
// whitespace or a closing bracket, less trailing punctuation.
const quotesIn = (s) => [...String(s ?? '').matchAll(/"([^"]{3,})"|“([^”]{3,})”/g)].map((m) => m[1] ?? m[2]);
const urlsIn = (s) => [...String(s ?? '').matchAll(/https?:\/\/[^\s)<>\]]+/g)].map((m) => m[0].replace(/[.,;:!?'"”’]+$/, ''));
/** Whitespace collapsed, curly quotes straightened, lowercased: how a quote is matched to a body. */
export const normalize = (s) => String(s ?? '').replace(/[“”„‟″]/g, '"').replace(/[‘’‚‛′]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
/** A flag's id: from the evidence, else its place among the flags (an older followup.json). */
const flagId = (f, i) => f.id ?? `t${i + 1}`;
const flagToken = /(?<![\w/.-])(t\d+)(?![\w/.-])/gi;
const section = (md, title) => {
  const m = String(md ?? '').match(new RegExp(`^##\\s+${title}\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'im'));
  return m ? m[1].trim() : null;
};
const names = (body, login) => new RegExp(`(^|[^\\w-])@?${login.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(body);

/** The gates over a follow-up directory: `{ok, lines, verdict, escalates}`. */
export function check(dir) {
  const lines = [];
  const gate = (name, problems) => {
    lines.push(problems.length ? `${name}: fail — ${problems.join('; ')}` : `${name}: ok`);
    return problems.length === 0;
  };
  const doc = readJSON(path.join(dir, 'evidence', 'followup.json'));
  const md = readText(path.join(dir, 'work', 'followup.md'));
  const post = readText(path.join(dir, 'work', 'post.md'))?.trim() ?? '';
  if (!doc) return { ok: false, lines: ['input: fail — no evidence/followup.json; run gather first'], verdict: null, escalates: false };
  if (!md) return { ok: false, lines: ['input: fail — no work/followup.md'], verdict: null, escalates: false };
  const verdict = readVerdict(md);
  const rows = pointRows(md);
  const known = new Set(doc.points.map((p) => p.id));
  const byId = new Map();
  for (const r of rows) byId.set(r.id, [...(byId.get(r.id) ?? []), r]);
  const row = (id) => (byId.get(id)?.length === 1 ? byId.get(id)[0] : undefined);
  const itemBody = new Map((doc.items ?? []).filter((i) => i.url).map((i) => [i.url, normalize(i.body)]));
  const results = [];

  const pp = [];
  for (const [id, rs] of byId) {
    if (!known.has(id)) pp.push(`${id} is not a point in evidence/followup.json`);
    else if (rs.length > 1) pp.push(`${id} has ${rs.length} rows`);
  }
  for (const p of doc.points) {
    if (!byId.has(p.id)) { pp.push(`${p.id} has no row`); continue; }
    const r = row(p.id);
    if (!r) continue;
    if (!STATUSES.includes(r.status)) pp.push(`${p.id} is "${r.status}", not one of ${STATUSES.join(', ')}`);
    else if (r.status === 'settled') pp.push(...settledProblems(p.id, r.evidence, itemBody));
    else if (r.status === 'partly settled' && !r.evidence) pp.push(`${p.id} is partly settled without saying what is left`);
  }
  results.push(gate('points', pp));

  const fp = [];
  const flags = (doc.flags ?? []).map((f, i) => ({ ...f, id: flagId(f, i) }));
  const s = section(md, 'Resolved by the author');
  if (flags.length && !s) fp.push('no `## Resolved by the author` section');
  else if (s) {
    const ids = new Set([...s.matchAll(flagToken)].map((m) => m[1].toLowerCase()));
    const urls = new Set(urlsIn(s));
    for (const f of flags) if (!ids.has(f.id) && !(f.url && urls.has(f.url))) fp.push(`${f.id} ${where(f.path, f.line)} (resolved by ${f.resolved_by}) is not named there`);
    const flagIds = new Set(flags.map((f) => f.id));
    for (const id of ids) if (!flagIds.has(id)) fp.push(`${id} is not an author-resolved thread in evidence/followup.json`);
  }
  results.push(gate('flags', fp));

  const vp = [];
  if (!verdict) vp.push(`no \`**Verdict** ${VERDICTS.join(' | ')}\` line`);
  else if (!VERDICTS.includes(verdict)) vp.push(`${verdict} is not a follow-up verdict; give one of ${VERDICTS.join(', ')}`);
  else {
    if (!doc.same_head && verdict !== 'FULL REVIEW') vp.push('the head moved since the review: only FULL REVIEW fits');
    if (verdict === 'FULL REVIEW' && !section(md, 'Escalation')) vp.push('FULL REVIEW without a `## Escalation` section saying why');
    if (verdict === 'APPROVE') for (const p of doc.points) if (row(p.id) && row(p.id).status !== 'settled') vp.push(`APPROVE over ${p.id}, which is ${row(p.id).status}`);
  }
  results.push(gate('verdict', vp));

  const np = [];
  if (verdict === 'APPROVE' || verdict === 'COMMENT') {
    if (!post) np.push('no work/post.md');
    else for (const who of doc.logins) if (!names(post, who)) np.push(`work/post.md does not name ${who}, who posted since the review`);
  }
  results.push(gate('names', np));

  // A follow-up posts only as a COMMENT (post.mjs FOLLOWUP_CAP), and the
  // policy's changes-requested opt-in guards approvals alone: here a Settles
  // line settles a changes-requested as it always has.
  const op = verdict === 'APPROVE' && post ? refusals(settledIn(post, doc.objections, { settlesChangesRequested: true }).unsettled) : [];
  results.push(gate('objections', op));
  return { ok: results.every(Boolean), lines, verdict, escalates: verdict === 'FULL REVIEW' };
}

/**
 * What is wrong with a settled row's evidence: it must link at least one new
 * item from evidence/followup.json and quote at least once, every quote found
 * in the body of a new item it links. Other links (a code line, a commit) may
 * sit beside it, but they settle nothing: a quote from them, or from a new
 * item the row does not link, does not count.
 */
function settledProblems(id, evidence, itemBody) {
  const out = [];
  const urls = [...new Set(urlsIn(evidence))];
  const qs = quotesIn(evidence);
  if (!qs.length) out.push(`${id} is settled without quoting its evidence ("...")`);
  const bodies = urls.filter((u) => itemBody.has(u)).map((u) => itemBody.get(u));
  if (!bodies.length) {
    out.push(urls.length
      ? `${id} links ${urls.join(', ')}, none of which is a new item in evidence/followup.json`
      : `${id} is settled without linking the new item that settles it`);
    return out;
  }
  for (const q of qs) if (!bodies.some((b) => b.includes(normalize(q)))) out.push(`${id} quotes "${q.trim()}", which is not in the item it links`);
  return out;
}

/** check, then the state at `rendered` with the verdict and the gate lines. */
export function finish(dir, { now = () => new Date().toISOString() } = {}) {
  const r = check(dir);
  const s = readJSON(path.join(dir, 'state.json')) ?? {};
  writeState(dir, { ...s, phase: 'rendered', verdict: r.verdict, escalates: r.escalates, gates: r.lines, ended: now() });
  return r;
}

/** Whether the draft still waits on the operator. `{waiting, why}` or `{error}`. */
export function stillWaiting(dir, { runGh = gh } = {}) {
  const s = readJSON(path.join(dir, 'state.json'));
  if (!s?.repo || !s?.pr || !s?.head) return { error: 'the follow-up names no repo, pr and head' };
  if (s.phase === 'posted') return { waiting: false, why: 'posted' };
  const r = runGh(['pr', 'view', String(s.pr), '-R', s.repo, '--json', 'state,headRefOid,reviews']);
  let live;
  try {
    live = r.status === 0 ? JSON.parse(r.stdout) : null;
  } catch {
    live = null;
  }
  if (!live) return { error: `could not read the PR: ${r.stderr.trim().split('\n').pop() || 'gh failed'}` };
  if (live.state !== 'OPEN') return { waiting: false, why: `the PR is ${String(live.state).toLowerCase()}` };
  if (live.headRefOid !== s.head) return { waiting: false, why: `the head moved to ${String(live.headRefOid).slice(0, 12)}` };
  const after = s.ended ?? s.started ?? s.since;
  const mine = (live.reviews ?? []).filter((v) => v?.author?.login === s.viewer && v.state !== 'PENDING' && v.commit?.oid === s.head && String(v.submittedAt) > String(after));
  if (mine.length) return { waiting: false, why: `you posted ${mine.at(-1).state} at this head after the draft` };
  return { waiting: true };
}

function main(argv) {
  const [verb, a, ...rest] = argv;
  const flag = (name) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (verb === 'gather') {
    const r = gather(a, { out: flag('--out'), viewer: flag('--viewer') ?? null, generation: flag('--generation') ?? process.env.HUD_LOOP_GENERATION ?? null, fresh: rest.includes('--new') });
    if (!r.ok) { console.error(`followup: ${r.reason}`); return 1; }
    console.log(`gathered ${r.doc.points.length} point(s), ${r.doc.items.length} new item(s) from ${r.doc.logins.join(', ') || 'no one'}; generation ${r.doc.generation}${r.doc.same_head ? '' : '; THE HEAD MOVED: full review'}`);
    return 0;
  }
  if (verb === 'check' || verb === 'finish') {
    if (!a) { console.error(`usage: followup.mjs ${verb} <dir>`); return 2; }
    const r = verb === 'check' ? check(a) : finish(a);
    for (const l of r.lines) console.log(l);
    return r.ok ? 0 : 1;
  }
  if (verb === 'still-waiting') {
    if (!a) { console.error('usage: followup.mjs still-waiting <dir>'); return 2; }
    const r = stillWaiting(a);
    if (r.error) { console.error(`still-waiting: ${r.error}`); return 1; }
    console.log(r.waiting ? 'waiting' : r.why);
    return r.waiting ? 0 : HANDLED;
  }
  console.error('usage: followup.mjs gather <owner/repo#N> --out <dir> [--viewer <login>] [--generation <g>] [--new] | check <dir> | finish <dir> | still-waiting <dir>');
  return 2;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
