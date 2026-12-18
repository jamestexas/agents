#!/usr/bin/env node
// prior-context.mjs — what an earlier review of this PR concluded and told the
// author, gathered by script so a re-review starts from it instead of from
// memory or this conversation.
//
//   prior-context.mjs <run> head    print the head the last review saw (empty
//                                   when there is none); pass it as --since
//   prior-context.mjs <run> write [--engage]
//                                   copy the last review's findings, posted
//                                   body and verdict into <run>/evidence/prior/
//                                   and print the whole {{THREADS}} list: one
//                                   line per prior finding, legacy artifact,
//                                   thread and review (see below)
//
//   prior-context.mjs <run> reuse <live head> [--fresh] [--deep] [--engage]
//                                   before anything else: exit 0 and print
//                                   `reuse: <verdict> at <head> ...` when the
//                                   run in <run> already ended, rendered, at
//                                   <live head>; exit 1 (`no reuse: why`)
//                                   otherwise. A head reviewed once is not
//                                   reviewed again, unless --fresh or --deep
//                                   is given: then exit 1 with `no reuse:
//                                   --fresh forces a full run; ...`, the
//                                   reason state.mjs init records as fresh=.
//                                   --engage alone does not override; an
//                                   unknown flag exits 2.
//   prior-context.mjs <run> plan [--json]
//                                   after `write`: print `prior-only: why` or
//                                   `full: why` (see below); with --json, the
//                                   plan as data: {plan, reason, standing}
//                                   where standing maps each non-bot login to
//                                   its latest review position.
//
// prior-only is the narrow re-review for "is my blocker fixed?": every one
// of these must hold, or the re-review is full.
//   - the last run was posted, and its findings include a Blocking one;
//   - the operator's latest review on GitHub is that posted one, made at the
//     last run's head (a review posted by hand or since has no local
//     findings to check);
//   - no other person's latest position (the last APPROVED,
//     CHANGES_REQUESTED or DISMISSED review they left; COMMENTED takes none)
//     is CHANGES_REQUESTED: an approval they later took back does not count;
//   - another person (not the author, the operator or a bot, by bots.mjs)
//     whose latest position is APPROVED approved the live head;
//   - since-last-review ran, the head moved, history was not rewritten, and
//     the probe's own metadata (since-last-review.meta.json) says it did not
//     cut its output at the 3000-line limit.
// A prior-only run is notify-only: post.mjs never posts it.
//
// Run `head` after `state.mjs init --pending --new` (which archives the ended
// run and appends its history line) and before review-evidence.sh; run `write`
// after review-evidence.sh, since that script owns evidence/.
//
// Two sources, newest first:
//   1. runs/history.jsonl's last line and its archive: the /review run before
//      this one. Its work/findings.json, work/post.md and work/summary.md.
//   2. Legacy artifacts in the PR folder that no history line accounts for:
//      structural-review.md, structural-post.md, and a review.md written before
//      the folder had any /review run. They have no machine-readable findings,
//      so each becomes one row asking whether what it raised still holds.
//
// A prior finding is `posted` only when both hold: the last run has a posted
// record (its history line's or archived state.json's `posted.url`), and the
// finding was public under that run's classification (postable.mjs over the
// archived findings and PR context, the same call post.mjs stages with).
// Reviewer-only and already-raised findings are `not posted`. A run with an
// explicit `posted: null` posted nothing. When neither can be proven (a
// history line from before posts were recorded, or a posted run whose archive
// holds no PR context or postable.json) a finding is `publication unknown`,
// never posted: an archived post.md is rendered before anything is sent, and
// proves nothing about what the author saw.
//
// Threads and reviews come from evidence/pr/context.json. On a first review
// they are listed only under --engage. On a re-review they are always listed,
// cut to what the last run did not already settle: unresolved threads, threads
// resolved with a comment after the last run ended (a resolve is not a fix),
// and reviews submitted after it. Re-listing every past review re-asks settled
// history and spends the readers on it.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isBot } from './bots.mjs';
import { classify } from './postable.mjs';

/** The line count since-last-review's range-diff is cut at (review-evidence.sh). */
export const DELTA_LIMIT = 3000;

const tryJSON = (s) => { try { return JSON.parse(s); } catch { return null; } };
const readJSON = (p) => tryJSON(fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const tarBin = () => ['tar', '/usr/bin/tar', '/bin/tar'].find((b) => !spawnSync(b, ['--version']).error) ?? 'tar';

/** runs/history.jsonl's usable lines, oldest first. */
export function readHistory(run) {
  const historyFile = path.join(run, 'runs', 'history.jsonl');
  return fs.existsSync(historyFile)
    ? fs.readFileSync(historyFile, 'utf8').split('\n').filter(Boolean).map(tryJSON).filter((h) => h && typeof h.archive === 'string')
    : [];
}

/** A reader for members of one history line's archive: text, or null. */
export function archiveReader(run, line) {
  const bin = tarBin();
  return (member) => {
    if (!line?.archive) return null;
    const r = spawnSync(bin, ['-xzOf', path.join(run, line.archive), member], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout : null;
  };
}

/**
 * The posted record of the last run: its history line's `posted`, else its
 * archived state.json's. `known` is false when neither records the field at
 * all (a run from before posts were recorded).
 */
export function postedRecord(line, fromArchive) {
  if (line?.posted?.url) return { record: line.posted, known: true };
  const st = tryJSON(fromArchive('state.json') ?? '');
  if (st?.posted?.url) return { record: st.posted, known: true };
  const known = (line && Object.hasOwn(line, 'posted')) || (st != null && Object.hasOwn(st, 'posted'));
  return { record: null, known };
}

const findingKey = (f) => `${f?.title ?? ''}\u0000${f?.file_line ?? ''}`;

/**
 * Whether the author was shown each archived finding.
 * @returns {{basis: string, posted: object|null, findings: {title: string, file_line: string|null, status: 'posted'|'not posted'|'unknown', why: string}[]}}
 */
export function publication(findings, { record, known }, fromArchive) {
  const row = (f, status, why) => ({ title: String(f?.title ?? '').split('\n')[0], file_line: f?.file_line ?? null, status, why });
  if (!record) {
    const status = known ? 'not posted' : 'unknown';
    const why = known ? 'the run recorded no post' : 'the run predates posted records';
    return { basis: why, posted: null, findings: findings.map((f) => row(f, status, why)) };
  }
  const context = tryJSON(fromArchive('evidence/pr/context.json') ?? '');
  if (context) {
    const rs = classify(findings, context);
    return {
      basis: 'posted record + postable classification against the archived PR context',
      posted: record,
      findings: rs.map((r) => (r.disposition === 'post'
        ? row(r, 'posted', 'public in the posted run')
        : row(r, 'not posted', `${r.disposition} in the posted run`))),
    };
  }
  const saved = tryJSON(fromArchive('work/postable.json') ?? '');
  if (saved && Array.isArray(saved.post)) {
    const pub = new Set(saved.post.map(findingKey));
    return {
      basis: 'posted record + the archived work/postable.json',
      posted: record,
      findings: findings.map((f) => (pub.has(findingKey(f)) ? row(f, 'posted', 'public in the posted run') : row(f, 'not posted', 'held back in the posted run'))),
    };
  }
  return {
    basis: 'posted record, but no PR context or postable.json in the archive to classify against',
    posted: record,
    findings: findings.map((f) => (f?.audience === 'reviewer'
      ? row(f, 'not posted', 'reviewer-only')
      : row(f, 'unknown', 'no classification in the archive'))),
  };
}

const POSITION = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

/**
 * Each non-bot login's latest review position from pr-context's reviews:
 * the last APPROVED, CHANGES_REQUESTED or DISMISSED review by `at` (COMMENTED
 * and PENDING take none). A bot, by bots.mjs's predicate, has no position.
 * @returns {Map<string, {login: string, state: string, commit: string|null, at: string|null, url: string|null}>}
 */
export function latestPositions(reviews = []) {
  const byAt = (a, b) => String(a.at ?? '').localeCompare(String(b.at ?? ''));
  const out = new Map();
  for (const r of [...reviews].filter((x) => x && (x.kind ?? 'review') === 'review' && x.author).sort(byAt)) {
    if (isBot(r)) continue;
    const state = String(r.state ?? '').toUpperCase();
    if (!POSITION.has(state)) continue;
    out.set(r.author, { login: r.author, state, commit: r.commit ?? null, at: r.at ?? null, url: r.url ?? null });
  }
  return out;
}

/**
 * Whether this re-review is prior-only or full, as data.
 * @returns {{plan: 'prior-only'|'full', reason: string, standing: Record<string, string>}}
 */
export function planPrior(run) {
  const history = readHistory(run);
  const last = history.at(-1) ?? null;
  const ctx = readJSON(path.join(run, 'evidence', 'pr', 'context.json'));
  const reviews = (ctx?.reviews?.items ?? []).filter((r) => r.kind === 'review');
  const positions = latestPositions(reviews);
  const standing = Object.fromEntries([...positions].map(([k, v]) => [k, v.state]));
  const say = (plan, reason) => ({ plan, reason, standing });
  if (!last) return say('full', 'no earlier run to check against');
  const fromArchive = archiveReader(run, last);
  const { record } = postedRecord(last, fromArchive);
  if (!record) return say('full', 'the last run was not posted, so there is no review on GitHub to check');
  const prior = readJSON(path.join(run, 'evidence', 'prior', 'findings.json'))
    ?? tryJSON(fromArchive('work/findings.json') ?? '') ?? [];
  if (!prior.some((f) => f.tag === 'Blocking')) return say('full', 'the last run had no Blocking finding');
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  const live = readJSON(path.join(run, 'evidence', 'target.json'))?.head ?? s.head;
  const viewer = s.viewer;
  const author = ctx?.pr?.author ?? s.author;
  if (!ctx || !viewer || !live) return say('full', 'the PR context, the operator or the live head is unknown');
  const mine = reviews.filter((r) => r.author === viewer).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const latest = mine.at(-1);
  if (!latest || latest.url !== record.url) return say('full', `the operator's latest review (${latest?.url ?? 'none'}) is not the one this run posted (${record.url})`);
  if (latest.commit !== last.head) return say('full', `the operator's posted review was made at ${latest.commit ?? 'an unknown commit'}, not ${last.head}`);
  const others = [...positions.values()].filter((p) => p.login !== viewer && p.login !== author);
  const blocked = others.filter((p) => p.state === 'CHANGES_REQUESTED');
  if (blocked.length) return say('full', `${blocked.map((p) => `${p.login}'s latest position is CHANGES_REQUESTED${p.commit ? ` at ${p.commit}` : ''}`).join('; ')}`);
  const approved = others.find((p) => p.state === 'APPROVED' && p.commit === live);
  if (!approved) return say('full', `nobody else approved ${live}`);
  const manifest = readJSON(path.join(run, 'evidence', 'manifest.json'));
  const probe = (manifest?.probes ?? []).find((p) => p.name === 'core/since-last-review');
  if (probe?.status !== 'RAN') return say('full', `since-last-review is ${probe?.status ?? 'missing'}`);
  const probes = path.join(run, 'evidence', 'probes', 'core');
  const delta = fs.readFileSync(path.join(probes, 'since-last-review.out'), 'utf8');
  if (/^none: the head has not moved/m.test(delta)) return say('full', 'the head has not moved, so there is no delta to check the blockers against');
  if (/^## history rewritten/m.test(delta)) return say('full', 'history was rewritten since the last review, so the delta cannot be trusted');
  const meta = readJSON(path.join(probes, 'since-last-review.meta.json'));
  if (typeof meta?.truncated !== 'boolean') return say('full', 'since-last-review records no truncation flag (since-last-review.meta.json), so the delta may be cut');
  if (meta.truncated) return say('full', `since-last-review is truncated at its ${meta.limit ?? DELTA_LIMIT}-line limit`);
  return say('prior-only', `${approved.login} approved ${live}; the posted blocking review at ${last.head} is checked against the delta`);
}

const STATUS_WORD = { posted: 'posted', 'not posted': 'not posted', unknown: 'publication unknown' };

/**
 * The {{THREADS}} entries, each {kind, source_id, text}, in print order.
 * With write, also copies the last run into <run>/evidence/prior/.
 * kind: prior-finding | prior-legacy | thread | review.
 */
export function gather(run, { engage = false, write = false } = {}) {
  const history = readHistory(run);
  const last = history.at(-1) ?? null;
  const out = path.join(run, 'evidence', 'prior');
  if (write) fs.mkdirSync(out, { recursive: true });
  const entries = [];

  if (last) {
    const fromArchive = archiveReader(run, last);
    const findings = tryJSON(fromArchive('work/findings.json') ?? '') ?? [];
    const rec = postedRecord(last, fromArchive);
    const pub = publication(findings, rec, fromArchive);
    if (write) {
      const post = fromArchive('work/post.md');
      const summary = fromArchive('work/summary.md');
      const meta = {
        head: last.head ?? null, mode: last.mode ?? null, verdict: last.verdict ?? null, ended: last.ended ?? null,
        posted: rec.record ?? last.posted ?? null, archive: last.archive, findings: findings.length, publication: pub,
      };
      fs.writeFileSync(path.join(out, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
      fs.writeFileSync(path.join(out, 'findings.json'), `${JSON.stringify(findings, null, 2)}\n`);
      // post.md is what the author was answering only when it was sent.
      if (post && rec.record) fs.writeFileSync(path.join(out, 'post.md'), post);
      if (summary) fs.writeFileSync(path.join(out, 'summary.md'), summary);
    }
    findings.forEach((f, i) => {
      const status = pub.findings[i]?.status ?? 'unknown';
      entries.push({
        kind: 'prior-finding', source_id: `prior:${i + 1}`, status,
        text: `- prior finding [${f.tag ?? '?'}] ${f.file_line ?? '?'} — ${String(f.title ?? '').split('\n')[0]} (${STATUS_WORD[status]})`,
      });
    });
  }

  // The PR folder is raw/'s parent. A review.md there belongs to /review once any
  // history line exists; before that it is a hand-composed review.
  const prDir = path.dirname(path.resolve(run));
  const legacy = ['structural-review.md', 'structural-post.md'];
  if (history.length === 0) legacy.push('review.md');
  for (const name of legacy) {
    const src = path.join(prDir, name);
    if (!fs.existsSync(src)) continue;
    if (write) {
      fs.mkdirSync(path.join(out, 'legacy'), { recursive: true });
      fs.copyFileSync(src, path.join(out, 'legacy', name));
    }
    entries.push({ kind: 'prior-legacy', source_id: `prior-legacy:${name}`, text: `- prior review (legacy) evidence/prior/legacy/${name} — does what it raised still hold at this head` });
  }

  if (write && entries.length === 0) fs.rmSync(out, { recursive: true, force: true });

  const ctx = readJSON(path.join(run, 'evidence', 'pr', 'context.json'));
  const rereview = history.length > 0 || entries.length > 0;
  if (ctx && (engage || rereview)) {
    const since = rereview ? (last?.ended ?? null) : null;
    const after = (at) => since == null || (typeof at === 'string' && at > since);
    const first = (b) => String(b ?? '').split('\n').find((l) => l.trim()) ?? '';
    for (const t of ctx.threads?.items ?? []) {
      const comments = t.comments ?? [];
      const open = t.state === 'unresolved' || t.resolved === false;
      const newlyResolved = !open && since != null && comments.some((c) => after(c.at));
      if (!open && !newlyResolved) continue;
      entries.push({
        kind: 'thread', source_id: `thread:${comments[0]?.url ?? `${t.path ?? '?'}:${t.line ?? '?'}`}`,
        text: `- thread ${t.path ?? '?'}:${t.line ?? '?'}${newlyResolved ? ' (resolved since the last review)' : ''} — ${first(comments[0]?.body)}`,
      });
    }
    for (const r of ctx.reviews?.items ?? []) {
      if (r.kind !== 'review' || !String(r.body ?? '').trim() || !after(r.at)) continue;
      entries.push({ kind: 'review', source_id: `review:${r.url ?? `${r.author ?? '?'}@${r.at ?? '?'}`}`, text: `- review by ${r.author ?? '?'} (${r.state ?? '?'}) — ${first(r.body)}` });
    }
  }
  return entries;
}

// Flags `reuse` reads; the orchestrator passes the invocation's own, so a
// typo is refused rather than silently reusing a run the operator overrode.
const REUSE_FLAGS = ['--fresh', '--deep', '--engage'];

function main(argv) {
  const [run, op, ...flags] = argv;
  const engage = flags.includes('--engage');
  if (!run || !['head', 'write', 'reuse', 'plan'].includes(op)) {
    console.error('usage: prior-context.mjs <run> head | write [--engage] | reuse <live head> [--fresh] [--deep] [--engage] | plan [--json]');
    return 2;
  }
  if (op === 'head') {
    const last = readHistory(run).at(-1);
    if (last?.head) process.stdout.write(`${last.head}\n`);
    return 0;
  }
  if (op === 'reuse') {
    const [live, ...opts] = flags;
    const unknown = opts.find((f) => !REUSE_FLAGS.includes(f));
    if (unknown) { console.error(`prior-context.mjs reuse: unknown flag ${unknown}; give ${REUSE_FLAGS.join(', ')}`); return 2; }
    const s = readJSON(path.join(run, 'state.json'));
    const no = (why) => { process.stdout.write(`no reuse: ${why}\n`); return 1; };
    if (!live) return no('no live head given');
    if (!s) return no('no run here');
    if (s.ended == null) return no('the run here has not ended');
    if (!['rendered', 'posted'].includes(s.phase)) return no(`the run here ended ${s.phase ?? 'unrendered'}`);
    if (s.mode === 'fast' || s.verdict === 'PRELIMINARY') return no('the run here was a --fast first look');
    if (s.head !== live) return no(`the run here saw ${s.head}, the head is now ${live}`);
    // The run here covers this head. Only an explicit override runs it again:
    // --fresh (the operator, or a HUD loop's escalated follow-up), or --deep.
    // --engage is a reading of the threads, not a request for new code review.
    const override = ['--fresh', '--deep'].find((f) => opts.includes(f));
    if (override) return no(`${override} forces a full run; the run here already covers ${live} (${s.verdict ?? 'no verdict'})`);
    process.stdout.write(`reuse: ${s.verdict} at ${s.head}, ended ${s.ended}${s.posted?.url ? `, posted ${s.posted.url}` : ', not posted'}\n`);
    return 0;
  }
  if (op === 'plan') {
    const p = planPrior(run);
    process.stdout.write(flags.includes('--json') ? `${JSON.stringify(p)}\n` : `${p.plan}: ${p.reason}\n`);
    return 0;
  }
  const lines = gather(run, { engage, write: true }).map((e) => e.text);
  process.stdout.write(lines.length ? `${lines.join('\n')}\n` : '');
  return 0;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
