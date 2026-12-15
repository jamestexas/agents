#!/usr/bin/env node
// still-waiting.mjs <run>
//
// Whether a rendered review still waits on the operator, asked of GitHub now:
// the check a HUD loop's `done.awaiting.check` runs, so `hud loop pending`
// drops a review the moment nothing is left to do with it. Three things end
// the wait:
//
//   - the operator posted at the run's head, by any route (posted-at-head.mjs's
//     check, the one every reader of run state uses);
//   - the pull request is closed or merged;
//   - its head moved past the run's head, so the rendered verdict is about a
//     commit nobody is asked to review any more (post.mjs would refuse it).
//
// Exit 0: still waiting. Exit 3: not waiting; the last stdout line says why.
// Exit 1: could not tell (GitHub unreadable, a run that names no PR), with the
// reason on stderr. Reads only: it records nothing, so it is safe to run
// against a read-only copy of another machine's tree.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './posted-at-head.mjs';

export const HANDLED = 3;

function gh(args) {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 60000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const readJSON = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * `{waiting: true}`, `{waiting: false, why}`, or `{error}` when it cannot tell.
 * `runGh` is injectable for tests.
 */
export function stillWaiting(run, { runGh = gh } = {}) {
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  const target = readJSON(path.join(run, 'evidence', 'target.json')) ?? {};
  const repo = s.repo ?? target.repo;
  const pr = s.pr ?? target.pr;
  const head = s.head ?? target.head;
  if (!repo || !pr || !head) return { error: 'the run names no repo, pr and head' };
  const view = runGh(['pr', 'view', String(pr), '-R', repo, '--json', 'state,headRefOid']);
  let live;
  try {
    live = JSON.parse(view.stdout);
  } catch {
    live = null;
  }
  if (view.status !== 0 || !live?.state) return { error: `could not read the pull request: ${view.stderr.trim().split('\n').pop() || 'gh failed'}` };
  if (live.state !== 'OPEN') return { waiting: false, why: `the pull request is ${String(live.state).toLowerCase()}` };
  if (live.headRefOid && live.headRefOid !== head) return { waiting: false, why: `its head moved to ${live.headRefOid.slice(0, 8)}; the review is for ${head.slice(0, 8)}` };
  const posted = check(run, { runGh });
  if (!posted.ok) return { error: posted.reason };
  if (posted.posted) return { waiting: false, why: `posted ${posted.posted.state} at ${head.slice(0, 8)}` };
  return { waiting: true };
}

function main(argv) {
  const [run] = argv;
  if (!run || argv.length > 1) {
    console.error('usage: still-waiting.mjs <run>');
    return 2;
  }
  const r = stillWaiting(run);
  if (r.error) {
    console.error(`still-waiting: ${r.error}`);
    return 1;
  }
  console.log(r.waiting ? 'waiting' : r.why);
  return r.waiting ? 0 : HANDLED;
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
