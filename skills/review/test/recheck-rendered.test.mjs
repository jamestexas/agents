import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'scripts', 'recheck-rendered.mjs');

// A runs root holding copies of fixtures/good, each under its own PR folder
// (the HUD layout: projects/<p>/prs/PR-N/raw/), with the given state.json.
// `stale` adds a checks probe and a post.md citing a review-gated check on a
// non-approving verdict, which today's check.mjs refuses.
const makeRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rv-recheck-'));
const addRun = (root, n, state, { stale = false } = {}) => {
  const dir = path.join(root, 'projects', 'p', 'prs', `PR-${n}`, 'raw');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ pr: `o/r#${n}`, ...state }, null, 2) + '\n');
  if (stale) {
    fs.mkdirSync(path.join(dir, 'evidence', 'probes', 'core'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'evidence', 'probes', 'core', 'pr-checks.out'), JSON.stringify([{ name: 'codeowners-gate', state: 'FAILURE' }]));
    const s = path.join(dir, 'work', 'summary.md');
    fs.writeFileSync(s, fs.readFileSync(s, 'utf8').replace(/^\*\*Verdict\*\*.*$/m, '**Verdict** — REQUEST_CHANGES. `codeowners-gate` is red. Turned on ledger row 1.'));
  }
  return dir;
};
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const recheck = (root) => spawnSync('node', [script, '--root', root], { encoding: 'utf8', env: { ...process.env, HUD_ROOT: root } });

test('recheck-rendered: a rendered run the current check.mjs refuses gets check_stale with its failing lines', () => {
  const root = makeRoot();
  const dir = addRun(root, 1, { phase: 'rendered' }, { stale: true });
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  const s = state(dir);
  assert.ok(s.check_stale, JSON.stringify(s));
  assert.match(s.check_stale.at, /^\d{4}-\d\d-\d\dT/);
  assert.ok(s.check_stale.lines.some((l) => /^checks: the verdict line names codeowners-gate/.test(l)), s.check_stale.lines.join('\n'));
  assert.ok(s.check_stale.lines.every((l) => !/— ok$/.test(l)));
  assert.equal(s.phase, 'rendered');
  assert.match(r.stdout, /o\/r#1/);
  assert.match(r.stdout, /1 rendered run\(s\), 1 stale/);
});

test('recheck-rendered: a rendered run that passes gets no check_stale, and a stale mark is cleared', () => {
  const root = makeRoot();
  const fresh = addRun(root, 2, { phase: 'rendered' });
  const cleared = addRun(root, 3, { phase: 'rendered', check_stale: { at: '2026-01-01T00:00:00Z', lines: ['checks: old'] } });
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal('check_stale' in state(fresh), false);
  assert.equal('check_stale' in state(cleared), false);
  assert.match(r.stdout, /2 rendered run\(s\), 0 stale/);
});

test('recheck-rendered: a posted run is skipped, even one the gates would refuse', () => {
  const root = makeRoot();
  const dir = addRun(root, 4, { phase: 'posted', posted: { url: 'u', state: 'COMMENTED', at: 't' } }, { stale: true });
  const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before);
  assert.match(r.stdout, /0 rendered run\(s\), 0 stale/);
});

test('recheck-rendered: fast and pinned runs are never postable, so they are skipped', () => {
  const root = makeRoot();
  const fast = addRun(root, 5, { phase: 'rendered', mode: 'fast' }, { stale: true });
  const pinned = addRun(root, 6, { phase: 'rendered', pinned: 'a'.repeat(40) }, { stale: true });
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal('check_stale' in state(fast), false);
  assert.equal('check_stale' in state(pinned), false);
});

// Only actionable runs are rechecked. A follow-up directory is not a full run
// (it never has a ledger, triage or findings), a run a later run of the same
// PR replaced is history, and with --live a run whose PR merged or closed, or
// whose head is no longer the PR's, can never be posted.

// addRun with a name rather than a number, so several runs of one PR sit side
// by side (PR-7-old, PR-7-new); the PR itself comes from the state.
const addRunAt = addRun;
// A follow-up directory as followup.mjs writes it: state.json and its own
// evidence, none of a full run's files.
const addFollowup = (root, name, state) => {
  const dir = path.join(root, 'projects', 'p', 'prs', `PR-${name}`, 'followup');
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'followup.json'), '{}\n');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ schema: 'review.followup-state/1', mode: 'followup', repo: 'o/r', pr: 1, head: 'f'.repeat(40), phase: 'rendered', started: '2026-03-01T00:00:00Z', ...state }, null, 2) + '\n');
  return dir;
};
// A stub gh on PATH. `pulls` maps a repo to the PRs its REST pulls list
// returns; `fail` makes every call exit 1. Each call's args land in the log.
const stubGh = (root, { pulls = {}, fail = false } = {}) => {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(root, 'gh.log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(root, 'pulls.json'), JSON.stringify(pulls));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (${fail}) { process.stderr.write('HTTP 502: Bad Gateway\\n'); process.exit(1); }
const pulls = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root, 'pulls.json'))}, 'utf8'));
const m = args[0] === 'api' && /^repos\\/([^/]+\\/[^/]+)\\/pulls(?:\\/(\\d+))?(?:\\?(.*))?$/.exec(args[1]);
if (!m) { process.stderr.write('stub gh: unexpected ' + args.join(' ') + '\\n'); process.exit(1); }
const list = pulls[m[1]] ?? [];
if (m[2]) {
  const one = list.find((p) => p.number === Number(m[2]));
  if (!one) { process.stderr.write('HTTP 404: Not Found\\n'); process.exit(1); }
  process.stdout.write(JSON.stringify(one));
} else {
  const page = Number(new URLSearchParams(m[3] ?? '').get('page') ?? 1);
  process.stdout.write(JSON.stringify(page === 1 ? list : []));
}
`, { mode: 0o755 });
  return { log, env: { PATH: `${bin}:${process.env.PATH}` } };
};
const ghCalls = (log) => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const recheckWith = (root, extra = [], env = {}) => spawnSync('node', [script, '--root', root, ...extra], { encoding: 'utf8', env: { ...process.env, HUD_ROOT: root, ...env } });
const pr = (number, sha, { state = 'open', merged_at = null } = {}) => ({ number, state, merged_at, head: { sha } });
const H = (c) => c.repeat(40);

test('recheck-rendered: a follow-up run is skipped, not checked as a full run, and an old stale mark is cleared', () => {
  const root = makeRoot();
  const fu = addFollowup(root, 20, { check_stale: { at: '2026-01-01T00:00:00Z', lines: ['ledger: missing'] } });
  const r = recheck(root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal('check_stale' in state(fu), false, JSON.stringify(state(fu)));
  assert.doesNotMatch(r.stdout, /^stale:/m);
  assert.match(r.stdout, /^skipped: 1 follow-up, 0 superseded \(1 of 1 rendered run\(s\); 0 checked\)$/m);
  assert.match(r.stdout, /0 rendered run\(s\), 0 stale/);
});

test('recheck-rendered: a run superseded by a later run of the same PR is skipped, from state.json alone', () => {
  const root = makeRoot();
  const { log, env } = stubGh(root, { fail: true });
  // PR 7: an older run at head a (stale, marked) and a newer one at head b.
  const old7 = addRunAt(root, '7-old', { repo: 'o/r', pr: 7, head: H('a'), started: '2026-01-01T00:00:00Z', phase: 'rendered', check_stale: { at: '2026-01-02T00:00:00Z', lines: ['checks: old'] } }, { stale: true });
  const new7 = addRunAt(root, '7-new', { repo: 'o/r', pr: 7, head: H('b'), started: '2026-02-01T00:00:00Z', phase: 'rendered' });
  // PR 9: a rendered run, then a later run at the same head that posted.
  const old9 = addRunAt(root, '9-old', { repo: 'o/r', pr: 9, head: H('c'), started: '2026-01-01T00:00:00Z', phase: 'rendered' }, { stale: true });
  addRunAt(root, '9-new', { repo: 'o/r', pr: 9, head: H('c'), started: '2026-01-05T00:00:00Z', phase: 'posted', posted: { url: 'u', state: 'COMMENTED', at: 't' } });
  // PR 8 has one run, older than both: another PR's runs do not supersede it.
  const only8 = addRunAt(root, '8', { repo: 'o/r', pr: 8, head: H('d'), started: '2025-12-01T00:00:00Z', phase: 'rendered' });
  const r = recheckWith(root, [], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal('check_stale' in state(old7), false, 'a superseded run loses its stale mark');
  assert.equal('check_stale' in state(old9), false, 'a superseded run is not checked');
  assert.equal('check_stale' in state(new7), false);
  assert.equal('check_stale' in state(only8), false);
  assert.match(r.stdout, /^skipped: 0 follow-up, 2 superseded \(2 of 4 rendered run\(s\); 2 checked\)$/m);
  assert.match(r.stdout, /2 rendered run\(s\), 0 stale/);
  assert.deepEqual(ghCalls(log), [], 'without --live, gh is never called');
});

test('recheck-rendered: --live skips runs whose PR merged or closed or whose head moved, in one gh read per repo', () => {
  const root = makeRoot();
  const { log, env } = stubGh(root, { pulls: { 'o/r': [pr(10, H('1')), pr(11, H('2'), { state: 'closed', merged_at: '2026-02-02T00:00:00Z' }), pr(12, H('3'), { state: 'closed' }), pr(13, H('9'))] } });
  const keep = addRunAt(root, 10, { repo: 'o/r', pr: 10, head: H('1'), started: '2026-01-01T00:00:00Z', phase: 'rendered' }, { stale: true });
  const merged = addRunAt(root, 11, { repo: 'o/r', pr: 11, head: H('2'), started: '2026-01-01T00:00:00Z', phase: 'rendered', check_stale: { at: 't', lines: ['x'] } }, { stale: true });
  const closed = addRunAt(root, 12, { repo: 'o/r', pr: 12, head: H('3'), started: '2026-01-01T00:00:00Z', phase: 'rendered' }, { stale: true });
  const moved = addRunAt(root, 13, { repo: 'o/r', pr: 13, head: H('4'), started: '2026-01-01T00:00:00Z', phase: 'rendered' }, { stale: true });
  const r = recheckWith(root, ['--live'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(state(keep).check_stale, 'the open run at the live head is still checked');
  for (const d of [merged, closed, moved]) assert.equal('check_stale' in state(d), false, d);
  assert.match(r.stdout, /^skipped: 0 follow-up, 0 superseded, 3 closed\/moved \(3 of 4 rendered run\(s\); 1 checked\)$/m);
  assert.match(r.stdout, /1 rendered run\(s\), 1 stale/);
  const calls = ghCalls(log);
  assert.equal(calls.length, 1, JSON.stringify(calls));
  assert.equal(calls[0][0], 'api');
  assert.match(calls[0][1], /^repos\/o\/r\/pulls\?/);
});

test('recheck-rendered: --live with gh failing keeps every run and says so', () => {
  const root = makeRoot();
  const { env } = stubGh(root, { fail: true });
  const a = addRunAt(root, 30, { repo: 'o/r', pr: 30, head: H('1'), started: '2026-01-01T00:00:00Z', phase: 'rendered' }, { stale: true });
  const b = addRunAt(root, 31, { repo: 'o/r', pr: 31, head: H('2'), started: '2026-01-01T00:00:00Z', phase: 'rendered' });
  const r = recheckWith(root, ['--live'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(state(a).check_stale, 'kept and checked');
  assert.equal('check_stale' in state(b), false);
  assert.match(r.stdout, /^note: .*o\/r.*gh.*(502|failed)/m);
  assert.match(r.stdout, /^note: .*kept 2 run\(s\)/m);
  assert.match(r.stdout, /^skipped: 0 follow-up, 0 superseded, 0 closed\/moved \(0 of 2 rendered run\(s\); 2 checked\)$/m);
});

test('recheck-rendered: --live keeps a run whose PR the list missed and gh cannot read, with a note', () => {
  const root = makeRoot();
  const { log, env } = stubGh(root, { pulls: { 'o/r': [pr(40, H('1'))] } });
  addRunAt(root, 40, { repo: 'o/r', pr: 40, head: H('1'), started: '2026-01-01T00:00:00Z', phase: 'rendered' });
  const lost = addRunAt(root, 41, { repo: 'o/r', pr: 41, head: H('2'), started: '2026-01-01T00:00:00Z', phase: 'rendered' }, { stale: true });
  const r = recheckWith(root, ['--live'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(state(lost).check_stale, 'kept and checked');
  assert.match(r.stdout, /^note: .*o\/r#41.*kept/m);
  assert.ok(ghCalls(log).some((c) => c[1] === 'repos/o/r/pulls/41'), 'the missing PR is read on its own');
});

test('recheck-rendered: the skipped counts and the checked count add up to every rendered run', () => {
  const root = makeRoot();
  const { env } = stubGh(root, { pulls: { 'o/r': [pr(50, H('1')), pr(51, H('2'), { state: 'closed' })] } });
  addFollowup(root, 50, { pr: 50 });
  addRunAt(root, '50-old', { repo: 'o/r', pr: 50, head: H('0'), started: '2026-01-01T00:00:00Z', phase: 'rendered' });
  addRunAt(root, '50-new', { repo: 'o/r', pr: 50, head: H('1'), started: '2026-01-03T00:00:00Z', phase: 'rendered' });
  addRunAt(root, 51, { repo: 'o/r', pr: 51, head: H('2'), started: '2026-01-01T00:00:00Z', phase: 'rendered' });
  const r = recheckWith(root, ['--live'], env);
  assert.equal(r.status, 0, r.stderr);
  const m = /^skipped: (\d+) follow-up, (\d+) superseded, (\d+) closed\/moved \((\d+) of (\d+) rendered run\(s\); (\d+) checked\)$/m.exec(r.stdout);
  assert.ok(m, r.stdout);
  const [f, s, c, skipped, total, checked] = m.slice(1).map(Number);
  assert.deepEqual([f, s, c, checked, total], [1, 1, 1, 1, 4]);
  assert.equal(f + s + c, skipped);
  assert.equal(skipped + checked, total);
});
