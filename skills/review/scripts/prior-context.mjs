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
//   prior-context.mjs <run> reuse <live head>
//                                   before anything else: exit 0 and print
//                                   `reuse: <verdict> at <head> ...` when the
//                                   run in <run> already ended, rendered, at
//                                   <live head>; exit 1 (`no reuse: why`)
//                                   otherwise. A head reviewed once is not
//                                   reviewed again.
//   prior-context.mjs <run> plan    after `write`: print `prior-only: why` or
//                                   `full: why` (see below)
//
// prior-only is the narrow re-review for "is my blocker fixed?": every one
// of these must hold, or the re-review is full.
//   - the last run was posted, and its findings include a Blocking one;
//   - the operator's latest review on GitHub is that posted one, made at the
//     last run's head (a review posted by hand or since has no local
//     findings to check);
//   - another person (not the author, the operator or a bot) approved the
//     live head;
//   - since-last-review ran, the head moved, history was not rewritten, and
//     the output is not cut at its 3000-line limit.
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
// Threads and reviews come from evidence/pr/context.json. On a first review
// they are listed only under --engage. On a re-review they are always listed,
// cut to what the last run did not already settle: unresolved threads, threads
// resolved with a comment after the last run ended (a resolve is not a fix),
// and reviews submitted after it. Re-listing every past review re-asks settled
// history and spends the readers on it.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const [run, op, ...flags] = process.argv.slice(2);
const engage = flags.includes('--engage');
if (!run || !['head', 'write', 'reuse', 'plan'].includes(op)) {
  console.error('usage: prior-context.mjs <run> head | write [--engage] | reuse <live head> | plan');
  process.exit(2);
}

const tryJSON = (s) => { try { return JSON.parse(s); } catch { return null; } };
const historyFile = path.join(run, 'runs', 'history.jsonl');
const history = fs.existsSync(historyFile)
  ? fs.readFileSync(historyFile, 'utf8').split('\n').filter(Boolean).map(tryJSON).filter((h) => h && typeof h.archive === 'string')
  : [];
const last = history.at(-1) ?? null;

if (op === 'head') {
  if (last?.head) process.stdout.write(`${last.head}\n`);
  process.exit(0);
}

const readJSON = (p) => tryJSON(fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');

if (op === 'reuse') {
  const live = flags[0];
  const s = readJSON(path.join(run, 'state.json'));
  const no = (why) => { process.stdout.write(`no reuse: ${why}\n`); process.exit(1); };
  if (!live) no('no live head given');
  if (!s) no('no run here');
  if (s.ended == null) no('the run here has not ended');
  if (!['rendered', 'posted'].includes(s.phase)) no(`the run here ended ${s.phase ?? 'unrendered'}`);
  if (s.mode === 'fast' || s.verdict === 'PRELIMINARY') no('the run here was a --fast first look');
  if (s.head !== live) no(`the run here saw ${s.head}, the head is now ${live}`);
  process.stdout.write(`reuse: ${s.verdict} at ${s.head}, ended ${s.ended}${s.posted?.url ? `, posted ${s.posted.url}` : ', not posted'}\n`);
  process.exit(0);
}

if (op === 'plan') {
  const say = (kind, why) => { process.stdout.write(`${kind}: ${why}\n`); process.exit(0); };
  if (!last) say('full', 'no earlier run to check against');
  if (!last.posted?.url) say('full', 'the last run was not posted, so there is no review on GitHub to check');
  const prior = readJSON(path.join(run, 'evidence', 'prior', 'findings.json'))
    ?? tryJSON(spawnSync(['tar', '/usr/bin/tar', '/bin/tar'].find((b) => !spawnSync(b, ['--version']).error) ?? 'tar', ['-xzOf', path.join(run, last.archive), 'work/findings.json'], { encoding: 'utf8' }).stdout ?? '') ?? [];
  if (!prior.some((f) => f.tag === 'Blocking')) say('full', 'the last run had no Blocking finding');
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  const ctx = readJSON(path.join(run, 'evidence', 'pr', 'context.json'));
  const live = readJSON(path.join(run, 'evidence', 'target.json'))?.head ?? s.head;
  const viewer = s.viewer;
  const author = ctx?.pr?.author ?? s.author;
  if (!ctx || !viewer || !live) say('full', 'the PR context, the operator or the live head is unknown');
  const reviews = (ctx.reviews?.items ?? []).filter((r) => r.kind === 'review');
  const mine = reviews.filter((r) => r.author === viewer).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const latest = mine.at(-1);
  if (!latest || latest.url !== last.posted.url) say('full', `the operator's latest review (${latest?.url ?? 'none'}) is not the one this run posted (${last.posted.url})`);
  if (latest.commit !== last.head) say('full', `the operator's posted review was made at ${latest.commit ?? 'an unknown commit'}, not ${last.head}`);
  const approved = reviews.find((r) => r.state === 'APPROVED' && r.commit === live && !r.is_bot && r.author !== viewer && r.author !== author);
  if (!approved) say('full', `nobody else approved ${live}`);
  const manifest = readJSON(path.join(run, 'evidence', 'manifest.json'));
  const probe = (manifest?.probes ?? []).find((p) => p.name === 'core/since-last-review');
  if (probe?.status !== 'RAN') say('full', `since-last-review is ${probe?.status ?? 'missing'}`);
  const delta = fs.readFileSync(path.join(run, 'evidence', 'probes', 'core', 'since-last-review.out'), 'utf8');
  if (/^none: the head has not moved/m.test(delta)) say('full', 'the head has not moved; reuse the last run instead');
  if (/^## history rewritten/m.test(delta)) say('full', 'history was rewritten since the last review, so the delta cannot be trusted');
  if (delta.split('\n').length > 3000) say('full', 'since-last-review is truncated at its 3000-line limit');
  say('prior-only', `${approved.author} approved ${live}; the posted blocking review at ${last.head} is checked against the delta`);
}

const tarBin = ['tar', '/usr/bin/tar', '/bin/tar'].find((b) => !spawnSync(b, ['--version']).error) ?? 'tar';
const fromArchive = (member) => {
  const r = spawnSync(tarBin, ['-xzOf', path.join(run, last.archive), member], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : null;
};

const out = path.join(run, 'evidence', 'prior');
fs.mkdirSync(out, { recursive: true });
const lines = [];

if (last) {
  const findings = tryJSON(fromArchive('work/findings.json') ?? '') ?? [];
  const post = fromArchive('work/post.md');
  const summary = fromArchive('work/summary.md');
  const meta = { head: last.head ?? null, mode: last.mode ?? null, verdict: last.verdict ?? null, ended: last.ended ?? null, posted: last.posted ?? null, archive: last.archive, findings: findings.length };
  fs.writeFileSync(path.join(out, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'findings.json'), `${JSON.stringify(findings, null, 2)}\n`);
  if (post) fs.writeFileSync(path.join(out, 'post.md'), post);
  if (summary) fs.writeFileSync(path.join(out, 'summary.md'), summary);
  // A finding the author was shown is one they may have answered; one that
  // stayed local can only be fixed or open.
  const told = post ? 'posted' : 'not posted';
  for (const f of findings) {
    lines.push(`- prior finding [${f.tag ?? '?'}] ${f.file_line ?? '?'} — ${String(f.title ?? '').split('\n')[0]} (${told})`);
  }
}

// The PR folder is raw/'s parent. A review.md there belongs to /review once any
// history line exists; before that it is a hand-composed review.
const prDir = path.dirname(path.resolve(run));
const legacy = ['structural-review.md', 'structural-post.md'];
if (history.length === 0) legacy.push('review.md');
for (const name of legacy) {
  const src = path.join(prDir, name);
  if (!fs.existsSync(src)) continue;
  fs.mkdirSync(path.join(out, 'legacy'), { recursive: true });
  fs.copyFileSync(src, path.join(out, 'legacy', name));
  lines.push(`- prior review (legacy) evidence/prior/legacy/${name} — does what it raised still hold at this head`);
}

if (lines.length === 0) fs.rmSync(out, { recursive: true, force: true });

const ctx = tryJSON(fs.existsSync(path.join(run, 'evidence', 'pr', 'context.json')) ? fs.readFileSync(path.join(run, 'evidence', 'pr', 'context.json'), 'utf8') : '');
const rereview = history.length > 0 || lines.length > 0;
if (ctx && (engage || rereview)) {
  const since = rereview ? (last?.ended ?? null) : null;
  const after = (at) => since == null || (typeof at === 'string' && at > since);
  const first = (b) => String(b ?? '').split('\n').find((l) => l.trim()) ?? '';
  for (const t of ctx.threads?.items ?? []) {
    const comments = t.comments ?? [];
    const open = t.state === 'unresolved' || t.resolved === false;
    const newlyResolved = !open && since != null && comments.some((c) => after(c.at));
    if (!open && !newlyResolved) continue;
    lines.push(`- thread ${t.path ?? '?'}:${t.line ?? '?'}${newlyResolved ? ' (resolved since the last review)' : ''} — ${first(comments[0]?.body)}`);
  }
  for (const r of ctx.reviews?.items ?? []) {
    if (r.kind !== 'review' || !String(r.body ?? '').trim() || !after(r.at)) continue;
    lines.push(`- review by ${r.author ?? '?'} (${r.state ?? '?'}) — ${first(r.body)}`);
  }
}
process.stdout.write(lines.length ? `${lines.join('\n')}\n` : '');
