#!/usr/bin/env node
// posted-at-head.mjs <run> [--record]
//
// GitHub is the record of what was posted. A review the operator posted by
// hand (the web UI, `gh api .../reviews`) never went through post.mjs, so the
// run's state.json does not know it, and every reader of run state would show
// the rendered verdict as still waiting on the operator. This is the one
// check every reader of a run's post uses: the operator's latest review on
// the pull request at the run's head, submitted at or after the run started
// (state.json `started`), counts as this run's post, with its state, url and
// time.
//
// The start is the cutoff because a head is not a run. A fresh run at an
// unchanged head (`--fresh`, every escalated follow-up) shares its head with
// every earlier review of it; an earlier review answered an earlier run, and
// adopting it would mark this run posted with someone else's url and leave
// it unpostable. A run with no parsable start adopts nothing from GitHub:
// whether the review is this run's cannot be told, and the safe error is a
// run that still shows as postable (post.mjs send then refuses rather than
// post a second review over it; see there), never one silently marked posted
// with an older review. The earlier, or unplaceable, review is reported as
// `earlier`, so a reader can say why it did not count.
//
// `anyAtHead` asks the HUD loop's different question, "is this a head you
// reviewed?" (still-waiting.mjs): any review of yours at the head, no cutoff.
//
// Prints {"posted": {url, state, at} | null, "earlier": ... | null,
// "start": iso | null}. With --record, a posted review the run does not know
// yet is written with `state.mjs <run> posted`, so later readers need no
// GitHub call; `earlier` never is. Exit 0 either way; 1 when GitHub can't be
// read.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGh } from './gh-run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * The operator's latest submitted review at `head`, from reviews in either
 * shape GitHub returns: REST (`user.login`, `commit_id`, `submitted_at`,
 * `html_url`) or `gh pr view --json reviews` (`author.login`, `commit.oid`,
 * `submittedAt`). Pending reviews are drafts nobody else can see: not posted.
 * With `after` (an ISO time or epoch ms), only a review submitted at or after
 * it counts; one with no parsable time cannot be placed and does not.
 * @returns {{url: string|null, state: string, at: string|null} | null}
 */
export function postedAtHead(reviews, viewer, head, { after } = {}) {
  if (!Array.isArray(reviews) || !viewer || !head) return null;
  const cut = after === undefined ? null : typeof after === 'number' ? after : Date.parse(after ?? '');
  if (after !== undefined && Number.isNaN(cut)) return null;
  const norm = reviews
    .map((r) => ({
      login: r?.user?.login ?? r?.author?.login ?? null,
      commit: r?.commit_id ?? r?.commit?.oid ?? null,
      state: r?.state ?? null,
      at: r?.submitted_at ?? r?.submittedAt ?? null,
      url: r?.html_url ?? r?.url ?? null,
    }))
    .filter((r) => r.login === viewer && r.commit === head && r.state && r.state !== 'PENDING')
    .filter((r) => cut === null || Date.parse(r.at ?? '') >= cut);
  norm.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const last = norm.at(-1);
  return last ? { url: last.url, state: last.state, at: last.at } : null;
}

/** The run's start (state.json `started`) as an ISO string, or null when it is missing or unparsable. */
export function runStart(s) {
  const t = Date.parse(s?.started ?? '');
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * Which review at the head is this run's post. `posted` counts only a review
 * submitted at or after the run's start; `earlier` is the latest one that
 * did not count (before the start, or any at all when the start is unknown).
 * @returns {{posted: object|null, earlier: object|null, start: string|null}}
 */
export function postedForRun(reviews, viewer, head, s) {
  const start = runStart(s);
  const posted = start === null ? null : postedAtHead(reviews, viewer, head, { after: start });
  const earlier = posted ? null : postedAtHead(reviews, viewer, head);
  return { posted, earlier, start };
}

const readJSON = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

const gh = (args) => runGh(args);

/**
 * Checks GitHub for the run's PR at its head. `runGh` is injectable for tests.
 * By default only a review submitted since the run started is its post
 * (postedForRun); `anyAtHead` drops the cutoff, for still-waiting.mjs.
 * @returns {{ok: true, posted: object|null, earlier: object|null, start: string|null} | {ok: false, reason: string}}
 */
export function check(run, { runGh = gh, anyAtHead = false } = {}) {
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
  if (anyAtHead) return { ok: true, posted: postedAtHead(reviews, viewer, head), earlier: null, start: runStart(s) };
  return { ok: true, ...postedForRun(reviews, viewer, head, s) };
}

function defaultRecord(run, url, state) {
  spawnSync(process.execPath, [path.join(here, 'state.mjs'), run, 'posted', `url=${url}`, `state=${state}`], { stdio: 'inherit' });
}

/** The CLI; `runGh`, `record` and the output streams are injectable for tests. */
export function main(argv, { runGh = gh, record = defaultRecord, log = console.log, error = console.error } = {}) {
  const [run, flag] = argv;
  if (!run || (flag && flag !== '--record')) {
    error('usage: posted-at-head.mjs <run> [--record]');
    return 2;
  }
  const r = check(run, { runGh });
  if (!r.ok) {
    error(`posted-at-head: ${r.reason}`);
    return 1;
  }
  const s = readJSON(path.join(run, 'state.json')) ?? {};
  // Only this run's post is ever recorded; `earlier` is an older run's answer.
  if (flag === '--record' && r.posted && !s.posted && r.posted.url) record(run, r.posted.url, r.posted.state);
  if (r.earlier && !r.posted) error(r.start ? `posted-at-head: your ${r.earlier.state} at this head (${r.earlier.at ?? 'no time'}) predates this run (started ${r.start}); not this run's post` : `posted-at-head: your ${r.earlier.state} at this head (${r.earlier.at ?? 'no time'}) cannot be placed: the run has no readable start; not recorded`);
  log(JSON.stringify({ posted: r.posted, earlier: r.earlier, start: r.start }));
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
