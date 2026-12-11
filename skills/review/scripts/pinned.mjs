#!/usr/bin/env node
// pinned.mjs: support for `/review --at <sha>`, a review of a pull request at
// a head it had earlier. An eval replays past reviews this way.
//
//   pinned.mjs resolve --repo-dir D --at SHA --live REF --base REF [--history FILE]
//       Prints {sha, how, cutoff, cutoff_basis} as JSON, or exits 1 with the
//       reason on stderr. SHA may be a unique prefix of a commit in D. It is
//       accepted when it is the PR's current head (`how: current`), one of
//       the PR's commits (`how: ancestor`), or a head a force-push replaced
//       (`how: force-pushed`). FILE is the PR's history from GitHub:
//       {commits: [{oid, at}], pushes: [{before, after, at}]}. Its commit list
//       is what decides membership, since a PR merged with a merge commit has
//       its commits on the base branch too; without it, membership falls back
//       to git: reachable from the live head and not from the base.
//       `cutoff` is when the PR moved past SHA: the committer date of the next
//       PR commit, or the force-push's time. That is an approximation (a
//       commit is pushed after it is made), and it is null at the current head.
//   pinned.mjs context <context.json> <resolution.json> [history.json]
//       Prints the PR context cut to what existed by the cutoff: reviews,
//       comments, threads and bot findings after it are dropped. The body and
//       title are rebuilt as of the cutoff from history.json (the pr-history
//       probe); claims, tickets, similar PRs, thread resolution and anything
//       that cannot be rebuilt are withheld. `pinned.fields` says how each
//       field was obtained, `pinned.live_only` lists the withheld ones.
//   pinned.mjs title <resolution.json> <history.json>
//       Prints the title as of the cutoff, or nothing when it cannot be rebuilt.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const git = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
};

export function resolvePinned({ repoDir, at, live, base, commits = null, pushes = [] }) {
  if (!/^[0-9a-f]{4,40}$/i.test(String(at ?? ''))) return { ok: false, reason: `--at ${at}: not a commit sha` };
  const r = git(repoDir, 'rev-parse', '--verify', '-q', `${at}^{commit}`);
  if (!r.ok) {
    return { ok: false, reason: `--at ${at}: no commit by that sha in the clone (a prefix must be unique; a head a force-push replaced has to be fetched by its full sha)` };
  }
  const sha = r.out;
  const liveSha = git(repoDir, 'rev-parse', '--verify', '-q', `${live}^{commit}`).out;
  if (sha === liveSha) return { ok: true, sha, how: 'current', cutoff: null, cutoff_basis: 'the current head' };
  const isAnc = (a, b) => spawnSync('git', ['-C', repoDir, 'merge-base', '--is-ancestor', a, b]).status === 0;
  const nextOf = (iso) => (iso ? new Date(iso).toISOString().replace(/\.\d{3}Z$/, 'Z') : null);
  if (Array.isArray(commits) && commits.length) {
    const i = commits.findIndex((c) => c.oid === sha);
    if (i >= 0) return { ok: true, sha, how: 'ancestor', cutoff: nextOf(commits[i + 1]?.at), cutoff_basis: 'committer date of the next commit of the pull request' };
  } else {
    if (isAnc(sha, base) && !pushes.some((p) => p.before === sha)) return { ok: false, reason: `--at ${at}: ${sha.slice(0, 12)} is on the base branch, not a head of this pull request` };
    if (isAnc(sha, liveSha)) {
      const next = git(repoDir, 'log', '--reverse', '--format=%cI', `${sha}..${liveSha}`).out.split('\n')[0];
      return { ok: true, sha, how: 'ancestor', cutoff: nextOf(next), cutoff_basis: 'committer date of the next commit of the pull request' };
    }
  }
  const push = pushes.find((p) => p.before === sha);
  if (push) return { ok: true, sha, how: 'force-pushed', cutoff: push.at ?? null, cutoff_basis: 'the force-push that replaced it' };
  return { ok: false, reason: `--at ${at}: ${sha.slice(0, 12)} is not a commit of this pull request (not reachable from its head, and no force-push replaced it)` };
}

// Body and title are rebuilt as of the cutoff from the PR's edit history;
// what cannot be rebuilt is withheld, never served as today's value, since
// text added after the pinned head (often in answer to a review) would hand
// a replay its answer.
const WITHHELD = ['claims', 'linked_tickets', 'similar_prs'];

// history.body_edits: {total, items: [{at, text}]}, GitHub's userContentEdits,
// each item the full text of one saved version. Missing items are older than
// every fetched one, so the newest fetched version at or before the cutoff is
// right even when the list is truncated.
export function bodyAt(history, cutoff) {
  if (!history || typeof history.body !== 'string') return { value: null, how: 'withheld', reason: 'no edit history' };
  const edits = history.body_edits?.items ?? [];
  const total = history.body_edits?.total ?? edits.length;
  if (total === 0) return { value: history.body, how: 'original', reason: 'never edited' };
  const at = edits.filter((e) => e.at && e.at <= cutoff && typeof e.text === 'string').sort((a, b) => (a.at < b.at ? 1 : -1))[0];
  if (at) return { value: at.text, how: 'reconstructed', reason: `the version saved at ${at.at}` };
  return { value: null, how: 'withheld', reason: 'no saved version at or before the cutoff' };
}

// history.renames: {total, items: [{at, previous, current}]}; the first rename
// after the cutoff names the title the PR had at it.
export function titleAt(history, cutoff) {
  if (!history || typeof history.title !== 'string') return { value: null, how: 'withheld', reason: 'no rename history' };
  const items = history.renames?.items ?? [];
  if ((history.renames?.total ?? items.length) > items.length) return { value: null, how: 'withheld', reason: 'rename history truncated' };
  const after = items.filter((r) => r.at > cutoff).sort((a, b) => (a.at < b.at ? -1 : 1))[0];
  if (after) return { value: after.previous, how: 'reconstructed', reason: `the title before the rename at ${after.at}` };
  return { value: history.title, how: items.length ? 'unchanged since the cutoff' : 'original', reason: '' };
}

export function pinContext(ctx, pin, history = null) {
  const out = structuredClone(ctx);
  const by = (t) => pin.cutoff === null || (t != null && t <= pin.cutoff);
  const cut = (sec, keep, map = (x) => x) => {
    if (!sec || !Array.isArray(sec.items)) return sec;
    const items = sec.items.filter(keep).map(map);
    const status = items.length ? sec.status : (sec.status === 'unavailable' || sec.status === 'skipped' ? sec.status : 'empty');
    return { ...sec, status, reason: items.length ? sec.reason : (status === 'empty' ? 'nothing by the pinned head' : sec.reason), items };
  };
  out.reviews = cut(out.reviews, (x) => by(x.at));
  out.bot_findings = cut(out.bot_findings, (x) => by(x.at));
  out.threads = cut(
    out.threads,
    (t) => by(t.comments?.[0]?.at),
    (t) => (pin.cutoff === null ? t : { ...t, comments: (t.comments ?? []).filter((c) => by(c.at)), resolved: null, state: 'unknown at the pinned head' }),
  );
  if (pin.cutoff === null) {
    out.pinned = { sha: pin.sha, cutoff: null, cutoff_basis: pin.cutoff_basis, fields: {}, live_only: [] };
    return out;
  }
  const fields = {};
  const reasons = {};
  out.pr = out.pr ?? {};
  // the PR's file list and size are today's; git/files has the pinned head's
  for (const k of ['files', 'additions', 'deletions', 'changed_files']) delete out.pr[k];
  const body = bodyAt(history, pin.cutoff);
  out.pr.body = body.value;
  if (body.value === null) out.pr.body_note = 'unavailable at pinned head';
  fields['pr.body'] = body.how;
  reasons['pr.body'] = body.reason;
  const title = titleAt(history, pin.cutoff);
  out.pr.title = title.value;
  fields['pr.title'] = title.how;
  reasons['pr.title'] = title.reason;
  for (const k of WITHHELD) {
    out[k] = { status: 'unavailable', reason: "withheld in a pinned replay: today's value, not the pinned head's", items: [] };
    fields[k] = 'withheld';
  }
  fields['threads[].resolved'] = 'withheld';
  const liveOnly = Object.entries(fields).filter(([, how]) => how === 'withheld').map(([k]) => k);
  out.pinned = { sha: pin.sha, cutoff: pin.cutoff, cutoff_basis: pin.cutoff_basis, fields, reasons, live_only: liveOnly };
  return out;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'resolve') {
    const opt = (n) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
    let history = {};
    if (opt('history')) {
      try { history = JSON.parse(fs.readFileSync(opt('history'), 'utf8')); } catch { history = {}; }
    }
    const r = resolvePinned({ repoDir: opt('repo-dir') ?? '.', at: opt('at'), live: opt('live'), base: opt('base'), commits: history.commits ?? null, pushes: history.pushes ?? [] });
    if (!r.ok) { console.error(r.reason); process.exit(1); }
    const { ok, ...res } = r;
    console.log(JSON.stringify(res));
    return;
  }
  if (cmd === 'context') {
    const [ctxFile, pinFile, historyFile] = rest;
    const ctx = JSON.parse(fs.readFileSync(ctxFile, 'utf8'));
    const pin = JSON.parse(fs.readFileSync(pinFile, 'utf8'));
    let history = null;
    if (historyFile) {
      try { history = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch { history = null; }
    }
    console.log(JSON.stringify(pinContext(ctx, pin, history), null, 2));
    return;
  }
  if (cmd === 'title') {
    // the title as of the cutoff, or nothing when it cannot be rebuilt
    const [pinFile, historyFile] = rest;
    const pin = JSON.parse(fs.readFileSync(pinFile, 'utf8'));
    let history = null;
    try { history = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch { history = null; }
    const t = pin.cutoff === null ? { value: history?.title ?? null } : titleAt(history, pin.cutoff);
    if (t.value !== null) console.log(t.value);
    return;
  }
  console.error('usage: pinned.mjs resolve --repo-dir D --at SHA --live REF --base REF [--history FILE] | context <context.json> <resolution.json> [history.json] | title <resolution.json> <history.json>');
  process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main(process.argv.slice(2));
