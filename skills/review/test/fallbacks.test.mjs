// The fallback record: every fallback the skill takes leaves one JSON line in
// $HUD_ROOT/fallbacks.jsonl, with the real reason, so how often they happen
// can be counted. Fixtures are synthetic; GitHub is a stub (a function, or a
// fake `gh` on PATH). No test touches a real HUD tree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { send, stage } from '../scripts/post.mjs';
import { runGh } from '../scripts/gh-run.mjs';
import { FALLBACKS_FILE, recordFallback } from '../scripts/fallbacks.mjs';
import { expectedVerdict, runInputs } from '../scripts/verdict.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const HEAD = 'abc123';
const PATCH = 'diff --git a/svc/a.go b/svc/a.go\n--- a/svc/a.go\n+++ b/svc/a.go\n@@ -10,3 +10,4 @@ func f() {\n keep\n-gone\n+new one\n+new two\n keep\n';
const POLICY = '---\nprefix: "[bot] "\nown: stage\n---\n\n# prose\n';
const GATED = POLICY.replace('own: stage', 'own: stage\napprove_gate_check: Example gate\napprove_gate_wait_min: 0');

function staged({ policy = POLICY, verdict = 'APPROVE', render = null } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-fallback-'));
  const run = path.join(base, 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), run, { recursive: true });
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 123, head: HEAD, phase: 'rendered', verdict, mode: 'default', viewer: 'octo-cat', posted: null }));
  fs.writeFileSync(path.join(run, 'work', 'freshness.json'), JSON.stringify({ state: { value: 'OPEN', open: true }, head: { then: HEAD, now: HEAD, moved: false }, verdict_cap: null }));
  // The findings the verdict stands on (stage and send recompute it).
  const findings = verdict === 'REQUEST_CHANGES' ? [{ tag: 'Blocking', title: 'nil deref on retry', file_line: 'svc/a.go:41', blast: 'every retry', rows: [1], claims: ['c1'] }]
    : verdict === 'COMMENT' ? [{ tag: 'Question', title: 'is the retry reachable', file_line: 'svc/a.go:40', blast: 'retries', rows: [2], claims: ['c2'], could_block: true }] : [];
  fs.writeFileSync(path.join(run, 'work', 'findings.json'), JSON.stringify(findings));
  fs.writeFileSync(path.join(run, 'work', 'post.md'), 'TL;DR: fine.');
  fs.mkdirSync(path.join(run, 'evidence', 'git'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'git', 'diff.patch'), PATCH);
  fs.mkdirSync(path.join(run, 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'pr', 'context.json'), JSON.stringify({ pr: { author: 'someone' }, reviews: { status: 'empty', items: [] }, threads: { status: 'ok', items: [] } }));
  // What `state.mjs finish` writes: the verdict and the digest of its inputs.
  const inputs = runInputs(run);
  fs.writeFileSync(path.join(run, 'work', 'verdict.json'), JSON.stringify({ verdict, expected: expectedVerdict({ ...inputs, classified: inputs.classified ?? [] }).verdict, inputs_digest: inputs.inputs_digest }));
  const root = path.join(base, 'hud');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'review-policy.md'), render ? policy.replace('own: stage', `own: stage\nrender: ${render}`) : policy);
  const r = stage(run, { root, runCheck: () => true, autoMerge: () => false });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify(r.payload));
  return { run, root };
}

const ledger = (root) => {
  try {
    return fs.readFileSync(path.join(root, FALLBACKS_FILE), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const FIELDS = ['at', 'source', 'kind', 'pr', 'head', 'from', 'to', 'reason', 'changed_outcome'];
const shaped = (rec) => {
  assert.deepEqual(Object.keys(rec).sort(), [...FIELDS].sort());
  assert.ok(Number.isFinite(Date.parse(rec.at)), 'at is ISO');
  assert.equal(rec.source, 'review');
  assert.equal(typeof rec.changed_outcome, 'boolean');
};

const threadsReply = JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
const prView = (head = HEAD) => JSON.stringify({ state: 'OPEN', isDraft: false, headRefOid: head, autoMergeRequest: null, reviews: [] });
/** A function gh: pr view and graphql answer; check-runs from `runs`; the post from `post`. */
const fnGh = ({ runs = [], graphql = null, prFails = false, post = { html_url: 'https://example.test/r/1', state: 'COMMENTED' } } = {}) => {
  const calls = [];
  const fn = (args, input) => {
    calls.push({ args, input });
    const LIMITED = { status: 1, stdout: '', stderr: 'GraphQL: API rate limit already exceeded for user ID 1.' };
    if (args[0] === 'pr') return prFails ? LIMITED : { status: 0, stdout: prView(), stderr: '' };
    if (args[1] === 'graphql') return graphql ?? { status: 0, stdout: threadsReply, stderr: '' };
    if (args.includes('--input')) return { status: 0, stdout: JSON.stringify(post), stderr: '' };
    const p = args.find((a) => typeof a === 'string' && a.startsWith('repos/'))?.split('?')[0] ?? '';
    if (p.endsWith('/check-runs')) return { status: 0, stdout: JSON.stringify([{ total_count: runs.length, check_runs: runs }]), stderr: '' };
    if (p === 'repos/o/r/pulls/123') return { status: 0, stdout: JSON.stringify({ number: 123, state: 'open', draft: false, merged_at: null, head: { sha: HEAD, ref: 'feat' }, base: { sha: 'b'.repeat(40), ref: 'main', repo: { default_branch: 'main' } }, user: { login: 'someone', type: 'User' }, auto_merge: null }), stderr: '' };
    if (p === 'repos/o/r/pulls/123/reviews' || p === 'repos/o/r/pulls/123/comments') return { status: 0, stdout: '[[]]', stderr: '' };
    // the base branch's required checks (approve-gate.mjs): none
    if (p === 'repos/o/r/branches/main') return { status: 0, stdout: JSON.stringify({ name: 'main', protected: false }), stderr: '' };
    if (p === 'repos/o/r/rules/branches/main') return { status: 0, stdout: '[[]]', stderr: '' };
    if (p.endsWith('/status')) return { status: 0, stdout: JSON.stringify([{ state: 'success', statuses: [] }]), stderr: '' };
    if (p === 'repos/o/r/actions/runs') return { status: 0, stdout: JSON.stringify([{ total_count: 0, workflow_runs: [] }]), stderr: '' };
    return { status: 1, stdout: '', stderr: `HTTP 404 ${p}` };
  };
  fn.calls = calls;
  return fn;
};
const clock = () => { let t = 0; return { now: () => t, sleep: (ms) => { t += ms; } }; };

// A fake gh on PATH: answers pr view and the threads query, and for check
// runs either fails the way GitHub does or prints more than the buffer holds.
function pathGh(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-fallback-gh-'));
  const bin = path.join(dir, 'gh');
  // process.exitCode, not process.exit(): exit() cuts a large write to a pipe short.
  fs.writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'pr') process.stdout.write(${JSON.stringify(prView())});
else if (args[1] === 'graphql') process.stdout.write(${JSON.stringify(threadsReply)});
else if (args.includes('repos/o/r/pulls/123')) process.stdout.write(JSON.stringify({ number: 123, head: { sha: ${JSON.stringify(HEAD)} }, base: { ref: 'main' } }));
else if (args.includes('repos/o/r/branches/main')) process.stdout.write(JSON.stringify({ name: 'main', protected: false }));
else if (args.some((a) => a.startsWith('repos/o/r/rules/branches/main'))) process.stdout.write('[[]]');
else if (args.some((a) => a.includes('check-runs')) && ${JSON.stringify(mode)} === 'http') { process.stderr.write('gh: HTTP 503: Service Unavailable (https://api.github.com/x)\\n'); process.exitCode = 1; }
else if (args.some((a) => a.includes('check-runs'))) process.stdout.write(JSON.stringify([{ total_count: 1, check_runs: [{ name: 'Example gate', status: 'completed', conclusion: 'success', output: { title: 'x'.repeat(2 * 1024 * 1024) } }] }]));
else { process.stderr.write('unexpected ' + args.join(' ') + '\\n'); process.exitCode = 1; }
`);
  fs.chmodSync(bin, 0o755);
  const env = { PATH: `${dir}${path.delimiter}${process.env.PATH}` };
  return (args, input) => runGh(args, { input, env, maxBuffer: 256 * 1024 });
}

test('recordFallback appends one JSON line with every field, and swallows a write it cannot make', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-fallback-root-'));
  recordFallback({ kind: 'gate_held', pr: 'o/r#123', head: HEAD, from: 'APPROVE', to: 'held', reason: 'HTTP 503', changed_outcome: true }, { root });
  recordFallback({ kind: 'rest_recheck', pr: 'o/r#123', head: HEAD, from: 'GraphQL', to: 'REST', reason: 'rate limit', changed_outcome: false }, { root });
  const recs = ledger(root);
  assert.equal(recs.length, 2);
  recs.forEach(shaped);
  assert.deepEqual(recs.map((r) => r.kind), ['gate_held', 'rest_recheck']);
  // a root that cannot be written to: nothing thrown
  assert.doesNotThrow(() => recordFallback({ kind: 'gate_held', changed_outcome: true }, { root: path.join(root, 'no', 'such', 'dir'), warn: () => {} }));
});

test('gate: a fake gh failing the check-runs read holds the post, recorded with the HTTP error as the reason', () => {
  const { run, root } = staged({ policy: GATED });
  const r = send(run, HEAD, { root, runGh: pathGh('http'), record: () => {}, gate: clock() });
  assert.equal(r.held, true, JSON.stringify(r));
  const recs = ledger(root).filter((x) => x.kind === 'gate_held');
  assert.equal(recs.length, 1);
  shaped(recs[0]);
  assert.equal(recs[0].pr, 'o/r#123');
  assert.equal(recs[0].head, HEAD);
  assert.equal(recs[0].changed_outcome, true);
  assert.match(recs[0].reason, /HTTP 503/);
  assert.doesNotMatch(recs[0].reason, /exit null/);
});

test('gate: a fake gh printing past a forced small buffer holds the post, recorded with ENOBUFS as the reason', () => {
  const { run, root } = staged({ policy: GATED });
  const r = send(run, HEAD, { root, runGh: pathGh('big'), record: () => {}, gate: clock() });
  assert.equal(r.held, true, JSON.stringify(r));
  const [rec] = ledger(root).filter((x) => x.kind === 'gate_held');
  assert.ok(rec, 'a gate_held record');
  assert.match(rec.reason, /ENOBUFS/);
  assert.doesNotMatch(rec.reason, /exit null/);
});

test('gate: a downgrade to COMMENT writes gate_downgrade with changed_outcome true', () => {
  const { run, root } = staged({ policy: GATED.replace('approve_gate_wait_min: 0', 'approve_gate_wait_min: 0\napprove_gate_skip_title: "Approved at {head}"') });
  const gh = fnGh({ runs: [{ name: 'Example gate', status: 'completed', conclusion: 'success', output: { title: `Approved at ${HEAD}` } }] });
  const r = send(run, HEAD, { root, runGh: gh, record: () => {}, gate: clock() });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const recs = ledger(root);
  assert.deepEqual(recs.map((x) => x.kind), ['gate_downgrade']);
  shaped(recs[0]);
  assert.equal(recs[0].from, 'APPROVE');
  assert.equal(recs[0].to, 'COMMENT');
  assert.equal(recs[0].changed_outcome, true);
  assert.match(recs[0].reason, /already approved at/);
});

test('gate: a check still pending at the deadline writes gate_held, not a downgrade (pending never caps)', () => {
  const { run, root } = staged({ policy: GATED });
  const gh = fnGh({ runs: [{ name: 'Example gate', status: 'in_progress', conclusion: null, output: { title: null } }] });
  const r = send(run, HEAD, { root, runGh: gh, record: () => {}, gate: clock() });
  assert.equal(r.held, true);
  const recs = ledger(root);
  assert.deepEqual(recs.map((x) => x.kind), ['gate_held']);
  shaped(recs[0]);
  assert.equal(recs[0].to, 'held (nothing posted)');
  assert.match(recs[0].reason, /Example gate.*pending/);
});

test('a gate that passes, and a plain post, write nothing', () => {
  const { run, root } = staged({ policy: GATED });
  const passed = send(run, HEAD, { root, runGh: fnGh({ runs: [{ name: 'Example gate', status: 'completed', conclusion: 'success', output: { title: null } }], post: { html_url: 'https://example.test/r/1', state: 'APPROVED' } }), record: () => {}, gate: clock() });
  assert.equal(passed.ok, true, JSON.stringify(passed.reasons));
  const plain = staged();
  assert.equal(send(plain.run, HEAD, { root: plain.root, runGh: fnGh(), record: () => {} }).ok, true);
  assert.deepEqual([...ledger(root), ...ledger(plain.root)], []);
});

test('request_changes: comment writes request_changes_downgrade with changed_outcome true', () => {
  const { run, root } = staged({ policy: POLICY.replace('own: stage', 'own: stage\nrequest_changes: comment'), verdict: 'REQUEST_CHANGES' });
  assert.equal(send(run, HEAD, { root, runGh: fnGh(), record: () => {} }).ok, true);
  const recs = ledger(root);
  assert.deepEqual(recs.map((x) => x.kind), ['request_changes_downgrade']);
  assert.equal(recs[0].changed_outcome, true);
  assert.equal(recs[0].from, 'REQUEST_CHANGES');
  assert.equal(recs[0].to, 'COMMENT');
});

test('send over REST: the recheck read through REST writes rest_recheck with changed_outcome false and the GraphQL error', () => {
  const { run, root } = staged();
  const r = send(run, HEAD, { root, runGh: fnGh({ prFails: true, graphql: { status: 1, stdout: '', stderr: 'GraphQL: API rate limit already exceeded for user ID 1.' } }), record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const recs = ledger(root);
  assert.equal(recs.length, 1, 'one record per send, however many reads fell back');
  shaped(recs[0]);
  assert.equal(recs[0].kind, 'rest_recheck');
  assert.equal(recs[0].changed_outcome, false);
  assert.equal(recs[0].to, 'REST');
  assert.match(recs[0].reason, /rate limit already exceeded/);
});

test('an unwritable HUD_ROOT does not stop the post', () => {
  const { run, root } = staged({ policy: GATED });
  // the policy is readable, the ledger is not writable
  fs.mkdirSync(path.join(root, FALLBACKS_FILE));
  const gh = fnGh({ runs: [] });
  const r = send(run, HEAD, { root, runGh: gh, record: () => {}, gate: clock() });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(gh.calls.filter((c) => c.args.includes('--input')).length, 1, 'posted');
});

test('stage: a render that fails falls back to the plain body, recorded as render_fallback (changed_outcome true)', () => {
  const { root } = staged({ render: 'exit 3' });
  const recs = ledger(root);
  assert.deepEqual(recs.map((x) => x.kind), ['render_fallback']);
  assert.equal(recs[0].changed_outcome, true);
  assert.match(recs[0].reason, /exit 3/);
});

test('freshness: a recheck that read over REST records rest_recheck with the GraphQL probe\'s reason', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-fallback-fresh-'));
  const root = path.join(tmp, 'hud');
  fs.mkdirSync(root);
  const mk = (dir) => {
    fs.mkdirSync(path.join(dir, 'evidence', 'pr'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'evidence', 'probes', 'core'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'evidence', 'target.json'), JSON.stringify({ head: HEAD }));
    fs.writeFileSync(path.join(dir, 'evidence', 'pr', 'context.json'), JSON.stringify({ generated_at: '2026-01-01T00:00:00Z', reviews: { items: [] }, threads: { items: [] } }));
  };
  const run = path.join(tmp, 'run'); const recheck = path.join(tmp, 'recheck');
  mk(run); mk(recheck);
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 123, head: HEAD, viewer: 'octo-cat' }));
  fs.writeFileSync(path.join(recheck, 'evidence', 'manifest.json'), JSON.stringify({ probes: [
    { name: 'core/pr-shas', status: 'FAILED', reason: 'GraphQL: API rate limit already exceeded for user ID 1.' },
    { name: 'core/pr-shas-rest', status: 'RAN' },
    { name: 'core/pr-checks', status: 'RAN' },
  ] }));
  fs.writeFileSync(path.join(recheck, 'evidence', 'probes', 'core', 'pr-shas-rest.out'), JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN' } } } }));
  fs.writeFileSync(path.join(recheck, 'evidence', 'probes', 'core', 'pr-checks.out'), '[]');
  const r = spawnSync('node', [path.join(here, '..', 'scripts', 'freshness.mjs'), run, recheck], { encoding: 'utf8', env: { ...process.env, HUD_ROOT: root } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const recs = ledger(root);
  assert.equal(recs.length, 1);
  shaped(recs[0]);
  assert.equal(recs[0].kind, 'rest_recheck');
  assert.equal(recs[0].pr, 'o/r#123');
  assert.equal(recs[0].changed_outcome, false);
  assert.match(recs[0].reason, /rate limit already exceeded/);
  fs.rmSync(tmp, { recursive: true, force: true });
});
