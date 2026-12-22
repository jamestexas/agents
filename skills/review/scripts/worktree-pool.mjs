#!/usr/bin/env node
// worktree-pool.mjs — the review worktrees, a small pool per repository.
//
// A review checks the PR out to build, vet and test it. One fresh worktree
// per PR cost a whole checkout each (about 100k files in a large monorepo),
// and a multi-PR review made them all at once, then ran every PR's builds at
// once beside them. So a repository has at most POOL worktrees, the slots
// `<root>/<owner-repo>.slot-<n>`. A run takes a free slot and points it at its
// head (git rewrites only the files that differ), holds it until nothing
// will read the checkout again, and gives it back without deleting it, so the
// next review starts warm. With every slot taken a run waits: the pool size
// is how many reviews of one repository run their probes at once.
//
// A slot is held by a lock directory beside it, `<slot>.lock/`, holding
// owner.json {run, repo, pr, pid, host, since}. A hold is stale, and is
// broken, when:
//   - the run's directory is gone;
//   - the run has ended (state.json `ended`);
//   - its PR is merged or closed (asked of GitHub only when every slot is
//     taken, so an idle pool costs no API call);
//   - the process that took it is gone and the run has been idle (no event,
//     heartbeat or lock touch) for IDLE minutes.
// What a review found lives in its run directory, never in the worktree, so
// breaking a hold or removing a worktree loses no review data.
//
// Usage:
//   worktree-pool.mjs acquire --root R --repo owner/repo --run RUN [--pr N]
//                     prints the slot path, after waiting for one if need be
//   worktree-pool.mjs release --run RUN         gives back the slot RUN holds
//   worktree-pool.mjs holds --run RUN           exit 0 if RUN still holds its slot
//   worktree-pool.mjs list  [--root R] [--json] every slot: free, held or stale
//                     (and why), and worktrees left by the per-PR layout
//   worktree-pool.mjs prune [--root R] [--free] [--dry-run]
//                     breaks stale holds and removes per-PR worktrees left
//                     from before the pool that nothing wrote to for an hour
//                     (anywhere in them, not just the top directory); --free
//                     also removes free slots, to get the disk back;
//                     --dry-run says what it would do and changes nothing
//
// Environment: REVIEW_WORKTREE_ROOT (default $TMPDIR/review-worktrees),
// REVIEW_WORKTREE_POOL (2), REVIEW_WORKTREE_WAIT_MINUTES (120),
// REVIEW_WORKTREE_IDLE_MINUTES (60), REVIEW_WORKTREE_POLL_SECONDS (10).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const env = process.env;
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
export const defaultRoot = () => env.REVIEW_WORKTREE_ROOT || path.join((env.TMPDIR || '/tmp').replace(/\/$/, ''), 'review-worktrees');
const POOL = () => Math.floor(num(env.REVIEW_WORKTREE_POOL, 2));
const GH_EVERY_MS = 5 * 60_000;
const IDLE_MS = () => num(env.REVIEW_WORKTREE_IDLE_MINUTES, 60) * 60_000;

export const slotPath = (root, repo, n) => path.join(root, `${repo.replace(/\//g, '-')}.slot-${n}`);
const SLOT_RE = /\.slot-(\d+)$/;
const LEGACY_RE = /^(.+)-(\d+)(-at-[0-9a-f]{12})?$/;
export const isSlot = (p) => SLOT_RE.test(p);
const lockOf = (slot) => `${slot}.lock`;

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
const mtime = (f) => {
  try {
    return fs.statSync(f).mtimeMs;
  } catch {
    return 0;
  }
};
// A run is named by its real path, so /var and /private/var (macOS), or a
// symlinked HUD tree, name the same run.
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const owner = (slot) => readJson(path.join(lockOf(slot), 'owner.json'));
const alive = (o) => {
  if (!o?.pid || o.host !== os.hostname()) return false;
  try {
    process.kill(o.pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** The PR's state on GitHub, lower-case (open, closed), or null when it cannot be read. */
export function prState(repo, pr, run = spawnSync) {
  if (!repo || !pr) return null;
  const r = run('gh', ['api', `repos/${repo}/pulls/${pr}`, '--jq', '.state'], { encoding: 'utf8', timeout: 20_000 });
  if (r.error || r.status !== 0) return null;
  return String(r.stdout).trim().toLowerCase() || null;
}

/**
 * Why the hold on `slot` is stale, or null while it stands. `askGitHub` adds
 * the merged-or-closed check, which costs an API call.
 */
export function staleReason(slot, { askGitHub = false, now = Date.now(), state = prState } = {}) {
  const o = owner(slot);
  if (!o) return fs.existsSync(lockOf(slot)) && now - mtime(lockOf(slot)) > 60_000 ? 'its lock names no owner' : null;
  if (!o.run || !fs.existsSync(o.run)) return `its run ${o.run || '(none)'} is gone`;
  const st = readJson(path.join(o.run, 'state.json'));
  if (st?.ended) return `its run ended at ${st.ended}`;
  if (!alive(o)) {
    const last = Math.max(mtime(path.join(o.run, 'events.jsonl')), mtime(path.join(o.run, 'heartbeat')), mtime(lockOf(slot)));
    if (now - last > IDLE_MS()) return `its run has been idle ${Math.round((now - last) / 60_000)} min`;
  }
  if (askGitHub) {
    const s = state(o.repo, o.pr);
    if (s && s !== 'open') return `${o.repo}#${o.pr} is ${s}`;
  }
  return null;
}

const breakHold = (slot) => fs.rmSync(lockOf(slot), { recursive: true, force: true });
// The lock appears with its owner already inside: owner.json is written in a
// private directory that is then renamed into place, which fails while a
// held lock (never empty) is there. Made empty and filled after, a lock
// would be seen ownerless for a moment, and broken as stale by a second run.
const take = (slot, o) => {
  if (fs.existsSync(lockOf(slot))) return false;
  const tmp = fs.mkdtempSync(path.join(path.dirname(slot), `.${path.basename(slot)}.taking-`));
  fs.writeFileSync(path.join(tmp, 'owner.json'), `${JSON.stringify(o)}\n`);
  try {
    fs.renameSync(tmp, lockOf(slot));
    return true;
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (['EEXIST', 'ENOTEMPTY', 'EISDIR', 'ENOTDIR', 'EPERM'].includes(e.code)) return false;
    throw e;
  }
};

/** The slot `run` holds in `root`, or null. */
export function heldBy(root, run) {
  if (!fs.existsSync(root)) return null;
  run = real(run);
  for (const name of fs.readdirSync(root)) {
    if (!name.endsWith('.lock')) continue;
    const slot = path.join(root, name.slice(0, -'.lock'.length));
    if (owner(slot)?.run === run) return slot;
  }
  return null;
}

/**
 * Takes a slot for `run` and returns its path. A run that already holds one
 * (a re-run of its evidence phase) keeps it. Waits while every slot is taken,
 * breaking holds as they go stale; gives up after `waitMs`.
 */
export async function acquire({ root, repo, run, pr = null, pid = process.ppid, pool = POOL(), waitMs = num(env.REVIEW_WORKTREE_WAIT_MINUTES, 120) * 60_000, pollMs = num(env.REVIEW_WORKTREE_POLL_SECONDS, 10) * 1000, state = prState, log = (s) => process.stderr.write(`worktree-pool: ${s}\n`) }) {
  fs.mkdirSync(root, { recursive: true });
  run = real(run);
  const mine = heldBy(root, run);
  if (mine) return mine;
  const slots = Array.from({ length: pool }, (_, i) => slotPath(root, repo, i + 1));
  const o = { run, repo, pr: pr == null ? null : Number(pr), pid, host: os.hostname(), since: new Date().toISOString() };
  const until = Date.now() + waitMs;
  let said = false;
  // GitHub is asked whether a holder's PR closed at most every 5 minutes, not
  // every poll: a two-hour wait would otherwise be hundreds of calls.
  let askedAt = 0;
  for (let round = 0; ; round++) {
    const askGitHub = round > 0 && Date.now() - askedAt >= GH_EVERY_MS;
    if (askGitHub) askedAt = Date.now();
    for (const s of slots) {
      const why = staleReason(s, { askGitHub, state });
      if (why) {
        log(`breaking the hold on ${path.basename(s)}: ${why}`);
        breakHold(s);
      }
      if (take(s, o)) return s;
    }
    if (Date.now() >= until) {
      const holders = slots.map((s) => owner(s)).filter(Boolean).map((h) => `${h.repo}#${h.pr} (${h.run})`);
      throw new Error(`all ${pool} review worktrees for ${repo} stayed busy for ${Math.round(waitMs / 60_000)} min, held by ${holders.join(', ')}; see worktree-pool.mjs list`);
    }
    if (!said) {
      log(`all ${pool} review worktrees for ${repo} are in use; waiting for one (REVIEW_WORKTREE_POOL sets how many)`);
      said = true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Gives back the slot `run` holds, keeping the worktree for the next review. */
export function release(root, run) {
  const slot = heldBy(root, run);
  if (slot) breakHold(slot);
  return slot;
}

/** Every slot and every per-PR worktree under `root`, with its state. */
export function list(root, { askGitHub = false, state = prState } = {}) {
  if (!fs.existsSync(root)) return [];
  const rows = [];
  for (const name of fs.readdirSync(root).sort()) {
    const p = path.join(root, name);
    if (name.endsWith('.lock') || name.startsWith('.') || !fs.statSync(p).isDirectory()) continue;
    if (isSlot(name)) {
      const o = owner(p);
      const why = o ? staleReason(p, { askGitHub, state }) : null;
      const st = o ? readJson(path.join(o.run, 'state.json')) : null;
      rows.push({ path: p, kind: 'slot', status: !o ? 'free' : why ? 'stale' : 'held', reason: why, repo: o?.repo ?? null, pr: o?.pr ?? null, run: o?.run ?? null, phase: st?.phase ?? null, since: o?.since ?? null });
    } else if (LEGACY_RE.test(name)) {
      const broken = !fs.existsSync(path.join(p, '.git'));
      rows.push({
        path: p,
        kind: 'per-pr',
        status: 'stale',
        reason: broken ? 'a half-made checkout of the per-PR layout (no .git)' : 'left by the per-PR layout the pool replaced',
        idle_min: Math.round((Date.now() - newestWrite(p)) / 60_000),
      });
    }
  }
  return rows;
}

/**
 * When anything under `dir` was last written. A build writes deep in the
 * tree and leaves the top directory's own mtime alone, so that alone would
 * call a checkout in use idle. Stops at the first file newer than `recentMs`
 * ago, so a busy checkout costs little; an idle one is walked once.
 */
export function newestWrite(dir, { recentMs = 60 * 60_000, now = Date.now() } = {}) {
  let newest = mtime(dir);
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name === '.git') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else {
        newest = Math.max(newest, mtime(p));
        if (now - newest < recentMs) return newest;
      }
    }
  }
  return newest;
}

/** The repository a worktree belongs to, from its .git file. */
const repoOf = (wt) => {
  const r = spawnSync('git', ['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  return r.status === 0 ? path.dirname(r.stdout.trim()) : null;
};
const removeWorktree = (wt) => {
  const repo = repoOf(wt);
  const r = repo ? spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { encoding: 'utf8' }) : { status: 1, stderr: 'not a worktree' };
  if (r.status !== 0) fs.rmSync(wt, { recursive: true, force: true });
  if (repo) spawnSync('git', ['-C', repo, 'worktree', 'prune']);
};

/**
 * Breaks stale holds and removes per-PR worktrees idle over an hour (a run of
 * the old layout still going would be touching its own). `free` also removes
 * free slots.
 */
export function prune(root, { free = false, dryRun = false, askGitHub = true, state = prState, log = (s) => process.stdout.write(`${s}\n`) } = {}) {
  const done = [];
  const act = (fn, [did, would], rest) => {
    if (!dryRun) fn();
    done.push(`${dryRun ? would : did} ${rest}`);
  };
  const FREE = ['freed', 'would free'];
  const REMOVE = ['removed', 'would remove'];
  for (const row of list(root, { askGitHub, state })) {
    const name = path.basename(row.path);
    if (row.kind === 'slot' && row.status === 'stale') act(() => breakHold(row.path), FREE, `${name}: ${row.reason}`);
    else if (row.kind === 'slot' && row.status === 'free' && free) act(() => removeWorktree(row.path), REMOVE, `free ${name}`);
    else if (row.kind === 'per-pr' && row.idle_min >= 60) act(() => removeWorktree(row.path), REMOVE, `${name}: ${row.reason}, nothing written for ${row.idle_min} min`);
    else if (row.kind === 'per-pr') done.push(`kept ${name}: written ${row.idle_min} min ago, so it may be in use`);
  }
  for (const d of done) log(d);
  if (!done.length) log('nothing to prune');
  return done;
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[k] = argv[++i];
    else out[k] = true;
  }
  return out;
}

const listText = (rows) =>
  rows.length
    ? rows
        .map((r) =>
          r.kind === 'slot'
            ? `${path.basename(r.path)}  ${r.status}${r.status === 'free' ? '' : `  ${r.repo}#${r.pr}${r.phase ? ` (${r.phase})` : ''} since ${r.since}`}${r.reason ? `  — ${r.reason}` : ''}`
            : `${path.basename(r.path)}  stale  — ${r.reason}, idle ${r.idle_min} min`,
        )
        .join('\n')
    : 'no review worktrees';

async function main(argv) {
  const [verb, ...rest] = argv;
  const f = flags(rest);
  const root = f.root || defaultRoot();
  const run = typeof f.run === 'string' ? path.resolve(f.run) : null;
  switch (verb) {
    case 'acquire':
      if (!f.repo || !run) throw new Error('acquire needs --repo owner/repo and --run RUN');
      process.stdout.write(`${await acquire({ root, repo: f.repo, run, pr: f.pr ?? null })}\n`);
      return 0;
    case 'release': {
      if (!run) throw new Error('release needs --run RUN');
      const s = release(root, run);
      process.stderr.write(`worktree-pool: ${s ? `gave back ${path.basename(s)}; the worktree stays for the next review` : `${run} holds no slot`}\n`);
      return 0;
    }
    case 'holds':
      if (!run) throw new Error('holds needs --run RUN');
      return heldBy(root, run) ? 0 : 1;
    case 'list': {
      const rows = list(root, { askGitHub: Boolean(f['check-prs']) });
      process.stdout.write(f.json ? `${JSON.stringify(rows, null, 2)}\n` : `${listText(rows)}\n`);
      return 0;
    }
    case 'prune':
      prune(root, { free: Boolean(f.free), dryRun: Boolean(f['dry-run'] || f.n) });
      return 0;
    default:
      process.stderr.write('usage: worktree-pool.mjs acquire|release|holds|list|prune (see the header)\n');
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(real(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      process.stderr.write(`worktree-pool: ${e.message}\n`);
      process.exit(1);
    },
  );
}
