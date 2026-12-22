// worktree-pool: at most POOL review worktrees per repository, reused, with
// stale holds broken and nothing a review found ever kept in a worktree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { acquire, heldBy, list, prune, release, slotPath, staleReason } from '../scripts/worktree-pool.mjs';

const DEAD_PID = 2 ** 22 + 7; // above any pid a test machine hands out
const quiet = () => {};

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wtpool-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'wt');
  const mkRun = (name, state = { phase: 'evidence' }) => {
    const run = path.join(dir, name);
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify(state));
    fs.writeFileSync(path.join(run, 'events.jsonl'), '{}\n');
    return run;
  };
  return { dir, root, mkRun };
}

test('a run takes a free slot, keeps it on a second ask, and gives it back without deleting the worktree', async (t) => {
  const { root, mkRun } = setup(t);
  const run = mkRun('r1');
  const s = await acquire({ root, repo: 'acme/widget', run, pr: 1, pool: 2, log: quiet });
  assert.equal(s, slotPath(root, 'acme/widget', 1));
  assert.equal(await acquire({ root, repo: 'acme/widget', run, pr: 1, pool: 2, log: quiet }), s, 'a re-run keeps its slot');
  fs.mkdirSync(s); // the checkout review-evidence.sh puts there
  assert.equal(release(root, run), s);
  assert.equal(heldBy(root, run), null);
  assert.ok(fs.existsSync(s), 'the worktree stays for the next review');
});

test('the pool caps holds: a third run waits, and takes the slot the moment one is given back', async (t) => {
  const { root, mkRun } = setup(t);
  const [a, b, c] = ['a', 'b', 'c'].map((n) => mkRun(n));
  const sa = await acquire({ root, repo: 'acme/widget', run: a, pr: 1, pool: 2, pid: process.pid, log: quiet });
  await acquire({ root, repo: 'acme/widget', run: b, pr: 2, pool: 2, pid: process.pid, log: quiet });
  const said = [];
  const third = acquire({ root, repo: 'acme/widget', run: c, pr: 3, pool: 2, pid: process.pid, pollMs: 20, state: () => 'open', log: (s) => said.push(s) });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(heldBy(root, c), null, 'no third slot while two runs hold both');
  assert.match(said.join('\n'), /all 2 review worktrees for acme\/widget are in use/);
  release(root, a);
  assert.equal(await third, sa);
});

test('a run waits no longer than its limit, and the error names who holds the slots', async (t) => {
  const { root, mkRun } = setup(t);
  await acquire({ root, repo: 'acme/widget', run: mkRun('a'), pr: 1, pool: 1, pid: process.pid, log: quiet });
  await assert.rejects(
    acquire({ root, repo: 'acme/widget', run: mkRun('b'), pr: 2, pool: 1, waitMs: 50, pollMs: 10, state: () => 'open', log: quiet }),
    /stayed busy .* held by acme\/widget#1/,
  );
});

test('a hold is stale when its run is gone, has ended, has gone idle with its process dead, or its PR closed', async (t) => {
  const { root, mkRun } = setup(t);
  const take = async (run, pr, pid = process.pid) => {
    const s = await acquire({ root, repo: `acme/r${pr}`, run, pr, pool: 1, pid, log: quiet });
    return s;
  };
  const gone = mkRun('gone');
  const s1 = await take(gone, 1);
  fs.rmSync(gone, { recursive: true });
  assert.match(staleReason(s1), /is gone/);

  const ended = mkRun('ended');
  const s2 = await take(ended, 2);
  fs.writeFileSync(path.join(ended, 'state.json'), JSON.stringify({ phase: 'rendered', ended: '2026-12-22T00:00:00Z' }));
  assert.match(staleReason(s2), /ended at/);

  const idle = mkRun('idle');
  const s3 = await take(idle, 3, DEAD_PID);
  assert.equal(staleReason(s3), null, 'recent activity keeps a hold even with its process gone');
  assert.match(staleReason(s3, { now: Date.now() + 2 * 60 * 60_000 }), /idle \d+ min/);

  const live = mkRun('live');
  const s4 = await take(live, 4, process.pid);
  assert.equal(staleReason(s4, { now: Date.now() + 5 * 60 * 60_000 }), null, 'a live process keeps its hold, however long the evidence phase runs');

  const merged = mkRun('merged');
  const s5 = await take(merged, 5);
  assert.equal(staleReason(s5, { askGitHub: true, state: () => 'open' }), null);
  assert.match(staleReason(s5, { askGitHub: true, state: () => 'closed' }), /acme\/r5#5 is closed/);
});

test('a waiting run breaks the hold of a run whose PR merged, and takes its slot', async (t) => {
  const { root, mkRun } = setup(t);
  const old = mkRun('old');
  const s = await acquire({ root, repo: 'acme/widget', run: old, pr: 9, pool: 1, pid: process.pid, log: quiet });
  const said = [];
  const got = await acquire({ root, repo: 'acme/widget', run: mkRun('new'), pr: 10, pool: 1, pollMs: 10, state: (repo, pr) => (pr === 9 ? 'closed' : 'open'), log: (x) => said.push(x) });
  assert.equal(got, s);
  assert.match(said.join('\n'), /breaking the hold on acme-widget\.slot-1: acme\/widget#9 is closed/);
  assert.ok(fs.existsSync(path.join(old, 'state.json')), 'the earlier run keeps everything it found');
});

test('list says what each worktree is; prune frees stale holds and removes per-PR leftovers, never the run data', async (t) => {
  const { dir, root, mkRun } = setup(t);
  // a real repository, so prune's git worktree remove has something to remove
  const repo = path.join(dir, 'repo');
  const git = (...a) => assert.equal(spawnSync('git', a, { encoding: 'utf8' }).status, 0, a.join(' '));
  git('init', '-q', repo);
  git('-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'c');
  fs.mkdirSync(root, { recursive: true });
  const legacy = path.join(root, 'acme-widget-42');
  git('-C', repo, 'worktree', 'add', '-q', '--detach', legacy);
  const old = new Date(Date.now() - 3 * 60 * 60_000);
  fs.utimesSync(legacy, old, old);

  const held = mkRun('held');
  await acquire({ root, repo: 'acme/widget', run: held, pr: 1, pool: 3, pid: process.pid, log: quiet });
  const ended = mkRun('ended');
  await acquire({ root, repo: 'acme/widget', run: ended, pr: 2, pool: 3, pid: process.pid, log: quiet });
  fs.writeFileSync(path.join(ended, 'state.json'), JSON.stringify({ ended: '2026-12-22T00:00:00Z' }));
  for (const n of [1, 2, 3]) fs.mkdirSync(slotPath(root, 'acme/widget', n), { recursive: true });

  const rows = list(root);
  const by = Object.fromEntries(rows.map((r) => [path.basename(r.path), r]));
  assert.equal(by['acme-widget.slot-1'].status, 'held');
  assert.equal(by['acme-widget.slot-1'].phase, 'evidence');
  assert.equal(by['acme-widget.slot-2'].status, 'stale');
  assert.equal(by['acme-widget.slot-3'].status, 'free');
  assert.equal(by['acme-widget-42'].kind, 'per-pr');

  const done = prune(root, { askGitHub: false, log: quiet });
  assert.ok(done.some((d) => /freed acme-widget\.slot-2: its run ended/.test(d)), done.join('\n'));
  assert.ok(done.some((d) => /removed acme-widget-42/.test(d)), done.join('\n'));
  assert.ok(!fs.existsSync(legacy));
  assert.ok(heldBy(root, held), 'a standing hold survives prune');
  assert.ok(fs.existsSync(path.join(ended, 'state.json')), 'run data is never touched');
  assert.ok(fs.existsSync(slotPath(root, 'acme/widget', 3)), 'a free slot stays without --free');
  prune(root, { free: true, askGitHub: false, log: quiet });
  assert.ok(!fs.existsSync(slotPath(root, 'acme/widget', 3)), '--free removes free slots');
});

// A run that is mid-take must never be broken by another: the old take made
// the lock first and wrote its owner after, and a second run broke it in
// that gap, so two reviews shared one checkout.
test('a lock with no owner is left alone while fresh, and broken once old', async (t) => {
  const { root } = setup(t);
  const slot = slotPath(root, 'acme/widget', 1);
  fs.mkdirSync(`${slot}.lock`, { recursive: true });
  assert.equal(staleReason(slot), null);
  assert.match(staleReason(slot, { now: Date.now() + 2 * 60_000 }), /names no owner/);
});

test('prune --dry-run says what it would do and changes nothing; a per-PR checkout written to deep inside is kept', async (t) => {
  const { dir, root, mkRun } = setup(t);
  fs.mkdirSync(root, { recursive: true });
  const old = new Date(Date.now() - 3 * 60 * 60_000);
  // idle: nothing written anywhere for 3h
  const idle = path.join(root, 'acme-widget-7');
  fs.mkdirSync(path.join(idle, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(idle, '.git'), 'gitdir: /nowhere\n');
  fs.writeFileSync(path.join(idle, 'pkg', 'a.go'), 'x');
  for (const p of [path.join(idle, 'pkg', 'a.go'), path.join(idle, 'pkg'), path.join(idle, '.git'), idle]) fs.utimesSync(p, old, old);
  // busy: top directory old, but a build just wrote deep inside
  const busy = path.join(root, 'acme-widget-8');
  fs.mkdirSync(path.join(busy, 'pkg', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(busy, '.git'), 'gitdir: /nowhere\n');
  fs.writeFileSync(path.join(busy, 'pkg', 'deep', 'out.o'), 'fresh');
  fs.utimesSync(busy, old, old);
  // a half-made checkout with no .git, idle
  const half = path.join(root, 'acme-widget-9');
  fs.mkdirSync(path.join(half, 'ecosystems'), { recursive: true });
  for (const p of [path.join(half, 'ecosystems'), half]) fs.utimesSync(p, old, old);
  // a stale slot hold
  const ended = mkRun('ended');
  await acquire({ root, repo: 'acme/widget', run: ended, pr: 1, pool: 1, pid: process.pid, log: quiet });
  fs.writeFileSync(path.join(ended, 'state.json'), JSON.stringify({ ended: '2026-12-22T00:00:00Z' }));
  fs.mkdirSync(slotPath(root, 'acme/widget', 1), { recursive: true });

  const said = prune(root, { dryRun: true, askGitHub: false, log: quiet });
  assert.ok(said.some((l) => /^would remove acme-widget-7: .* nothing written for \d+ min$/.test(l)), said.join('\n'));
  assert.ok(said.some((l) => /^would remove acme-widget-9: a half-made checkout/.test(l)), said.join('\n'));
  assert.ok(said.some((l) => /^kept acme-widget-8: written 0 min ago/.test(l)), said.join('\n'));
  assert.ok(said.some((l) => /^would free acme-widget\.slot-1: its run ended/.test(l)), said.join('\n'));
  for (const p of [idle, busy, half, `${slotPath(root, 'acme/widget', 1)}.lock`]) assert.ok(fs.existsSync(p), `dry run left ${p}`);

  const did = prune(root, { askGitHub: false, log: quiet });
  assert.ok(did.some((l) => /^removed acme-widget-7/.test(l)) && did.some((l) => /^freed acme-widget\.slot-1/.test(l)), did.join('\n'));
  assert.ok(!fs.existsSync(idle) && !fs.existsSync(half), 'idle and half-made checkouts are removed');
  assert.ok(fs.existsSync(busy), 'a checkout written to deep inside within the hour is kept');
  assert.ok(fs.existsSync(path.join(dir, 'ended', 'state.json')), 'run data is never touched');
});
