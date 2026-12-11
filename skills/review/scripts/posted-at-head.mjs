#!/usr/bin/env node
// posted-at-head.mjs <run> [--record]
//
// GitHub is the record of what was posted. A review the operator posted by
// hand (the web UI, `gh api .../reviews`) never went through post.mjs, so the
// run's state.json does not know it, and every reader of run state would show
// the rendered verdict as still waiting on the operator. This is the one
// check every reader uses: the operator's latest review on the pull request
// at the run's head counts as posted, with its state, url and time.
//
// Prints {"posted": {url, state, at} | null}. With --record, a posted review
// the run does not know yet is written with `state.mjs <run> posted`, so later
// readers need no GitHub call. Exit 0 either way; 1 when GitHub can't be read.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * The operator's latest submitted review at `head`, from reviews in either
 * shape GitHub returns: REST (`user.login`, `commit_id`, `submitted_at`,
 * `html_url`) or `gh pr view --json reviews` (`author.login`, `commit.oid`,
 * `submittedAt`). Pending reviews are drafts nobody else can see: not posted.
 * @returns {{url: string|null, state: string, at: string|null} | null}
 */
export function postedAtHead(reviews, viewer, head) {
  if (!Array.isArray(reviews) || !viewer || !head) return null;
  const norm = reviews
    .map((r) => ({
      login: r?.user?.login ?? r?.author?.login ?? null,
      commit: r?.commit_id ?? r?.commit?.oid ?? null,
      state: r?.state ?? null,
      at: r?.submitted_at ?? r?.submittedAt ?? null,
      url: r?.html_url ?? r?.url ?? null,
    }))
    .filter((r) => r.login === viewer && r.commit === head && r.state && r.state !== 'PENDING');
  norm.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const last = norm.at(-1);
  return last ? { url: last.url, state: last.state, at: last.at } : null;
}

const readJSON = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

function gh(args) {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 60000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * Checks GitHub for the run's PR at its head. `runGh` is injectable for tests.
 * @returns {{ok: true, posted: object|null} | {ok: false, reason: string}}
 */
export function check(run, { runGh = gh } = {}) {
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  const target = readJSON(path.join(run, 'evidence', 'target.json')) ?? {};
  const repo = s.repo ?? target.repo;
  const pr = s.pr ?? target.pr;
  const head = s.pinned ? null : (s.head ?? target.head);
  if (!repo || !pr || !head) return { ok: false, reason: 'the run names no repo, pr and head' };
  let viewer = s.viewer ?? null;
  if (!viewer) {
    const me = runGh(['api', 'user', '--jq', '.login']);
    viewer = me.status === 0 ? me.stdout.trim() : null;
  }
  if (!viewer) return { ok: false, reason: 'could not tell who the operator is (gh api user)' };
  const r = runGh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${pr}/reviews?per_page=100`]);
  let reviews;
  try {
    reviews = JSON.parse(r.stdout).flat();
  } catch {
    reviews = undefined;
  }
  if (r.status !== 0 || !Array.isArray(reviews)) return { ok: false, reason: `could not read the reviews: ${r.stderr.trim().split('\n').pop() || 'gh failed'}` };
  return { ok: true, posted: postedAtHead(reviews, viewer, head) };
}

function main(argv) {
  const [run, flag] = argv;
  if (!run || (flag && flag !== '--record')) {
    console.error('usage: posted-at-head.mjs <run> [--record]');
    return 2;
  }
  const r = check(run);
  if (!r.ok) {
    console.error(`posted-at-head: ${r.reason}`);
    return 1;
  }
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  if (flag === '--record' && r.posted && !s.posted && r.posted.url) {
    spawnSync(process.execPath, [path.join(here, 'state.mjs'), run, 'posted', `url=${r.posted.url}`, `state=${r.posted.state}`], { stdio: 'inherit' });
  }
  console.log(JSON.stringify({ posted: r.posted }));
  return 0;
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
