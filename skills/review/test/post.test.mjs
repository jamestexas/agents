// post.mjs: phase 7's checks and the post itself, with no model in them.
// Fixtures are synthetic; GitHub is a stub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { diffLines, parsePolicy, reply, rollupChecks, send, stage, withMarker } from '../scripts/post.mjs';
import { matchName } from '../scripts/approve-gate.mjs';
import { main as postedMain } from '../scripts/posted-at-head.mjs';
import { expectedVerdict, runInputs } from '../scripts/verdict.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const HEAD = 'abc123';
const PATCH = [
  'diff --git a/svc/a.go b/svc/a.go',
  '--- a/svc/a.go',
  '+++ b/svc/a.go',
  '@@ -10,3 +10,4 @@ func f() {',
  ' keep',
  '-gone',
  '+new one',
  '+new two',
  ' keep',
  '',
].join('\n');
const POLICY = '---\nprefix: "[bot] "\ndiscuss_only: [quiet*, other]\nown: stage\n---\n\n# prose for the model\n';

// The findings a verdict stands on when a test does not give its own: the
// verdict is recomputed at stage and send, so a COMMENT needs a Question
// that could block, a REQUEST_CHANGES a posted Blocking finding (both off
// the diff, so they add a body bullet and no inline comment).
const QUESTION = { tag: 'Question', title: 'is the retry reachable', file_line: 'svc/a.go:40', blast: 'retries', rows: [2], claims: ['c2'], could_block: true };
const BLOCKER = { tag: 'Blocking', title: 'nil deref on retry', file_line: 'svc/a.go:41', blast: 'every retry', rows: [1], claims: ['c1'] };
const findingsFor = (verdict) => (verdict === 'COMMENT' ? [QUESTION] : verdict === 'REQUEST_CHANGES' ? [BLOCKER] : []);
// A commit of the PR's, for settlement records to cite.
const SHA = `abc1234${'0'.repeat(33)}`;
// When the run started (state.json `started`): an operator review at its head
// counts as this run's post only if it was submitted at or after this.
const STARTED = '2026-03-10T12:00:00.000Z';

function runDir({ state = {}, fresh = {}, findings, body = 'TL;DR: fine.', author = 'someone', policy = POLICY, context = {}, recheck = null, settlements = null } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-post-'));
  const run = path.join(base, 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), run, { recursive: true });
  const st = { repo: 'owner/repo', pr: 1, head: HEAD, phase: 'rendered', verdict: 'APPROVE', mode: 'default', viewer: 'me', posted: null, started: STARTED, ...state };
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify(st));
  fs.writeFileSync(path.join(run, 'work', 'freshness.json'), JSON.stringify({ state: { value: 'OPEN', open: true }, head: { then: HEAD, now: HEAD, moved: false }, verdict_cap: null, ...fresh }));
  fs.writeFileSync(path.join(run, 'work', 'findings.json'), JSON.stringify(findings ?? findingsFor(st.verdict)));
  if (body !== null) fs.writeFileSync(path.join(run, 'work', 'post.md'), body);
  if (settlements) fs.writeFileSync(path.join(run, 'work', 'settlements.json'), JSON.stringify(settlements));
  fs.mkdirSync(path.join(run, 'evidence', 'git'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'git', 'diff.patch'), PATCH);
  fs.mkdirSync(path.join(run, 'evidence', 'probes', 'core'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'probes', 'core', 'commits.out'), `${SHA} add the nil check\n`);
  fs.mkdirSync(path.join(run, 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'pr', 'context.json'), JSON.stringify({ pr: { author }, reviews: { status: 'empty', items: [] }, threads: { status: 'ok', items: [] }, ...context }));
  if (recheck) {
    fs.mkdirSync(path.join(run, 'recheck', 'evidence', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(run, 'recheck', 'evidence', 'pr', 'context.json'), JSON.stringify({ pr: { author }, reviews: { status: 'empty', items: [] }, threads: { status: 'ok', items: [] }, ...recheck }));
  }
  // What `state.mjs finish` writes: the verdict and the digest of its inputs.
  const inputs = runInputs(run);
  const e = expectedVerdict({ ...inputs, classified: inputs.classified ?? [], mode: st.mode });
  fs.writeFileSync(path.join(run, 'work', 'verdict.json'), JSON.stringify({ verdict: st.verdict, expected: e.verdict, reasons: e.reasons, inputs_digest: inputs.inputs_digest }));
  const root = path.join(base, 'hud');
  fs.mkdirSync(root);
  if (policy !== null) fs.writeFileSync(path.join(root, 'review-policy.md'), policy);
  return { run, root };
}
const ok = () => true;
const finding = (over = {}) => ({ tag: 'Non-blocking', title: 'rename it', file_line: 'svc/a.go:11', blast: 'readability', rows: [1], claims: ['c1'], ...over });

test('diffLines: the right-side lines each file\'s hunks cover, removed lines excluded', () => {
  assert.deepEqual([...diffLines(PATCH).get('svc/a.go')], [10, 11, 12, 13]);
});

test('parsePolicy: frontmatter rules; prose-only policy keeps defaults; no file is no policy', () => {
  assert.deepEqual(parsePolicy(POLICY), { prefix: '[bot] ', discuss_only: ['quiet*', 'other'], own: 'stage', failed_checks: 'cap', render: null, settles_overrides_changes_requested: false, bot_marker: '', approve_gate_check: [], approve_gate_wait_min: 10, approve_gate_pending_max_min: 240, approve_gate_skip_title: '', approve_gate_block_checks: [], approve_gate_findings_author: '', approve_gate_findings_heading: '', approve_gate_findings_severities: ['high', 'medium'], approve_gate_findings_preexisting: '', request_changes: 'allow' });
  assert.deepEqual(parsePolicy('# just prose\n'), { prefix: '', discuss_only: [], own: 'stage', failed_checks: 'cap', render: null, settles_overrides_changes_requested: false, bot_marker: '', approve_gate_check: [], approve_gate_wait_min: 10, approve_gate_pending_max_min: 240, approve_gate_skip_title: '', approve_gate_block_checks: [], approve_gate_findings_author: '', approve_gate_findings_heading: '', approve_gate_findings_severities: ['high', 'medium'], approve_gate_findings_preexisting: '', request_changes: 'allow' });
  assert.equal(parsePolicy('---\nsettles_overrides_changes_requested: true\n---\n').settles_overrides_changes_requested, true);
  assert.equal(parsePolicy('---\nsettles_overrides_changes_requested: yes\n---\n').settles_overrides_changes_requested, false, 'only true opts in');
  assert.equal(parsePolicy('---\nfailed_checks: cap_if_automerge\n---\n').failed_checks, 'cap_if_automerge');
  assert.equal(parsePolicy('---\nfailed_checks: ignore\n---\n').failed_checks, 'cap', 'an unknown value falls back to the cap');
  assert.equal(parsePolicy(undefined), null);
});

test('stage: a clean run becomes a payload; findings on the diff go inline, the rest into the body', () => {
  const { run, root } = runDir({ findings: [finding(), finding({ title: 'off the diff', file_line: 'svc/a.go:40' })] });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const p = r.payload;
  assert.equal(p.event, 'APPROVE');
  assert.equal(p.head, HEAD);
  assert.match(p.body, /^\[bot\] TL;DR: fine\./, 'the policy prefix leads the body');
  assert.match(p.body, /- \*\*Non-blocking\*\* \(`svc\/a\.go:40`\): off the diff/);
  assert.deepEqual(p.comments.map((c) => [c.path, c.line, c.side]), [['svc/a.go', 11, 'RIGHT']]);
  assert.match(p.comments[0].body, /^\[bot\] \*\*Non-blocking:\*\* rename it/);
});

test('stage: a range on the diff becomes a multi-line comment; a range half off the diff goes to the body', () => {
  const { run, root } = runDir({ findings: [finding({ file_line: 'svc/a.go:11-12' }), finding({ title: 'half', file_line: 'svc/a.go:12-20' })] });
  const p = stage(run, { root, runCheck: ok }).payload;
  assert.deepEqual(p.comments.map((c) => [c.start_line, c.line]), [[11, 12]]);
  assert.match(p.body, /half/);
});

test('stage: a failed check caps APPROVE at COMMENT and says so', () => {
  const { run, root } = runDir({ fresh: { verdict_cap: 'COMMENT' } });
  const p = stage(run, { root, runCheck: ok }).payload;
  assert.equal(p.event, 'COMMENT');
  assert.match(p.capped, /APPROVE capped at COMMENT/);
});

const IF_AUTO = POLICY.replace('own: stage', 'own: stage\nfailed_checks: cap_if_automerge');
const failingFresh = (failing = ['ci / e2e']) => ({ verdict_cap: 'COMMENT', checks: { status: 'RAN', failing, pending: [] } });

test('stage: the default policy caps even with auto-merge off, and never asks', () => {
  const { run, root } = runDir({ fresh: failingFresh() });
  const p = stage(run, { root, runCheck: ok, autoMerge: () => { throw new Error('not asked under cap'); } }).payload;
  assert.equal(p.event, 'COMMENT');
  assert.equal(p.approved_over_failing, null);
});

test('stage: cap_if_automerge approves with auto-merge off and names the failing checks', () => {
  const { run, root } = runDir({ fresh: failingFresh(['ci / e2e', 'lint']), policy: IF_AUTO });
  const p = stage(run, { root, runCheck: ok, autoMerge: () => false }).payload;
  assert.equal(p.event, 'APPROVE');
  assert.equal(p.capped, null);
  assert.deepEqual(p.approved_over_failing, ['ci / e2e', 'lint']);
  assert.equal(p.auto_merge, false);
  assert.match(p.body, /checks failing at this commit: `ci \/ e2e`, `lint`\. Auto-merge is off/);
});

test('stage: cap_if_automerge adds no line when the body already names every failing check', () => {
  const { run, root } = runDir({ fresh: failingFresh(), policy: IF_AUTO, body: 'TL;DR: fine. ci / e2e fails on a flake.' });
  const p = stage(run, { root, runCheck: ok, autoMerge: () => false }).payload;
  assert.equal(p.event, 'APPROVE');
  assert.doesNotMatch(p.body, /Auto-merge is off/);
});

test('stage: cap_if_automerge still caps when auto-merge is on or unknown', () => {
  for (const [auto, why] of [[true, /auto-merge is on/], [null, /auto-merge state unknown/]]) {
    const { run, root } = runDir({ fresh: failingFresh(), policy: IF_AUTO });
    const p = stage(run, { root, runCheck: ok, autoMerge: () => auto }).payload;
    assert.equal(p.event, 'COMMENT');
    assert.match(p.capped, why);
    assert.equal(p.approved_over_failing, null);
  }
});

test('stage: refuses, naming every reason', () => {
  const cases = [
    [{ state: { verdict: 'PRELIMINARY', mode: 'fast' } }, /PRELIMINARY/],
    [{ state: { pinned: 'a'.repeat(40) } }, /pinned to an earlier head/],
    [{ state: { phase: 'teach' } }, /has not rendered/],
    [{ state: { posted: { url: 'u', state: 'APPROVED' } } }, /already posted/],
    [{ fresh: { head: { then: HEAD, now: 'def456', moved: true } } }, /head moved/],
    [{ fresh: { state: { value: 'MERGED', open: false } } }, /the PR is merged/],
    [{ author: 'quiet-one' }, /quiet-one is discuss-only/],
    [{ policy: null }, /no posting policy/],
    [{ body: null }, /no work\/post\.md/],
  ];
  for (const [over, why] of cases) {
    const { run, root } = runDir(over);
    const r = stage(run, { root, runCheck: ok });
    assert.equal(r.ok, false, `expected a refusal for ${why}`);
    assert.ok(r.reasons.some((x) => why.test(x)), `${why} in ${JSON.stringify(r.reasons)}`);
  }
  const { run, root } = runDir();
  assert.match(stage(run, { root, runCheck: () => false }).reasons.join(), /check\.mjs fails/);
});

test('stage: the operator\'s own PR is staged but marked stage-only', () => {
  const { run, root } = runDir({ author: 'me' });
  assert.equal(stage(run, { root, runCheck: ok }).payload.stage_only, true);
});

// ---- send

const rootOf = new Map();
function staged(over = {}, autoMerge = () => false) {
  const { run, root } = runDir(over);
  const r = stage(run, { root, runCheck: ok, autoMerge });
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify(r.payload));
  rootOf.set(run, root);
  return run;
}
// send reads the policy from the tree it is given: the run's own synthetic
// tree, never the default one.
const sendTo = (run, head, o = {}) => send(run, head, { root: rootOf.get(run) ?? path.join(os.tmpdir(), 'rv-post-no-tree'), ...o });
const threadsReply = (nodes = [], hasNextPage = false) => JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage }, nodes } } } } });
const fakeGh = ({ state = 'OPEN', isDraft = false, head = HEAD, autoMergeRequest = null, reviews = [], statusCheckRollup, threads = [], graphql, post = { html_url: 'https://example.test/r/1', state: 'APPROVED' } } = {}) => {
  const calls = [];
  const fn = (args, input, opts = {}) => {
    calls.push({ args, input, use: opts.env?.HUD_GH_TOKEN_USE ?? null });
    if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify({ state, isDraft, headRefOid: head, autoMergeRequest, reviews, statusCheckRollup }), stderr: '' };
    if (args[0] === 'api' && args[1] === 'graphql') return graphql ?? { status: 0, stdout: threadsReply(threads), stderr: '' };
    return post ? { status: 0, stdout: JSON.stringify(post), stderr: '' } : { status: 1, stdout: '', stderr: 'HTTP 422: line not in diff' };
  };
  fn.calls = calls;
  return fn;
};

test('send: only the review POST asks for the posting token; every read, the checks included, does not', () => {
  const gh = fakeGh();
  const r = sendTo(staged({ findings: [finding()] }), HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r));
  const posts = gh.calls.filter((c) => c.use === 'post');
  assert.equal(posts.length, 1);
  assert.match(posts[0].args.join(' '), /^api repos\/.+\/pulls\/\d+\/reviews --input -$/);
  assert.ok(gh.calls.length > 1 && gh.calls.filter((c) => c !== posts[0]).every((c) => c.use === null), 'reads use the read token');
});

test('send: posts the staged payload at the named head and records it', () => {
  const run = staged({ findings: [finding()] });
  const gh = fakeGh();
  const recorded = [];
  const r = sendTo(run, HEAD, { runGh: gh, record: (...a) => recorded.push(a) });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const post = gh.calls.find((c) => c.args[0] === 'api' && c.args[1] !== 'graphql');
  assert.deepEqual(post.args.slice(0, 2), ['api', 'repos/owner/repo/pulls/1/reviews']);
  const review = JSON.parse(post.input);
  assert.equal(review.commit_id, HEAD);
  assert.equal(review.event, 'APPROVE');
  assert.equal(review.comments.length, 1);
  assert.deepEqual(recorded[0].slice(1), ['https://example.test/r/1', 'APPROVED']);
});

test('send: refuses a head other than the staged one, a moved or closed PR, an own PR, nothing staged', () => {
  const never = () => { throw new Error('no GitHub call expected'); };
  assert.match(sendTo(staged(), 'other', { runGh: never }).reasons.join(), /staged review is for abc123, not other/);
  assert.match(sendTo(staged(), HEAD, { runGh: fakeGh({ head: 'def456' }) }).reasons.join(), /head moved to def456/);
  assert.match(sendTo(staged(), HEAD, { runGh: fakeGh({ state: 'MERGED' }) }).reasons.join(), /the PR is merged/);
  assert.match(sendTo(staged({ author: 'me' }), HEAD, { runGh: never }).reasons.join(), /own PR/);
  const { run } = runDir();
  assert.match(sendTo(run, HEAD, { runGh: never }).reasons.join(), /nothing staged/);
});

test('send: a review the operator already posted by hand at this head is recorded, not sent again', () => {
  const recorded = [];
  const reviews = [{ author: { login: 'me' }, state: 'APPROVED', submittedAt: '2099-01-01T00:00:00Z', commit: { oid: HEAD } }];
  const gh = fakeGh({ reviews });
  const r = sendTo(staged(), HEAD, { runGh: gh, record: (...a) => recorded.push(a) });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /you already posted APPROVED at this head: https:\/\/github.com\/owner\/repo\/pull\/1; recorded/);
  assert.equal(gh.calls.filter((c) => c.args[0] === 'api' && c.args[1] !== 'graphql').length, 0, 'nothing is posted');
  assert.deepEqual(recorded[0].slice(1), ['https://github.com/owner/repo/pull/1', 'APPROVED']);
});

// A fresh run at an unchanged head (--fresh, an escalated follow-up): the
// operator's earlier review of the same head is not this run's post.
const OLD_SAME_HEAD = [{ author: { login: 'me' }, state: 'APPROVED', submittedAt: '2026-03-07T09:00:00Z', commit: { oid: HEAD } }];
const OLD_SAME_HEAD_REST = [{ user: { login: 'me' }, state: 'APPROVED', submitted_at: '2026-03-07T09:00:00Z', commit_id: HEAD, html_url: 'https://example.test/r/old' }];

test('a fresh run over an older same-head review stays postable: preview records nothing, stage and send go through', () => {
  const { run, root } = runDir();
  // The preview's first step (hud review_preview runs posted-at-head --record).
  const adopted = [];
  const restGh = () => ({ status: 0, stdout: JSON.stringify([OLD_SAME_HEAD_REST]), stderr: '' });
  assert.equal(postedMain([run, '--record'], { runGh: restGh, record: (...a) => adopted.push(a), log: () => {}, error: () => {} }), 0);
  assert.deepEqual(adopted, [], 'the old review is not written onto the run');
  const st = stage(run, { root, runCheck: ok });
  assert.equal(st.ok, true, JSON.stringify(st.reasons));
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify(st.payload));
  const gh = fakeGh({ reviews: OLD_SAME_HEAD });
  const recorded = [];
  const r = send(run, HEAD, { root, runGh: gh, record: (...a) => recorded.push(a) });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(gh.calls.filter((c) => c.args[0] === 'api' && c.args[1] !== 'graphql').length, 1, 'the review is sent');
  assert.deepEqual(recorded[0].slice(1), ['https://example.test/r/1', 'APPROVED'], 'recorded with its own url, not the old one');
});

test('send: the run\'s own send is what marks it posted; stage then refuses it as already posted', () => {
  const run = staged();
  const r = sendTo(run, HEAD, { runGh: fakeGh(), record: (dir, url, state) => {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), phase: 'posted', posted: { url, state } }));
  } });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.match(stage(run, { root: rootOf.get(run), runCheck: ok }).reasons.join(), /already posted: https:\/\/example\.test\/r\/1/);
});

test('send: a run with no parsable start neither adopts nor duplicates a review at its head', () => {
  for (const started of [null, 'not a date']) {
    const recorded = [];
    const gh = fakeGh({ reviews: OLD_SAME_HEAD });
    const r = sendTo(staged({ state: { started } }), HEAD, { runGh: gh, record: (...a) => recorded.push(a) });
    assert.equal(r.ok, false);
    assert.match(r.reasons.join(), /no readable start time.*APPROVED at this head on 2026-03-07T09:00:00Z.*nothing sent, nothing recorded/);
    assert.equal(gh.calls.filter((c) => c.args[0] === 'api' && c.args[1] !== 'graphql').length, 0, 'nothing is posted');
    assert.deepEqual(recorded, [], 'nothing is recorded');
  }
  const older = [{ author: { login: 'me' }, state: 'COMMENTED', submittedAt: '2000-01-01T00:00:00Z', commit: { oid: 'older' } }];
  const r = sendTo(staged({ state: { started: null } }), HEAD, { runGh: fakeGh({ reviews: older }), record: () => {} });
  assert.equal(r.ok, true, 'no review at the head: nothing to attribute, the post goes through');
});

test('send: a review of mine at an older head does not stop the post', () => {
  const reviews = [{ author: { login: 'me' }, state: 'COMMENTED', submittedAt: '2000-01-01T00:00:00Z', commit: { oid: 'older' } }];
  const r = sendTo(staged(), HEAD, { runGh: fakeGh({ reviews }), record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('send: a refused review is reported and not recorded', () => {
  const recorded = [];
  const r = sendTo(staged(), HEAD, { runGh: fakeGh({ post: null }), record: (...a) => recorded.push(a) });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /GitHub refused the review: HTTP 422/);
  assert.equal(recorded.length, 0);
});

test('send: an approval staged over failing checks is refused if auto-merge came on since', () => {
  const over = { fresh: failingFresh(), policy: IF_AUTO };
  const on = sendTo(staged(over), HEAD, { runGh: fakeGh({ autoMergeRequest: { enabledAt: 'now' } }) });
  assert.equal(on.ok, false);
  assert.match(on.reasons.join(), /auto-merge is on now.*stage again/);
  const off = sendTo(staged(over), HEAD, { runGh: fakeGh(), record: () => {} });
  assert.equal(off.ok, true, JSON.stringify(off.reasons));
});

// ---- render

const RENDER = POLICY.replace('own: stage', 'own: stage\nrender: theme --x');

test('stage: render replaces the body; prefix still applied; event and comments untouched', () => {
  const { run, root } = runDir({ policy: RENDER, findings: [finding()] });
  let seen;
  const p = stage(run, { root, runCheck: ok, runRender: (cmd, input) => { seen = { cmd, input: JSON.parse(input) }; return { status: 0, stdout: 'Themed: fine.\n' }; } }).payload;
  assert.equal(seen.cmd, 'theme --x');
  assert.equal(seen.input.event, 'APPROVE');
  assert.match(seen.input.body, /^\[bot\] TL;DR: fine\./);
  assert.equal(seen.input.comments.length, 1);
  assert.equal(p.body, '[bot] Themed: fine.');
  assert.equal(p.event, 'APPROVE');
  assert.equal(p.comments.length, 1);
  assert.equal(p.render.status, 'rendered');
});

test('stage: a failed, empty or timed-out render keeps the plain body and says so', () => {
  for (const [r, why] of [[{ status: 1, stdout: 'x' }, /exit 1/], [{ status: 0, stdout: '  \n' }, /empty output/], [{ status: null, stdout: '', timedOut: true }, /timed out/]]) {
    const { run, root } = runDir({ policy: RENDER });
    const p = stage(run, { root, runCheck: ok, runRender: () => r }).payload;
    assert.match(p.body, /^\[bot\] TL;DR: fine\./);
    assert.match(p.render.status, why);
  }
});

test('stage: what a render drops that the post must say is added back', () => {
  const { run, root } = runDir({ policy: RENDER.replace('own: stage', 'own: stage\nfailed_checks: cap_if_automerge'), fresh: failingFresh(), findings: [finding({ title: 'off the diff', file_line: 'svc/a.go:40' })] });
  const p = stage(run, { root, runCheck: ok, autoMerge: () => false, runRender: () => ({ status: 0, stdout: 'Themed.' }) }).payload;
  assert.match(p.body, /^\[bot\] Themed\./);
  assert.match(p.body, /off the diff/);
  assert.match(p.body, /`ci \/ e2e`\. Auto-merge is off/);
  assert.equal(p.render.restored, 2);
});

test('stage: with no render set, nothing is run', () => {
  const { run, root } = runDir();
  const p = stage(run, { root, runCheck: ok, runRender: () => { throw new Error('not asked'); } }).payload;
  assert.equal(p.render, null);
});

// ---- activity another reviewer posted after the review

const newReview = (over = {}) => ({ kind: 'review', author: 'peer', at: '2026-01-02T00:00:00Z', where: null, text: 'Verdict: no blockers.', ...over });

test('stage: a body that does not name a reviewer who posted since the review is refused', () => {
  const { run, root } = runDir({ fresh: { activity: [newReview(), newReview({ kind: 'thread', where: 'svc/a.go:11', text: 'Question: why?' })] } });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /peer posted 2 item\(s\) since the review.*work\/post\.md does not name them/);
});

test('stage: naming the new reviewer passes and the payload lists what came in', () => {
  const { run, root } = runDir({ body: 'TL;DR: fine. peer\'s question on svc/a.go is open; nothing here blocks on it.', fresh: { activity: [newReview()] } });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.payload.new_activity.map((a) => [a.kind, a.author]), [['review', 'peer']]);
  assert.match(r.payload.staged_at, /^\d{4}-\d\d-\d\dT/);
});

test('stage: bot activity and plain PR comments need no naming', () => {
  const { run, root } = runDir({ fresh: { activity: [newReview({ author: 'scanner[bot]' }), newReview({ author: 'x', bot: true }), newReview({ kind: 'comment', author: 'tracker' })] } });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.payload.new_activity, []);
});

test('send: a human review submitted after staging is refused until it is staged again', () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  const r = sendTo(staged(), HEAD, { runGh: fakeGh({ reviews: [{ author: { login: 'peer' }, submittedAt: later }] }) });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /peer reviewed after this was staged; stage again and weigh it/);
});

test('send: earlier reviews, the operator\'s own and bots\' do not block', () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  const reviews = [
    { author: { login: 'peer' }, submittedAt: '2000-01-01T00:00:00Z' },
    { author: { login: 'me' }, submittedAt: later },
    { author: { login: 'scanner[bot]' }, submittedAt: later },
  ];
  const r = sendTo(staged(), HEAD, { runGh: fakeGh({ reviews }), record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

// ---- send asks again what stage asked: a payload staged earlier is held to
// the policy as it is now and to the live PR, so calling send without a fresh
// preview gets every refusal a preview would have given.

test('send: an author made discuss-only after staging is refused, with nothing posted', () => {
  const run = staged();
  fs.writeFileSync(path.join(rootOf.get(run), 'review-policy.md'), POLICY.replace('[quiet*, other]', '[quiet*, some*]'));
  const gh = fakeGh();
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /someone is discuss-only in the policy/);
  assert.equal(gh.calls.length, 0, 'refused before GitHub is asked anything');
});

test('send: no posting policy now is refused', () => {
  const run = staged();
  fs.rmSync(path.join(rootOf.get(run), 'review-policy.md'));
  const r = sendTo(run, HEAD, { runGh: fakeGh(), record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /no posting policy/);
});

test('send: the operator\'s own PR is refused from the policy even when the payload says otherwise', () => {
  const run = staged({ author: 'me', policy: POLICY.replace('own: stage', 'own: send') });
  fs.writeFileSync(path.join(rootOf.get(run), 'review-policy.md'), POLICY);
  const r = sendTo(run, HEAD, { runGh: fakeGh(), record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /own PR/);
});

const failingRollup = [
  { __typename: 'CheckRun', name: 'ci / e2e', status: 'COMPLETED', conclusion: 'FAILURE' },
  { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS' },
  { __typename: 'CheckRun', name: 'codeowners approval', status: 'COMPLETED', conclusion: 'FAILURE' },
  { __typename: 'CheckRun', name: 'slow', status: 'IN_PROGRESS', conclusion: '' },
];

test('send: an approval with a check failing now that it did not weigh is refused (auto-merge on)', () => {
  const r = sendTo(staged(), HEAD, { runGh: fakeGh({ autoMergeRequest: { enabledAt: 'now' }, statusCheckRollup: failingRollup }), record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /a check is failing now that the staged approval did not weigh \(ci \/ e2e\); stage again/);
  assert.doesNotMatch(r.reasons.join(), /codeowners|slow/, 'a review gate and a running check do not count');
});

test('send: nothing approves a draft PR; a comment on one still posts', () => {
  const gh = fakeGh({ isDraft: true });
  const r = sendTo(staged(), HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /the PR is a draft: nothing approves a draft/);
  assert.ok(!gh.calls.some((c) => c.args[0] === 'api' && c.args[1] !== 'graphql'), 'nothing was sent');
  const comment = sendTo(staged({ state: { verdict: 'COMMENT' } }), HEAD, { runGh: fakeGh({ isDraft: true }), record: () => {} });
  assert.equal(comment.ok, true, JSON.stringify(comment.reasons));
});

test('send: a failing check refuses an approval, never a comment; a weighed one does not refuse', () => {
  const comment = sendTo(staged({ state: { verdict: 'COMMENT' } }), HEAD, { runGh: fakeGh({ statusCheckRollup: failingRollup }), record: () => {} });
  assert.equal(comment.ok, true, JSON.stringify(comment.reasons));
  const over = { fresh: failingFresh(['ci / e2e']), policy: IF_AUTO };
  const weighed = sendTo(staged(over), HEAD, { runGh: fakeGh({ statusCheckRollup: failingRollup }), record: () => {} });
  assert.equal(weighed.ok, true, JSON.stringify(weighed.reasons));
});

test('send: a check re-run after a failure is judged by its latest run, as gh pr checks does', () => {
  // Two runs of one check at one head: the failure first, the success later.
  const rerun = [
    { __typename: 'CheckRun', name: 'attest', workflowName: 'build', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-01-02T00:00:00Z', completedAt: '2026-01-02T00:01:00Z' },
    { __typename: 'CheckRun', name: 'attest', workflowName: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-01-02T00:05:00Z', completedAt: '2026-01-02T00:05:12Z' },
  ];
  const r = sendTo(staged(), HEAD, { runGh: fakeGh({ statusCheckRollup: rerun }), record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  // Listed newest first, it is still the latest run that decides.
  assert.deepEqual(rollupChecks([...rerun].reverse()), [{ name: 'attest', state: 'SUCCESS' }]);
  // And the other way round: a pass, then a failed re-run, still refuses.
  const failedRerun = [{ ...rerun[1], completedAt: '2026-01-02T00:01:00Z', startedAt: '2026-01-02T00:00:00Z' }, { ...rerun[0], startedAt: '2026-01-02T00:05:00Z', completedAt: '2026-01-02T00:05:12Z' }];
  const f = sendTo(staged(), HEAD, { runGh: fakeGh({ statusCheckRollup: failedRerun }), record: () => {} });
  assert.match(f.reasons.join(), /a check is failing now that the staged approval did not weigh \(attest\)/);
  // Same name in two workflows: two checks, each by its own latest run.
  assert.equal(rollupChecks([{ ...rerun[0], workflowName: 'a' }, { ...rerun[1], workflowName: 'b' }]).length, 2);
});

test('send: a person who reviewed since the run read the PR, unnamed in the staged body, is refused', () => {
  const run = staged({ fresh: { since: '2026-01-01T00:00:00Z' } });
  const reviews = [{ author: { login: 'peer' }, submittedAt: '2026-01-02T00:00:00Z' }];
  const r = sendTo(run, HEAD, { runGh: fakeGh({ reviews }), record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /peer reviewed since the review, and the staged body does not name them/);
  const named = staged({ fresh: { since: '2026-01-01T00:00:00Z' }, body: 'TL;DR: fine. peer approved too.' });
  assert.equal(sendTo(named, HEAD, { runGh: fakeGh({ reviews }), record: () => {} }).ok, true);
});

// ---- another reviewer's standing objection: an approval names it or waits

const cr = (over = {}) => ({ kind: 'review', author: 'octo-reviewer', is_bot: false, state: 'CHANGES_REQUESTED', at: '2026-01-01T00:00:00Z', commit: 'older1', url: 'https://example.test/rv/1', body: 'please add the nil check', ...over });
const thread = (over = {}, first = {}) => ({ path: 'svc/a.go', line: 11, state: 'unresolved', resolved: false, outdated: false, comments: [{ author: 'octo-reviewer', is_bot: false, at: '2026-01-01T00:00:00Z', url: 'https://example.test/t/1', body: 'why?', ...first }], ...over });
const reviewsOf = (...items) => ({ reviews: { status: 'ok', items } });
// The policy key that lets a Settles line go over another person's changes-requested.
const OPT_IN = POLICY.replace('own: stage', 'own: stage\nsettles_overrides_changes_requested: true');
// Settlement records (work/settlements.json): the judgment that a commit
// settles the objection, with the reference post.mjs checks. The body's
// Settles line is the one the records generate.
const CR_RECORD = { login: 'octo-reviewer', objection_id: 'https://example.test/rv/1', evidence: { kind: 'commit', ref: 'abc1234' }, why: 'the nil check is in' };
const T_RECORD = { ...CR_RECORD, objection_id: 'https://example.test/t/1' };
const SETTLES_LINE = 'Settles @octo-reviewer: the nil check is in (abc1234)';
const byRecords = (who) => new RegExp(`${who}'s changes-requested stands; add a record to work/settlements\\.json for each of ${who}'s objections`);

test('stage: an APPROVE over another reviewer\'s changes-requested (older head) is refused; opted in, a Settles line passes', () => {
  const refused = stage(runDir({ context: reviewsOf(cr()) }).run, { root: runDir().root, runCheck: ok });
  assert.equal(refused.ok, false);
  assert.match(refused.reasons.join('\n'), byRecords('octo-reviewer'));
  const { run, root } = runDir({ policy: OPT_IN, context: reviewsOf(cr()), settlements: [CR_RECORD], body: `TL;DR: fine.\n\n${SETTLES_LINE}` });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.payload.objections, [{ login: 'octo-reviewer', kind: 'changes_requested', url: 'https://example.test/rv/1' }]);
});

test('stage: a login merely mentioned, a longer login, or a Settles line with no record does not settle', () => {
  for (const body of ['TL;DR: fine. octo-reviewer asked for a nil check.', 'TL;DR: fine.\nSettles @octo-reviewer-two: other.', 'TL;DR: fine.\nSettles @octo-reviewer:', 'TL;DR: fine. Settles @octo-reviewer: mid-line.', `TL;DR: fine.\n${SETTLES_LINE}`]) {
    const { run, root } = runDir({ policy: OPT_IN, context: reviewsOf(cr()), body });
    assert.equal(stage(run, { root, runCheck: ok }).ok, false, body);
  }
  const { run, root } = runDir({ policy: OPT_IN, context: reviewsOf(cr()), settlements: [CR_RECORD], body: `TL;DR: fine.\n- ${SETTLES_LINE}` });
  assert.equal(stage(run, { root, runCheck: ok }).ok, true, 'the generated line, as a bullet too');
});

test('stage: a later APPROVED or DISMISSED clears it; a later COMMENTED does not; bots and the author never count', () => {
  const pass = (items, author = 'someone') => {
    const { run, root } = runDir({ context: reviewsOf(...items), author });
    return stage(run, { root, runCheck: ok });
  };
  assert.equal(pass([cr(), cr({ state: 'APPROVED', at: '2026-01-02T00:00:00Z' })]).ok, true);
  assert.equal(pass([cr({ state: 'DISMISSED' })]).ok, true, 'GitHub shows a dismissed changes-requested as DISMISSED');
  assert.equal(pass([cr(), cr({ state: 'COMMENTED', at: '2026-01-02T00:00:00Z' })]).ok, false, 'COMMENTED takes no position');
  assert.equal(pass([cr({ author: 'scanner[bot]' }), cr({ author: 'linter', is_bot: true })]).ok, true);
  assert.equal(pass([cr({ author: 'someone' })], 'someone').ok, true, 'the PR author');
  assert.equal(pass([cr({ author: 'me' })]).ok, true, 'the operator\'s own earlier changes-requested');
  assert.equal(pass([{ ...cr(), kind: 'comment', state: null }]).ok, true, 'a PR comment is not a review');
});

test('stage: an unresolved thread another person started is an objection; resolved or outdated is not', () => {
  const run1 = runDir({ context: { threads: { status: 'ok', items: [thread(), thread({}, { url: 'https://example.test/t/2' })] } } });
  const r = stage(run1.run, { root: run1.root, runCheck: ok });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /octo-reviewer's 2 open thread\(s\) stand; add a record to work\/settlements\.json/);
  for (const t of [thread({ state: 'resolved', resolved: true }), thread({ outdated: true }), thread({}, { author: 'someone' }), thread({}, { author: 'scanner[bot]' })]) {
    const { run, root } = runDir({ context: { threads: { status: 'ok', items: [t] } } });
    assert.equal(stage(run, { root, runCheck: ok }).ok, true, JSON.stringify(t));
  }
  const both = runDir({ context: { ...reviewsOf(cr()), threads: { status: 'ok', items: [thread()] } } });
  assert.match(stage(both.run, { root: both.root, runCheck: ok }).reasons.join('\n'), /octo-reviewer's changes-requested and 1 open thread\(s\) stand/);
});

test('stage: the recheck\'s context is the newer read and wins', () => {
  const { run, root } = runDir({ recheck: reviewsOf(cr()) });
  assert.match(stage(run, { root, runCheck: ok }).reasons.join('\n'), /octo-reviewer's changes-requested stands/);
  const cleared = runDir({ context: reviewsOf(cr()), recheck: reviewsOf(cr(), cr({ state: 'APPROVED', at: '2026-01-03T00:00:00Z' })) });
  assert.equal(stage(cleared.run, { root: cleared.root, runCheck: ok }).ok, true);
});

test('stage: threads that could not be read refuse an approval', () => {
  const { run, root } = runDir({ context: { threads: { status: 'unavailable', items: [] } } });
  assert.match(stage(run, { root, runCheck: ok }).reasons.join('\n'), /could not read review threads \(unavailable\); not approving blind/);
});

test('stage: COMMENT and REQUEST_CHANGES are never refused by the objection rule', () => {
  for (const verdict of ['COMMENT', 'REQUEST_CHANGES']) {
    const { run, root } = runDir({ state: { verdict }, context: { ...reviewsOf(cr()), threads: { status: 'unavailable', items: [] } } });
    const r = stage(run, { root, runCheck: ok });
    assert.equal(r.ok, true, `${verdict}: ${JSON.stringify(r.reasons)}`);
    assert.equal(r.payload.objections, null);
  }
});

test('stage: a render that drops the Settles line gets it added back', () => {
  const { run, root } = runDir({ policy: RENDER.replace('own: stage', 'own: stage\nsettles_overrides_changes_requested: true'), context: reviewsOf(cr()), settlements: [CR_RECORD], body: `TL;DR: fine.\n\n${SETTLES_LINE}` });
  const p = stage(run, { root, runCheck: ok, runRender: () => ({ status: 0, stdout: 'Themed.' }) }).payload;
  assert.equal(p.body, `[bot] Themed.\n\n${SETTLES_LINE}`);
  assert.equal(p.render.restored, 1);
});

// The same review cr() describes, as `gh pr view --json reviews` gives it:
// no url, so send knows it by login and submission time.
const liveCR = (over = {}) => ({ author: { login: 'octo-reviewer' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-01-01T00:00:00Z', commit: { oid: 'older1' }, ...over });
const liveThread = (over = {}) => ({ isResolved: false, isOutdated: false, path: 'svc/a.go', line: 11, comments: { nodes: [{ author: { login: 'octo-reviewer', __typename: 'User' }, url: 'https://example.test/t/1', createdAt: '2000-01-01T00:00:00Z' }] }, ...over });

test('send: a changes-requested that landed after staging is refused, even with the login named loosely', () => {
  const run = staged({ body: 'TL;DR: fine. octo-reviewer had asked about nil checks.' });
  const later = new Date(Date.now() + 60_000).toISOString();
  const gh = fakeGh({ reviews: [liveCR({ submittedAt: later })] });
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), byRecords('octo-reviewer'));
  assert.equal(gh.calls.filter((c) => c.args[0] === 'api' && c.args[1] !== 'graphql').length, 0, 'nothing is posted');
});

test('send: an older live changes-requested, unsettled, is refused; opted in and settled (behind the prefix) it posts', () => {
  const r = sendTo(staged(), HEAD, { runGh: fakeGh({ reviews: [liveCR()] }), record: () => {} });
  assert.match(r.reasons.join('\n'), /octo-reviewer's changes-requested stands/);
  const settled = staged({ policy: OPT_IN, context: reviewsOf(cr()), settlements: [CR_RECORD], body: `${SETTLES_LINE}\n\nTL;DR: fine.` });
  const ok2 = sendTo(settled, HEAD, { runGh: fakeGh({ reviews: [liveCR()] }), record: () => {} });
  assert.equal(ok2.ok, true, JSON.stringify(ok2.reasons));
});

// ---- a Settles line over another person's changes-requested needs the policy's opt-in

const SETTLED = `TL;DR: fine.\n\n${SETTLES_LINE}`;
const heldBy = /octo-reviewer's changes-requested stands, and a Settles line does not approve over another person's changes-requested.*post COMMENT or REQUEST_CHANGES.*ask octo-reviewer to re-review or dismiss their review.*settles_overrides_changes_requested: true/;

test('stage: by default an APPROVE with a Settles line over another person\'s changes-requested is refused, naming them and the ways on', () => {
  for (const c of [cr({ commit: HEAD }), cr()]) {
    const { run, root } = runDir({ context: reviewsOf(c), settlements: [CR_RECORD], body: SETTLED });
    const r = stage(run, { root, runCheck: ok });
    assert.equal(r.ok, false, `at ${c.commit}`);
    assert.match(r.reasons.join('\n'), heldBy);
  }
});

test('stage: with settles_overrides_changes_requested: true the Settles line goes over it, as before', () => {
  const { run, root } = runDir({ policy: OPT_IN, context: reviewsOf(cr({ commit: HEAD })), settlements: [CR_RECORD], body: SETTLED });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('stage: by default a Settles line still settles another person\'s open thread', () => {
  const { run, root } = runDir({ context: { threads: { status: 'ok', items: [thread()] } }, settlements: [T_RECORD], body: SETTLED });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.payload.objections.map((o) => o.kind), ['thread']);
});

test('stage: COMMENT and REQUEST_CHANGES with a Settles line over a changes-requested are never refused by the opt-in rule', () => {
  for (const verdict of ['COMMENT', 'REQUEST_CHANGES']) {
    const { run, root } = runDir({ state: { verdict }, context: reviewsOf(cr({ commit: HEAD })), settlements: [CR_RECORD], body: SETTLED });
    const r = stage(run, { root, runCheck: ok });
    assert.equal(r.ok, true, `${verdict}: ${JSON.stringify(r.reasons)}`);
  }
});

test('send: by default an APPROVE with a Settles line over a live changes-requested is refused; nothing is posted', () => {
  // staged opted in, then the policy no longer opts in: send reads the policy as it is now
  const run = staged({ policy: OPT_IN, context: reviewsOf(cr()), settlements: [CR_RECORD], body: SETTLED });
  fs.writeFileSync(path.join(rootOf.get(run), 'review-policy.md'), POLICY);
  const gh = fakeGh({ reviews: [liveCR({ commit: { oid: HEAD } })] });
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), heldBy);
  assert.equal(gh.calls.filter((c) => c.args[0] === 'api' && c.args[1] !== 'graphql').length, 0, 'nothing is posted');
  // a changes-requested that landed after staging: no record names it
  const late = staged();
  const r2 = sendTo(late, HEAD, { runGh: fakeGh({ reviews: [liveCR({ commit: { oid: HEAD }, submittedAt: '2026-02-01T00:00:00Z' })] }), record: () => {} });
  assert.match(r2.reasons.join('\n'), byRecords('octo-reviewer'));
});

test('send: opted in, an APPROVE with a Settles line over a live changes-requested posts', () => {
  const run = staged({ policy: OPT_IN, context: reviewsOf(cr()), settlements: [CR_RECORD], body: SETTLED });
  const r = sendTo(run, HEAD, { runGh: fakeGh({ reviews: [liveCR({ commit: { oid: HEAD } })] }), record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('send: by default a Settles line still settles a live open thread; a COMMENT over a changes-requested posts', () => {
  const r = sendTo(staged({ context: { threads: { status: 'ok', items: [thread()] } }, settlements: [T_RECORD], body: SETTLED }), HEAD, { runGh: fakeGh({ threads: [liveThread()] }), record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  for (const verdict of ['COMMENT', 'REQUEST_CHANGES']) {
    const c = sendTo(staged({ state: { verdict }, context: reviewsOf(cr()), settlements: [CR_RECORD], body: SETTLED }), HEAD, { runGh: fakeGh({ reviews: [liveCR({ commit: { oid: HEAD } })] }), record: () => {} });
    assert.equal(c.ok, true, `${verdict}: ${JSON.stringify(c.reasons)}`);
  }
});

test('send: an open live thread by another person refuses an approval; resolved or outdated does not', () => {
  assert.match(sendTo(staged(), HEAD, { runGh: fakeGh({ threads: [liveThread()] }), record: () => {} }).reasons.join('\n'), /octo-reviewer's 1 open thread\(s\) stands/);
  for (const t of [liveThread({ isResolved: true }), liveThread({ isOutdated: true })]) {
    assert.equal(sendTo(staged(), HEAD, { runGh: fakeGh({ threads: [t] }), record: () => {} }).ok, true);
  }
});

test('send: unreadable review threads refuse an APPROVE and leave a COMMENT alone', () => {
  for (const graphql of [{ status: 1, stdout: '', stderr: 'HTTP 502' }, { status: 0, stdout: threadsReply([], true), stderr: '' }, { status: 0, stdout: '{}', stderr: '' }]) {
    const r = sendTo(staged(), HEAD, { runGh: fakeGh({ graphql }), record: () => {} });
    assert.equal(r.ok, false);
    assert.match(r.reasons.join('\n'), /could not read review threads \(.+\); not approving blind/);
  }
  const gh = fakeGh({ graphql: { status: 1, stdout: '', stderr: 'HTTP 502' }, reviews: [liveCR()] });
  const comment = sendTo(staged({ state: { verdict: 'COMMENT' } }), HEAD, { runGh: gh, record: () => {} });
  assert.equal(comment.ok, true, JSON.stringify(comment.reasons));
  assert.equal(gh.calls.filter((c) => c.args[1] === 'graphql').length, 0, 'a COMMENT does not ask for threads');
});

// ---- send with GraphQL spent: the live reads come over REST (rest-fallback.mjs)

const LIMITED = { status: 1, stdout: '', stderr: 'GraphQL: API rate limit already exceeded for user ID 1.' };
const restUser = (login, type = 'User') => ({ login: type === 'Bot' ? `${login}[bot]` : login, type });
/** gh with GraphQL refused: `pr view` and `api graphql` fail; REST answers from the arguments. */
const limitedGh = ({ head = HEAD, reviews = [], reviewComments = [], checkRuns = [], statuses = [], rest = true, post = { html_url: 'https://example.test/r/1', state: 'APPROVED' } } = {}) => {
  const routes = {
    'repos/owner/repo/pulls/1': { number: 1, state: 'open', draft: false, merged_at: null, head: { sha: head, ref: 'feat' }, base: { sha: 'b'.repeat(40), ref: 'main', repo: { default_branch: 'main' } }, user: restUser('someone'), auto_merge: null },
    'repos/owner/repo/pulls/1/reviews': [reviews],
    'repos/owner/repo/pulls/1/comments': [reviewComments],
    [`repos/owner/repo/commits/${head}/check-runs`]: [{ total_count: checkRuns.length, check_runs: checkRuns }],
    'repos/owner/repo/actions/runs': [{ total_count: 1, workflow_runs: [{ id: 70, name: 'ci', check_suite_id: 7 }] }],
    [`repos/owner/repo/commits/${head}/status`]: [{ state: 'success', statuses }],
  };
  const calls = [];
  const fn = (args, input) => {
    calls.push({ args, input });
    if (args[0] === 'pr' || args[1] === 'graphql') return LIMITED;
    if (args.includes('--input')) return post ? { status: 0, stdout: JSON.stringify(post), stderr: '' } : { status: 1, stdout: '', stderr: 'HTTP 422' };
    if (!rest) return { status: 1, stdout: '', stderr: 'gh: HTTP 503: Service Unavailable' };
    const p = args.find((a) => a.startsWith('repos/'))?.split('?')[0];
    return p in routes ? { status: 0, stdout: JSON.stringify(routes[p]), stderr: '' } : { status: 1, stdout: '', stderr: `HTTP 404 ${p}` };
  };
  fn.calls = calls;
  return fn;
};
const restComment = (id, login, over = {}) => ({ id, user: restUser(login), path: 'svc/a.go', line: 11, created_at: '2000-01-01T00:00:00Z', html_url: `https://example.test/t/${id}`, body: 'why?', ...over });

test('send over REST: GraphQL spent, an APPROVE and a COMMENT still post at the head they were staged for', () => {
  for (const verdict of ['APPROVE', 'COMMENT']) {
    const gh = limitedGh({ reviewComments: [restComment(1, 'someone')] });
    const r = sendTo(staged({ state: { verdict } }), HEAD, { runGh: gh, record: () => {} });
    assert.equal(r.ok, true, `${verdict}: ${JSON.stringify(r.reasons)}`);
    assert.ok(gh.calls.some((c) => c.args.includes('repos/owner/repo/pulls/1')), 'the PR was read over REST');
  }
});

test('send over REST: a moved head is refused as over GraphQL', () => {
  assert.match(sendTo(staged(), HEAD, { runGh: limitedGh({ head: 'def456' }) }).reasons.join(), /head moved to def456/);
});

test('send over REST: a live changes-requested and a failing check refuse the approval as over GraphQL', () => {
  const reviews = [{ user: restUser('octo-reviewer'), state: 'CHANGES_REQUESTED', submitted_at: '2000-01-01T00:00:00Z', commit_id: 'older1', html_url: 'https://example.test/rv/1' }];
  assert.match(sendTo(staged(), HEAD, { runGh: limitedGh({ reviews }), record: () => {} }).reasons.join('\n'), /octo-reviewer's changes-requested stands/);
  const checkRuns = [{ name: 'e2e', status: 'completed', conclusion: 'failure', started_at: '2000-01-01T00:00:00Z', completed_at: '2000-01-01T00:01:00Z', check_suite: { id: 7 } }];
  assert.match(sendTo(staged(), HEAD, { runGh: limitedGh({ checkRuns }), record: () => {} }).reasons.join('\n'), /a check is failing now that the staged approval did not weigh \(e2e\)/);
});

test('send over REST: a thread another person started refuses an APPROVE, Settles line or not; a COMMENT posts', () => {
  const reviewComments = [restComment(1, 'octo-reviewer'), restComment(2, 'someone', { in_reply_to_id: 1 })];
  for (const over of [{}, { context: { threads: { status: 'ok', items: [thread()] } }, settlements: [T_RECORD], body: SETTLED }]) {
    const r = sendTo(staged(over), HEAD, { runGh: limitedGh({ reviewComments }), record: () => {} });
    assert.equal(r.ok, false);
    assert.match(r.reasons.join('\n'), /octo-reviewer started 1 review thread\(s\) whose resolved state could not be read/);
  }
  const comment = sendTo(staged({ state: { verdict: 'COMMENT' } }), HEAD, { runGh: limitedGh({ reviewComments }), record: () => {} });
  assert.equal(comment.ok, true, JSON.stringify(comment.reasons));
});

test('send over REST: REST refused too, nothing is posted and both reads are named', () => {
  const gh = limitedGh({ rest: false });
  const r = sendTo(staged(), HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /could not read the live PR: GraphQL: API rate limit already exceeded.*; over REST: gh api repos\/owner\/repo\/pulls\/1: gh: HTTP 503/);
  assert.equal(gh.calls.filter((c) => c.args.includes('--input')).length, 0, 'nothing posted');
});

test('stage: a recheck context read over REST refuses an APPROVE over another person\'s thread, Settles line or not', () => {
  const unknown = thread({ state: 'unknown', resolved: null, outdated: null });
  const recheck = { source: 'rest', threads: { status: 'ok', resolution: 'unknown', items: [unknown] } };
  for (const body of ['TL;DR: fine.', 'TL;DR: fine.\n\nSettles @octo-reviewer: answered']) {
    const { run, root } = runDir({ body, recheck });
    const r = stage(run, { root, runCheck: ok });
    assert.equal(r.ok, false);
    assert.match(r.reasons.join('\n'), /octo-reviewer started 1 review thread\(s\) whose resolved state could not be read/);
  }
  // the author's own thread, read the same way, decides as GraphQL would: nothing stands
  const own = thread({ state: 'unknown', resolved: null, outdated: null }, { author: 'someone' });
  const { run, root } = runDir({ recheck: { source: 'rest', threads: { status: 'ok', resolution: 'unknown', items: [own] } } });
  assert.equal(stage(run, { root, runCheck: ok }).ok, true);
});

// ---- bot_marker: the policy's marker is the last line of every body posted

const MARKER = '<!-- example-bot: bot=octo-cat v=1 -->';
const MARKED = POLICY.replace('own: stage', `own: stage\nbot_marker: "${MARKER}"`);
const endsOnce = (s) => String(s).endsWith(MARKER) && String(s).split(MARKER).length === 2;

function stagedFollowup(policy = MARKED) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-post-fu-'));
  const run = path.join(base, 'run');
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.mkdirSync(path.join(run, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'owner/repo', pr: 1, head: HEAD, phase: 'rendered', verdict: 'COMMENT', mode: 'followup', viewer: 'me', posted: null, since: '2000-01-01T00:00:00Z' }));
  fs.writeFileSync(path.join(run, 'evidence', 'followup.json'), JSON.stringify({ same_head: true, author: 'someone', viewer: 'me', since: '2000-01-01T00:00:00Z' }));
  fs.writeFileSync(path.join(run, 'work', 'post.md'), 'Thanks, that settles it.');
  const root = path.join(base, 'hud');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'review-policy.md'), policy);
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify(r.payload));
  rootOf.set(run, root);
  return { run, payload: r.payload };
}

/** Every body in every write gh was asked to make. */
const postedBodies = (gh) => gh.calls.filter((c) => c.args.includes('--input')).flatMap((c) => {
  const p = JSON.parse(c.input);
  return [p.body, ...(p.comments ?? []).map((x) => x.body)];
});

test('withMarker: appended once as the last line; unset is the identity', () => {
  assert.equal(withMarker('', 'body\n'), 'body\n');
  assert.equal(withMarker(undefined, 'body'), 'body');
  assert.equal(withMarker(MARKER, 'body\n\n'), `body\n\n${MARKER}`);
  assert.equal(withMarker(MARKER, withMarker(MARKER, 'body')), `body\n\n${MARKER}`, 'idempotent');
  assert.equal(withMarker(MARKER, `body\n\n${MARKER}\n`), `body\n\n${MARKER}\n`, 'already ends with it: left as is');
});

test('parsePolicy: bot_marker is read verbatim, comment-looking text and all', () => {
  assert.equal(parsePolicy(MARKED).bot_marker, MARKER);
  assert.equal(parsePolicy(`---\nbot_marker: ${MARKER}\n---\n`).bot_marker, MARKER, 'unquoted too');
  assert.equal(parsePolicy(POLICY).bot_marker, '');
});

test('bot_marker: stage then send ends every posted body with the marker exactly once (review, inline comments)', () => {
  const run = staged({ policy: MARKED, findings: [finding(), finding({ title: 'off the diff', file_line: 'svc/a.go:40' })] });
  const gh = fakeGh();
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const bodies = postedBodies(gh);
  assert.equal(bodies.length, 2);
  for (const b of bodies) assert.ok(endsOnce(b), `marker once at the end of ${JSON.stringify(b)}`);
  assert.match(bodies[0], /^\[bot\] TL;DR/, 'the prefix still leads');
});

test('bot_marker: a follow-up comment ends with the marker once', () => {
  const { run } = stagedFollowup();
  const gh = fakeGh({ post: { html_url: 'https://example.test/r/2', state: 'COMMENTED' } });
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {}, checkFollowup: () => ({ ok: true, lines: [], verdict: 'COMMENT', escalates: false }) });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const bodies = postedBodies(gh);
  assert.equal(bodies.length, 1);
  assert.ok(endsOnce(bodies[0]));
});

test('bot_marker: the REST fallback path posts the marker too', () => {
  const run = staged({ policy: MARKED, state: { verdict: 'COMMENT' }, findings: [finding(), QUESTION] });
  const gh = limitedGh();
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const bodies = postedBodies(gh);
  assert.equal(bodies.length, 2);
  for (const b of bodies) assert.ok(endsOnce(b));
});

test('bot_marker: send marks a payload staged before the marker was set (send goes through the helper)', () => {
  const run = staged({ findings: [finding()] });
  fs.writeFileSync(path.join(rootOf.get(run), 'review-policy.md'), MARKED);
  const gh = fakeGh();
  assert.equal(sendTo(run, HEAD, { runGh: gh, record: () => {} }).ok, true);
  for (const b of postedBodies(gh)) assert.ok(endsOnce(b));
});

test('bot_marker unset: the posted review is byte for byte what it was', () => {
  const run = staged({ findings: [finding()] });
  const payload = JSON.parse(fs.readFileSync(path.join(run, 'work', 'post.payload.json'), 'utf8'));
  const gh = fakeGh();
  sendTo(run, HEAD, { runGh: gh, record: () => {} });
  const sent = gh.calls.find((c) => c.args.includes('--input'));
  assert.equal(sent.input, JSON.stringify({ commit_id: HEAD, event: payload.event, body: payload.body, comments: payload.comments }));
});

test('bot_marker: post.mjs mark appends the marker to a reply body posted outside stage/send (prefix untouched)', () => {
  const { root } = runDir({ policy: MARKED });
  const r = spawnSync('node', [path.join(here, '..', 'scripts', 'post.mjs'), 'mark'], { input: 'reply text\n', encoding: 'utf8', env: { ...process.env, HUD_ROOT: root } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `reply text\n\n${MARKER}\n`);
  const plain = runDir();
  const u = spawnSync('node', [path.join(here, '..', 'scripts', 'post.mjs'), 'mark'], { input: 'reply text\n', encoding: 'utf8', env: { ...process.env, HUD_ROOT: plain.root } });
  assert.equal(u.stdout, 'reply text\n', 'no marker: the text unchanged');
});

test('every GitHub write in the skill\'s scripts is post.mjs send\'s review or reply\'s reply, each through outgoing() and the posting token', () => {
  // A new post path that does not go through outgoing(), or that would use
  // the read token, would show up here.
  const dir = path.join(here, '..', 'scripts');
  const writes = [];
  for (const f of fs.readdirSync(dir)) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    text.split('\n').forEach((l, i) => {
      if (/^\s*\/\//.test(l)) return;
      if (/'--input'|'--method'|'-X'|'POST'|'PATCH'|gh (pr|issue) comment|gh pr review/.test(l)) writes.push(`${f}:${i + 1}`);
    });
  }
  assert.equal(writes.length, 2, writes.join(', '));
  const src = fs.readFileSync(path.join(dir, 'post.mjs'), 'utf8').split('\n');
  const lines = writes.map((w) => {
    assert.match(w, /^post\.mjs:/);
    return src[Number(w.split(':')[1]) - 1];
  });
  assert.ok(lines.some((l) => /\/reviews`/.test(l)) && lines.some((l) => /\/replies`/.test(l)), lines.join('\n'));
  for (const line of lines) {
    assert.match(line, /outgoing\(/, 'the write sends what outgoing() built');
    assert.match(line, /HUD_GH_TOKEN_USE: 'post'/, 'the write asks for the posting token');
  }
});

// ---- approval gate: never approve before the required checks have posted

const GATED = (extra = '') => POLICY.replace('own: stage', `own: stage\napprove_gate_check: Example gate${extra}`);
const run_ = (name, over = {}) => ({ name, status: 'completed', conclusion: 'success', output: { title: null }, ...over });
/**
 * gh that answers pr view/graphql like fakeGh, check-runs from a sequence of
 * polls, and the base branch's required checks (`required`, none by default).
 */
const gateGh = (polls, { fail = false, over = {}, headAfter = () => HEAD, required = [] } = {}) => {
  const base = fakeGh(over);
  let i = 0;
  const fn = (args, input) => {
    if (args[0] === 'api' && args[1] === 'repos/owner/repo/pulls/1') {
      base.calls.push({ args, input });
      const sha = headAfter(i);
      return sha ? { status: 0, stdout: JSON.stringify({ number: 1, state: 'open', head: { sha }, base: { ref: 'main' } }), stderr: '' } : { status: 1, stdout: '', stderr: 'HTTP 502: bad gateway' };
    }
    if (args[0] === 'api' && args[1] === 'repos/owner/repo/branches/main') {
      base.calls.push({ args, input });
      return { status: 0, stdout: JSON.stringify({ name: 'main', protected: required.length > 0, protection: { required_status_checks: { contexts: required } } }), stderr: '' };
    }
    if (args.some((a) => String(a).startsWith('repos/owner/repo/rules/branches/main'))) {
      base.calls.push({ args, input });
      return { status: 0, stdout: '[[]]', stderr: '' };
    }
    if (args.some((a) => String(a).startsWith(`repos/owner/repo/commits/${HEAD}/status`))) {
      base.calls.push({ args, input });
      return { status: 0, stdout: JSON.stringify([{ state: 'pending', statuses: [] }]), stderr: '' };
    }
    const p = args.find((a) => typeof a === 'string' && a.includes('/check-runs'));
    if (p) {
      base.calls.push({ args, input });
      if (fail) return { status: 1, stdout: '', stderr: 'HTTP 503: unavailable' };
      const runs = polls[Math.min(i, polls.length - 1)];
      i += 1;
      return { status: 0, stdout: JSON.stringify([{ total_count: runs.length, check_runs: runs }]), stderr: '' };
    }
    return base(args, input);
  };
  fn.calls = base.calls;
  return fn;
};
const clock = () => { let t = 0; return { now: () => t, sleep: (ms) => { t += ms; }, get t() { return t; } }; };
const sentEvent = (gh) => JSON.parse(gh.calls.find((c) => c.args.includes('--input')).input).event;

test('matchName: * stays in a segment, ** spans segments, a bare name is exact', () => {
  assert.equal(matchName('Example gate', 'Example gate'), true);
  assert.equal(matchName('Example gate', 'Example gate 2'), false);
  assert.equal(matchName('ci/*', 'ci/build'), true);
  assert.equal(matchName('ci/*', 'ci/build/linux'), false);
  assert.equal(matchName('ci/**', 'ci/build/linux'), true);
  assert.equal(matchName('ci/**/test', 'ci/test'), true);
  assert.equal(matchName('ci/**/test', 'ci/a/b/test'), true);
  assert.equal(matchName('**', 'a/b'), true);
  assert.equal(matchName('build (*)', 'build (linux)'), true, 'parens and spaces are literal');
  assert.equal(matchName('e2e-[x]', 'e2e-x'), false, 'brackets are literal');
});

test('parsePolicy: gate keys; none set is inert', () => {
  const p = parsePolicy('---\napprove_gate_check: [Example gate, "ci/**"]\napprove_gate_wait_min: 3\napprove_gate_skip_title: "Approved at {head}"\napprove_gate_block_checks: [lint, "security/*"]\n---\n');
  assert.deepEqual(p.approve_gate_check, ['Example gate', 'ci/**']);
  assert.equal(p.approve_gate_wait_min, 3);
  assert.equal(p.approve_gate_skip_title, 'Approved at {head}');
  assert.deepEqual(p.approve_gate_block_checks, ['lint', 'security/*']);
  assert.deepEqual(parsePolicy(GATED()).approve_gate_check, ['Example gate'], 'a bare value is one name');
  const none = parsePolicy(POLICY);
  assert.deepEqual([none.approve_gate_check, none.approve_gate_block_checks, none.approve_gate_skip_title, none.approve_gate_wait_min], [[], [], '', 10]);
  assert.equal(parsePolicy('---\napprove_gate_wait_min: soon\n---\n').approve_gate_wait_min, 10);
  assert.equal(parsePolicy('---\napprove_gate_pending_max_min: 180\n---\n').approve_gate_pending_max_min, 180);
  assert.equal(parsePolicy('---\napprove_gate_pending_max_min: later\n---\n').approve_gate_pending_max_min, 240);
});

test('gate unset: an APPROVE posts with no check-runs read', () => {
  const gh = gateGh([[]]);
  const r = sendTo(staged(), HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(r.gate, undefined);
  assert.equal(gh.calls.filter((c) => c.args.some((a) => String(a).includes('check-runs'))).length, 0);
  assert.equal(sentEvent(gh), 'APPROVE');
});

test('gate: waits for the gated check to appear and complete, then approves (no real sleep)', () => {
  const c = clock();
  const gh = gateGh([[], [run_('Example gate', { status: 'in_progress', conclusion: null })], [run_('Example gate')]]);
  const r = sendTo(staged({ policy: GATED() }), HEAD, { runGh: gh, record: () => {}, gate: { now: c.now, sleep: c.sleep, intervalMs: 1000 } });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(sentEvent(gh), 'APPROVE');
  assert.equal(r.gate.approve, true);
  assert.equal(c.t, 2000);
  const read = gh.calls.find((x) => x.args.some((a) => String(a).includes('check-runs')));
  assert.ok(read.args.includes('--paginate'), 'paginated');
  assert.ok(read.args.some((a) => String(a).startsWith(`repos/owner/repo/commits/${HEAD}/check-runs`)), 'REST, at the live head');
  assert.ok(!read.args.includes('graphql'));
});

test('gate: pending at the deadline holds the post (pending never caps): nothing posted, not recorded, reason kept', () => {
  for (const [polls, why, names] of [[[[run_('Example gate', { status: 'queued', conclusion: null })]], /Example gate.*pending/, ['e2e', 'Example gate']], [[[run_('Example gate')]], /required e2e has not reported/, ['e2e']]]) {
    const c = clock();
    const gh = gateGh(polls, { required: ['e2e'] });
    const run = staged({ policy: GATED('\napprove_gate_wait_min: 2'), findings: [finding()] });
    let recorded = false;
    const r = sendTo(run, HEAD, { runGh: gh, record: () => { recorded = true; }, gate: { now: c.now, sleep: c.sleep, intervalMs: 30_000 } });
    assert.equal(r.ok, false);
    assert.equal(r.held, true);
    assert.equal(gh.calls.filter((x) => x.args.includes('--input')).length, 0, 'nothing posted, not even a COMMENT');
    assert.equal(recorded, false);
    assert.equal(r.gate.waiting, true);
    assert.deepEqual(r.gate.pending, names);
    assert.match(r.gate.reason, why);
    assert.equal(c.t, 120_000, 'waited the policy\'s minutes and no longer');
    const g = JSON.parse(fs.readFileSync(path.join(run, 'work', 'post.gate.json'), 'utf8'));
    assert.equal(g.event, 'held');
    assert.equal(g.waiting, true);
  }
});

test('gate: send in the background waits approve_gate_pending_max_min, then approves when the check goes green', () => {
  const c = clock();
  // pending for 90 minutes of looks, then green
  let looks = 0;
  const base = gateGh([[run_('Example gate')]], { required: ['presubmit'] });
  const gh = (args, input) => {
    if (args.some((a) => String(a).includes('/check-runs'))) {
      looks += 1;
      const pending = c.t < 90 * 60_000;
      const runs = [run_('Example gate'), run_('presubmit', pending ? { status: 'in_progress', conclusion: null } : {})];
      base.calls.push({ args, input });
      return { status: 0, stdout: JSON.stringify([{ total_count: runs.length, check_runs: runs }]), stderr: '' };
    }
    return base(args, input);
  };
  gh.calls = base.calls;
  const run = staged({ policy: GATED('\napprove_gate_wait_min: 10\napprove_gate_pending_max_min: 180') });
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {}, background: true, gate: { now: c.now, sleep: c.sleep, intervalMs: 30_000 } });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(sentEvent(base), 'APPROVE');
  assert.ok(c.t >= 90 * 60_000 && c.t < 95 * 60_000, `approved soon after green, at ${c.t / 60_000} min`);
  // 21 looks in the first 10 min at 30s, then one every 2 min: 61, not the 181 of a 30s cadence.
  assert.equal(looks, 61, `backed off: ${looks} looks in 90 min`);
  // and in the foreground the same pending check holds after 10 minutes
  const fg = clock();
  const held = sendTo(staged({ policy: GATED('\napprove_gate_wait_min: 10\napprove_gate_pending_max_min: 180') }), HEAD, { runGh: gateGh([[run_('Example gate'), run_('presubmit', { status: 'in_progress', conclusion: null })]], { required: ['presubmit'] }), record: () => {}, gate: { now: fg.now, sleep: fg.sleep, intervalMs: 30_000 } });
  assert.equal(held.held, true);
  assert.equal(fg.t, 10 * 60_000);
});

test('gate: the skip title filled with the head means approved already: COMMENT', () => {
  const gh = gateGh([[run_('Example gate', { output: { title: `Approved at ${HEAD}` } })]]);
  const r = sendTo(staged({ policy: GATED('\napprove_gate_skip_title: "Approved at {head}"') }), HEAD, { runGh: gh, record: () => {}, gate: clock() });
  assert.equal(sentEvent(gh), 'COMMENT');
  assert.match(r.gate.reason, /already approved at/);
  const other = gateGh([[run_('Example gate', { output: { title: 'Approved at 0ld' } })]]);
  sendTo(staged({ policy: GATED('\napprove_gate_skip_title: "Approved at {head}"') }), HEAD, { runGh: other, record: () => {}, gate: clock() });
  assert.equal(sentEvent(other), 'APPROVE', 'a title for another head does not count');
});

test('gate: a blocking check not success downgrades; one still pending at the deadline holds the post; success approves', () => {
  const policy = GATED('\napprove_gate_block_checks: ["security/*"]\napprove_gate_wait_min: 1');
  const pend = gateGh([[run_('Example gate'), run_('security/scan', { status: 'in_progress', conclusion: null })]]);
  const p = sendTo(staged({ policy }), HEAD, { runGh: pend, record: () => {}, gate: clock() });
  assert.equal(p.held, true);
  assert.match(p.gate.reason, /security\/scan pending/);
  assert.equal(pend.calls.filter((x) => x.args.includes('--input')).length, 0);
  const cases = [
    [[run_('Example gate'), run_('security/scan', { conclusion: 'failure' })], 'COMMENT', /security\/scan.*failure/],
    [[run_('Example gate'), run_('security/scan'), run_('security/deep/x', { conclusion: 'failure' })], 'APPROVE', null],
  ];
  for (const [runs, event, why] of cases) {
    const gh = gateGh([runs]);
    const r = sendTo(staged({ policy }), HEAD, { runGh: gh, record: () => {}, gate: clock() });
    assert.equal(sentEvent(gh), event, JSON.stringify(runs));
    if (why) assert.match(r.gate.reason, why);
  }
  // block checks alone gate too
  const gh = gateGh([[run_('lint', { conclusion: 'cancelled' })]]);
  sendTo(staged({ policy: POLICY.replace('own: stage', 'own: stage\napprove_gate_block_checks: [lint]') }), HEAD, { runGh: gh, record: () => {}, gate: clock() });
  assert.equal(sentEvent(gh), 'COMMENT');
});

test('gate: a check-runs read failure holds the post (nothing posted, run stays rendered), reason recorded', () => {
  const gh = gateGh([], { fail: true });
  const run = staged({ policy: GATED() });
  let recorded = false;
  const r = sendTo(run, HEAD, { runGh: gh, record: () => { recorded = true; }, gate: clock() });
  assert.equal(r.ok, false);
  assert.equal(r.held, true);
  assert.match(r.reasons.join(), /held.*could not read check runs.*HTTP 503/);
  assert.equal(gh.calls.filter((c) => c.args.includes('--input')).length, 0, 'nothing posted');
  assert.equal(recorded, false, 'not recorded as posted');
  const g = JSON.parse(fs.readFileSync(path.join(run, 'work', 'post.gate.json'), 'utf8'));
  assert.equal(g.event, 'held');
  assert.equal(g.unreadable, true);
});

test('gate: a COMMENT or REQUEST_CHANGES is never gated, and the gate never turns one into the other', () => {
  for (const verdict of ['COMMENT', 'REQUEST_CHANGES']) {
    const gh = gateGh([[]]);
    const r = sendTo(staged({ policy: GATED(), state: { verdict } }), HEAD, { runGh: gh, record: () => {}, gate: clock() });
    assert.equal(r.ok, true, JSON.stringify(r.reasons));
    assert.equal(sentEvent(gh), verdict);
    assert.equal(gh.calls.filter((c) => c.args.some((a) => String(a).includes('check-runs'))).length, 0);
  }
});

test('gate: the head moving during the wait downgrades to COMMENT, reason recorded', () => {
  const c = clock();
  // the gated check completes on the second poll; by then the head has moved
  const gh = gateGh([[], [run_('Example gate')]], { headAfter: (polls) => (polls >= 2 ? 'def456' : HEAD) });
  const run = staged({ policy: GATED() });
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {}, gate: { now: c.now, sleep: c.sleep, intervalMs: 1000 } });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(sentEvent(gh), 'COMMENT');
  assert.equal(r.gate.approve, false);
  assert.equal(r.gate.reason, `head moved during gate wait (${HEAD} -> def456)`);
  assert.match(fs.readFileSync(path.join(run, 'work', 'post.gate.json'), 'utf8'), /head moved during gate wait/);
  // the gate re-reads the head before each look after the first, over REST
  const reads = gh.calls.filter((x) => x.args[1] === 'repos/owner/repo/pulls/1');
  assert.ok(reads.length >= 2, 'the head is re-read during the wait');
  assert.ok(reads.every((x) => !x.args.includes('graphql')));
});

test('gate: an unreadable head after the wait holds the post; an unmoved head approves', () => {
  // the gate's base read succeeds; the head re-read after the gate fails
  let reads = 0;
  const gh = gateGh([[run_('Example gate')]], { headAfter: () => (++reads >= 2 ? null : HEAD) });
  const r = sendTo(staged({ policy: GATED() }), HEAD, { runGh: gh, record: () => {}, gate: clock() });
  assert.equal(r.ok, false);
  assert.equal(r.held, true);
  assert.equal(gh.calls.filter((c) => c.args.includes('--input')).length, 0, 'nothing posted');
  assert.match(r.gate.reason, /could not re-read the head after the gate.*HTTP 502/);
  const still = gateGh([[run_('Example gate')]]);
  sendTo(staged({ policy: GATED() }), HEAD, { runGh: still, record: () => {}, gate: clock() });
  assert.equal(sentEvent(still), 'APPROVE');
});

test('gate unset: no head re-read', () => {
  const gh = gateGh([[]]);
  sendTo(staged(), HEAD, { runGh: gh, record: () => {} });
  assert.equal(gh.calls.filter((x) => x.args[1] === 'repos/owner/repo/pulls/1').length, 0);
});

// ---- request_changes: allow | comment

const RC = (v) => POLICY.replace('own: stage', `own: stage\nrequest_changes: ${v}`);

test('parsePolicy: request_changes defaults to allow; an unknown value fails closed to comment with a warning', () => {
  assert.equal(parsePolicy(POLICY).request_changes, 'allow');
  assert.equal(parsePolicy(POLICY).request_changes_warning, undefined);
  assert.equal(parsePolicy(RC('comment')).request_changes, 'comment');
  assert.equal(parsePolicy(RC('allow')).request_changes, 'allow');
  const odd = parsePolicy(RC('never'));
  assert.equal(odd.request_changes, 'comment');
  assert.match(odd.request_changes_warning, /request_changes: never.*comment/);
});

test('request_changes: comment: stage previews COMMENT and send posts COMMENT, body and findings kept, reason recorded', () => {
  const run = staged({ policy: RC('comment'), state: { verdict: 'REQUEST_CHANGES' }, findings: [finding(), BLOCKER] });
  const payload = JSON.parse(fs.readFileSync(path.join(run, 'work', 'post.payload.json'), 'utf8'));
  assert.equal(payload.event, 'COMMENT');
  assert.equal(payload.downgraded, 'policy request_changes: comment');
  assert.equal(payload.capped, null, 'not a failed-check cap');
  const gh = fakeGh({ post: { html_url: 'https://example.test/r/3', state: 'COMMENTED' } });
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const sent = JSON.parse(gh.calls.find((c) => c.args.includes('--input')).input);
  assert.equal(sent.event, 'COMMENT');
  assert.match(sent.body, /TL;DR: fine\./);
  assert.equal(sent.comments.length, 1);
  assert.equal(r.downgraded, 'policy request_changes: comment');
  assert.match(fs.readFileSync(path.join(run, 'work', 'post.policy.json'), 'utf8'), /policy request_changes: comment/);
});

test('request_changes: comment set after staging still posts COMMENT at send', () => {
  const run = staged({ state: { verdict: 'REQUEST_CHANGES' } });
  fs.writeFileSync(path.join(rootOf.get(run), 'review-policy.md'), RC('comment'));
  const gh = fakeGh();
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.equal(sentEvent(gh), 'COMMENT');
  assert.equal(r.downgraded, 'policy request_changes: comment');
});

test('request_changes: an unknown value posts COMMENT and warns', () => {
  const run = staged({ policy: RC('sometimes'), state: { verdict: 'REQUEST_CHANGES' } });
  const gh = fakeGh();
  const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.equal(sentEvent(gh), 'COMMENT');
  assert.match(r.warnings.join(), /request_changes: sometimes/);
});

test('request_changes unset or allow: REQUEST_CHANGES posts byte for byte as before', () => {
  for (const policy of [POLICY, RC('allow')]) {
    const run = staged({ policy, state: { verdict: 'REQUEST_CHANGES' }, findings: [finding(), BLOCKER] });
    const payload = JSON.parse(fs.readFileSync(path.join(run, 'work', 'post.payload.json'), 'utf8'));
    assert.equal(payload.event, 'REQUEST_CHANGES');
    assert.ok(!('downgraded' in payload), 'no new payload key');
    const gh = fakeGh();
    const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
    assert.equal(gh.calls.find((c) => c.args.includes('--input')).input, JSON.stringify({ commit_id: HEAD, event: 'REQUEST_CHANGES', body: payload.body, comments: payload.comments }));
    assert.ok(!('downgraded' in r));
  }
});

test('request_changes: comment leaves APPROVE and COMMENT alone', () => {
  for (const verdict of ['APPROVE', 'COMMENT']) {
    const run = staged({ policy: RC('comment'), state: { verdict } });
    const gh = fakeGh();
    const r = sendTo(run, HEAD, { runGh: gh, record: () => {} });
    assert.equal(sentEvent(gh), verdict);
    assert.ok(!('downgraded' in r));
  }
});

// ---- a downgraded verdict says so in the body, so a COMMENT never reads as an approval

const sentBody = (gh) => JSON.parse(gh.calls.find((c) => c.args.includes('--input')).input).body;

test('gate downgrade: the posted body leads, after the prefix, with a line naming the check that held it', () => {
  const gh = gateGh([[run_('Example gate'), run_('unit tests', { conclusion: 'failure' })]], { required: ['unit tests'] });
  sendTo(staged({ policy: GATED('\napprove_gate_wait_min: 1') }), HEAD, { runGh: gh, record: () => {}, gate: clock() });
  assert.equal(sentEvent(gh), 'COMMENT');
  const body = sentBody(gh);
  assert.match(body, /^\[bot\] \*\*Approval held: unit tests is failing\*\* \(posted as a comment\)\.\n\n/);
  assert.match(body, /TL;DR: fine\./, 'the review itself is kept');
});

test('gate downgrade with a marker: the note leads and the marker is still the last line', () => {
  const gh = gateGh([[run_('Example gate'), run_('unit tests', { conclusion: 'failure' })]], { required: ['unit tests'] });
  sendTo(staged({ policy: GATED('\napprove_gate_wait_min: 1\nbot_marker: "<!-- octo-cat-bot v=1 -->"') }), HEAD, { runGh: gh, record: () => {}, gate: clock() });
  const body = sentBody(gh);
  assert.match(body, /^\[bot\] \*\*Approval held: unit tests is failing\*\* \(posted as a comment\)/);
  assert.equal(body.trimEnd().split('\n').pop(), '<!-- octo-cat-bot v=1 -->');
});

test('gate downgrade over an open finding: the body leads with the check, the severity and the link; never the required-checks line', () => {
  const url = 'https://github.com/owner/repo/pull/1#discussion_r9';
  const node = (severity) => ({ isResolved: false, isOutdated: false, path: 'svc/a.go', line: 11, comments: { nodes: [{ author: { login: 'octo-reviewer', __typename: 'Bot' }, body: `**reviewer/team-a** · ${severity}\n\nunbounded retry`, url, createdAt: '2026-01-01T00:00:00Z' }] } });
  const policy = POLICY.replace('own: stage', ['own: stage', 'approve_gate_block_checks: ["reviewer/*"]', 'approve_gate_findings_author: octo-reviewer[bot]', String.raw`approve_gate_findings_heading: ^\*\*(?<check>[^*]+)\*\* · (?<severity>\w+)`].join('\n'));
  const held = gateGh([[run_('codeowners-gate', { status: 'in_progress', conclusion: null }), run_('reviewer/team-a', { conclusion: 'neutral' })]], { required: ['codeowners-gate'], over: { threads: [node('medium')] } });
  sendTo(staged({ policy }), HEAD, { runGh: held, record: () => {}, gate: clock() });
  assert.equal(sentEvent(held), 'COMMENT');
  assert.match(sentBody(held), new RegExp(`^\\[bot\\] \\*\\*Approval held: reviewer/team-a has an open medium finding\\*\\* \\(${url.replace(/[.?/]/g, '\\$&')}\\), posted as a comment\\.\\n\\n`));
  assert.doesNotMatch(sentBody(held), /required checks/);
  const low = gateGh([[run_('codeowners-gate', { status: 'in_progress', conclusion: null }), run_('reviewer/team-a', { conclusion: 'neutral' })]], { required: ['codeowners-gate'], over: { threads: [node('low')] } });
  sendTo(staged({ policy }), HEAD, { runGh: low, record: () => {}, gate: clock() });
  assert.equal(sentEvent(low), 'APPROVE', 'only codeowners-gate pending and a low finding: the approval goes out');
});

test('gate: the head moving during the wait leads with that, not with a check', () => {
  const c = clock();
  const gh = gateGh([[], [run_('Example gate')]], { headAfter: (polls) => (polls >= 2 ? 'def456' : HEAD) });
  sendTo(staged({ policy: GATED() }), HEAD, { runGh: gh, record: () => {}, gate: { now: c.now, sleep: c.sleep, intervalMs: 1000 } });
  assert.match(sentBody(gh), /^\[bot\] \*\*Approval held: the head moved during the gate wait\*\* \(posted as a comment\)\./);
});

test('request_changes: comment: the posted body says it is not a change request', () => {
  const run = staged({ policy: RC('comment'), state: { verdict: 'REQUEST_CHANGES' } });
  const gh = fakeGh();
  sendTo(run, HEAD, { runGh: gh, record: () => {} });
  assert.match(sentBody(gh), /^\[bot\] \*\*Changes requested\*\* \(posted as a comment\)\.\n\n/);
});

test('no downgrade: the body is untouched (gate passed, or nothing set)', () => {
  const passed = gateGh([[run_('Example gate')]]);
  const runA = staged({ policy: GATED() });
  sendTo(runA, HEAD, { runGh: passed, record: () => {}, gate: clock() });
  assert.equal(sentEvent(passed), 'APPROVE');
  assert.doesNotMatch(sentBody(passed), /\(posted as a comment\)/);
  const plain = fakeGh();
  sendTo(staged(), HEAD, { runGh: plain, record: () => {} });
  assert.doesNotMatch(sentBody(plain), /\(posted as a comment\)/);
});

test('every gh call in the scripts can read a large response (runGh, or an explicit maxBuffer, or a --jq single value)', () => {
  const dir = path.join(here, '..', 'scripts');
  const bare = [];
  for (const f of fs.readdirSync(dir)) {
    if (f === 'gh-run.mjs') continue;
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').forEach((l, i) => {
      if (!/spawnSync\(\s*['"]gh['"]/.test(l)) return;
      if (/maxBuffer/.test(l) || /'--jq'|'-q'/.test(l)) return;
      bare.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(bare, [], 'a gh spawn with Node\'s 1 MiB default: use runGh from gh-run.mjs');
});

test('reply: marks the body, posts it to the comment thread with the posting token, and prints the URL', () => {
  const calls = [];
  const runGh = (args, input, opts = {}) => {
    calls.push({ args, input, use: opts.env?.HUD_GH_TOKEN_USE ?? null });
    return { status: 0, stdout: JSON.stringify({ html_url: 'https://example.test/c/9' }), stderr: '' };
  };
  const r = reply('o/r#123', '456', 'Fixed in the next push.\n', { runGh, policy: parsePolicy('---\nbot_marker: "<!-- example-bot: v=1 -->"\n---\n') });
  assert.deepEqual(r, { ok: true, url: 'https://example.test/c/9' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['api', '--method', 'POST', 'repos/o/r/pulls/123/comments/456/replies', '--input', '-']);
  assert.equal(calls[0].use, 'post');
  assert.match(JSON.parse(calls[0].input).body, /^Fixed in the next push\.[\s\S]*<!-- example-bot: v=1 -->$/);
});

test('reply: refuses a bad ref, a bad id or an empty body without calling GitHub, and reports a refusal', () => {
  const calls = [];
  const runGh = (...a) => (calls.push(a), { status: 1, stdout: '', stderr: 'HTTP 403: Resource not accessible by integration' });
  assert.match(reply('o/r', '1', 'x', { runGh, policy: null }).reason, /not owner\/repo#N/);
  assert.match(reply('o/r#1', 'abc', 'x', { runGh, policy: null }).reason, /not a review comment id/);
  assert.match(reply('o/r#1', '1', '  \n', { runGh, policy: null }).reason, /empty/);
  assert.equal(calls.length, 0);
  const r = reply('o/r#1', '1', 'x', { runGh, policy: null });
  assert.equal(r.ok, false);
  assert.match(r.reason, /GitHub refused the reply: HTTP 403/);
});
