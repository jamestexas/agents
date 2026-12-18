#!/usr/bin/env node
// recheck-rendered.mjs [--root <runs dir>]... [--live] — re-run check.mjs over
// every run that rendered but was not posted and is still actionable, so a
// run rendered under an older check.mjs that fails a newer gate shows up after
// a pull instead of at preview.
//
// A run is a directory holding state.json; it is rendered-not-posted when its
// phase is "rendered" (state.mjs finish). Posted, open, abandoned and failed
// runs are not candidates, and neither are --fast and pinned (--at) runs,
// which check.mjs refuses by design. With no --root it walks
// $HUD_ROOT/projects (the run is the raw/ beside each PR note) and
// /tmp/review, whichever exist.
//
// Of the rendered runs, these are skipped rather than checked, in this order
// (each counts once, under the first rule it meets):
//   follow-up   state mode "followup" (followup.mjs gather): a follow-up
//               directory has no ledger, triage or findings, so check.mjs
//               would refuse it for files it never has.
//   superseded  another run of the same PR (repo and number, from state.json
//               only) started later: a newer run at any head replaces it.
//               Abandoned, failed and follow-up runs supersede nothing.
//   closed/moved  with --live only: the PR is merged or closed, or its live
//               head is not the run's head. One REST read of the repo's pulls
//               list (newest first, paged only as far as the oldest PR asked
//               about) through runGh, then one pulls/{n} read for any PR the
//               list did not reach. When gh fails the run is kept, checked,
//               and a `note:` line says why; nothing is dropped silently.
// A skipped run carrying a check_stale mark from an earlier recheck has the
// mark removed: it is no longer a run anyone will act on.
//
// For each checked run it records, in the run's state.json,
//   check_stale: { at, lines: [the failing gate lines check.mjs printed] }
// when check.mjs exits non-zero, and removes check_stale when it passes. This
// is data only: nothing here blocks or posts, and a reader (the HUD, a loop)
// may show it. state.json is otherwise state.mjs's fold of events.jsonl; the
// annotation sits outside that log, so the next state.mjs op rebuilds
// state.json without it (by then the run is posted, or `finish` re-ran
// check.mjs), and the next recheck writes it again if it still applies.
//
// Prints one line per stale run with its failing lines indented, any notes,
//   skipped: N follow-up, M superseded[, K closed/moved] (S of T rendered run(s); C checked)
// where N+M+K = S and S+C = T, then the count of checked and stale runs.
// Exit 0 whatever it finds; 2 on bad arguments.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runGh } from './gh-run.mjs';

const check = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check.mjs');

const args = process.argv.slice(2);
let roots = null;
let live = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root' && args[i + 1]) { (roots ??= []).push(args[++i]); continue; }
  if (args[i] === '--live') { live = true; continue; }
  console.error('usage: recheck-rendered.mjs [--root <runs dir>]... [--live]');
  process.exit(2);
}
roots ??= [path.join(process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), 'projects'), '/tmp/review'];

// A run's own subdirectories hold no runs; walking them is wasted reads.
const SKIP = new Set(['evidence', 'work', 'recheck', 'node_modules', '.git']);
const MAX_DEPTH = 10;
function runsUnder(dir, depth = 0, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  if (entries.some((e) => e.isFile() && e.name === 'state.json')) out.push(dir);
  if (depth >= MAX_DEPTH) return out;
  for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) runsUnder(path.join(dir, e.name), depth + 1, out);
  return out;
}

const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const writeJSON = (p, v) => {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n');
  fs.renameSync(tmp, p);
};

// The PR a run reviews, as `owner/repo#N`, from state.json's repo and pr (or
// a pr already written as `owner/repo#N`); null when it names none.
const prKey = (s) => {
  if (typeof s.pr === 'string' && /^[^/\s]+\/[^#\s]+#\d+$/.test(s.pr)) return s.pr;
  if (s.repo && /^\d+$/.test(String(s.pr ?? ''))) return `${s.repo}#${s.pr}`;
  return null;
};
const isFollowup = (s) => s.mode === 'followup' || String(s.schema ?? '').startsWith('review.followup-state/');
const startedAt = (s) => { const t = Date.parse(s?.started ?? ''); return Number.isNaN(t) ? null : t; };

// Every run, with its state, read once.
const all = [...new Set(roots.filter((r) => fs.existsSync(r)).flatMap((r) => runsUnder(path.resolve(r))))].sort()
  .map((run) => ({ run, statePath: path.join(run, 'state.json'), s: readJSON(path.join(run, 'state.json')) }))
  .filter((x) => x.s && typeof x.s === 'object');

// The newest start of a run that can replace another, per PR.
const newest = new Map();
for (const { s } of all) {
  const key = prKey(s);
  const t = startedAt(s);
  if (!key || t === null || isFollowup(s) || s.phase === 'abandoned' || s.phase === 'failed') continue;
  if (!newest.has(key) || newest.get(key) < t) newest.set(key, t);
}

const candidates = all.filter(({ s }) => s.phase === 'rendered' && s.mode !== 'fast' && !s.pinned);
const skip = { followup: [], superseded: [], closed: [] };
let pending = [];
for (const c of candidates) {
  const key = prKey(c.s);
  const t = startedAt(c.s);
  if (isFollowup(c.s)) skip.followup.push(c);
  else if (key && t !== null && newest.get(key) > t) skip.superseded.push(c);
  else pending.push(c);
}

// --live: the PR's state and head for each PR still pending, per repo.
const notes = [];
const PER_PAGE = 100;
const MAX_PAGES = 5;
const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const firstLine = (r) => String(r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n')[0];
function livePulls(repo, numbers) {
  const want = new Set(numbers);
  const found = new Map();
  const failed = new Map();
  const lowest = Math.min(...numbers);
  for (let page = 1; page <= MAX_PAGES && found.size < want.size; page++) {
    const r = runGh(['api', `repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=${PER_PAGE}&page=${page}`]);
    const list = r.status === 0 ? parse(r.stdout) : undefined;
    if (!Array.isArray(list)) {
      const why = r.status === 0 ? 'gh printed no pulls list' : `gh failed: ${firstLine(r)}`;
      if (page === 1) { for (const n of want) failed.set(n, why); return { found, failed }; }
      break;
    }
    for (const p of list) if (want.has(p?.number)) found.set(p.number, p);
    if (list.length < PER_PAGE || list.some((p) => typeof p?.number === 'number' && p.number <= lowest)) break;
  }
  for (const n of want) {
    if (found.has(n)) continue;
    const r = runGh(['api', `repos/${repo}/pulls/${n}`]);
    const p = r.status === 0 ? parse(r.stdout) : undefined;
    if (p && typeof p === 'object' && p.number === n) found.set(n, p);
    else failed.set(n, r.status === 0 ? 'gh printed no pull request' : `gh failed: ${firstLine(r)}`);
  }
  return { found, failed };
}
if (live) {
  const byRepo = new Map();
  for (const c of pending) {
    const key = prKey(c.s);
    if (!key) continue;
    const [, repo, n] = /^(.+)#(\d+)$/.exec(key);
    if (!byRepo.has(repo)) byRepo.set(repo, new Map());
    const prs = byRepo.get(repo);
    if (!prs.has(Number(n))) prs.set(Number(n), []);
    prs.get(Number(n)).push(c);
  }
  const closed = new Set();
  for (const [repo, prs] of byRepo) {
    const { found, failed } = livePulls(repo, [...prs.keys()]);
    const failedRuns = [];
    for (const [n, runs] of prs) {
      if (failed.has(n)) { failedRuns.push({ n, runs, why: failed.get(n) }); continue; }
      const p = found.get(n);
      const open = p.state === 'open' && !p.merged_at;
      const head = p.head?.sha ?? null;
      for (const c of runs) if (!open || (c.s.head && head && c.s.head !== head)) closed.add(c);
    }
    const whys = [...new Set(failedRuns.map((f) => f.why))];
    if (failedRuns.length) {
      const count = failedRuns.reduce((k, f) => k + f.runs.length, 0);
      notes.push(`note: could not read ${failedRuns.map((f) => `${repo}#${f.n}`).join(', ')} (${whys.join('; ')}); kept ${count} run(s) unfiltered`);
    }
  }
  skip.closed = pending.filter((c) => closed.has(c));
  pending = pending.filter((c) => !closed.has(c));
}

// A skipped run is no longer acted on, so an earlier recheck's mark goes.
for (const { statePath, s } of [...skip.followup, ...skip.superseded, ...skip.closed]) {
  if ('check_stale' in s) { delete s.check_stale; writeJSON(statePath, s); }
}

const stale = [];
for (const { run, statePath, s } of pending) {
  const r = spawnSync('node', [check, run], { encoding: 'utf8' });
  const lines = String(r.stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !/— ok$/.test(l));
  if (r.status === 0) {
    if ('check_stale' in s) { delete s.check_stale; writeJSON(statePath, s); }
    continue;
  }
  if (!lines.length) lines.push(`check.mjs exited ${r.status ?? r.signal}${r.stderr ? `: ${String(r.stderr).trim().split('\n')[0]}` : ''}`);
  writeJSON(statePath, { ...s, check_stale: { at: new Date().toISOString(), lines } });
  stale.push({ run, pr: prKey(s) ?? s.pr ?? null, lines });
}

for (const { run, pr, lines } of stale) {
  console.log(`stale: ${pr ?? '(no pr)'} ${run}`);
  for (const l of lines) console.log(`  ${l}`);
}
for (const n of notes) console.log(n);
const skipped = skip.followup.length + skip.superseded.length + skip.closed.length;
console.log(`skipped: ${skip.followup.length} follow-up, ${skip.superseded.length} superseded${live ? `, ${skip.closed.length} closed/moved` : ''} (${skipped} of ${candidates.length} rendered run(s); ${pending.length} checked)`);
console.log(`recheck-rendered: ${pending.length} rendered run(s), ${stale.length} stale`);
