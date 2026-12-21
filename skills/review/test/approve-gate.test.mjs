// approve-gate.mjs: the approval gate decides from the PR's required checks
// plus an open-findings clause on the policy's block checks. GitHub is a
// stub routed by path; the clock is fake, so nothing sleeps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalGate, evaluate } from '../scripts/approve-gate.mjs';
import { parsePolicy } from '../scripts/post.mjs';

const REPO = 'o/r';
const PR = 123;
const HEAD = 'abc123';
const BOT = 'octo-reviewer[bot]';
const HEADING = String.raw`^\*\*(?<check>[^*]+)\*\* · (?<severity>\w+)`;

const policyOf = (lines) => parsePolicy(`---\n${lines.join('\n')}\n---\n`);
const FINDINGS = [
  'approve_gate_block_checks: ["reviewer/*", "Security Scan"]',
  `approve_gate_findings_author: ${BOT}`,
  `approve_gate_findings_heading: ${HEADING}`,
  'approve_gate_findings_preexisting: pre-?existing',
  'approve_gate_wait_min: 1',
];
const WITH_FINDINGS = () => policyOf(FINDINGS);

const run_ = (name, over = {}) => ({ name, status: 'completed', conclusion: 'success', output: { title: null }, ...over });
const neutral = (name, title = 'Needs a person\'s approval') => run_(name, { conclusion: 'neutral', output: { title } });
/** A review thread as GraphQL gives it: its first comment carries the heading. */
const thread = (body, { resolved = false, outdated = false, login = 'octo-reviewer', url = 'https://github.com/o/r/pull/123#discussion_r1' } = {}) => ({
  isResolved: resolved, isOutdated: outdated, path: 'svc/a.go', line: 3,
  comments: { nodes: [{ author: { login }, body, url }] },
});
const finding = (check, severity, rest = 'the retry is unbounded') => `**${check}** · ${severity}\n\n${rest}`;

/**
 * gh, routed by path. polls: a list of check-run lists, one per look.
 * required: {branch, rules} contexts; statuses: commit statuses at the head;
 * threads: GraphQL thread nodes, or 'fail'; comments: REST review comments,
 * or 'fail'.
 */
function ghStub({ polls = [[]], branch = [], rules = [], statuses = [], threads = [], comments = [], base = 'main', failRequired = false } = {}) {
  const calls = [];
  let look = 0;
  const ok = (v) => ({ status: 0, stdout: JSON.stringify(v), stderr: '' });
  const fail = (why) => ({ status: 1, stdout: '', stderr: why });
  const fn = (args) => {
    calls.push(args);
    const p = args.find((a) => typeof a === 'string' && a.startsWith('repos/')) ?? '';
    if (args[1] === 'graphql') return threads === 'fail' ? fail('GraphQL: API rate limit already exceeded') : ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads } } } } });
    if (p === `repos/${REPO}/pulls/${PR}`) return ok({ number: PR, state: 'open', head: { sha: HEAD }, base: { ref: base } });
    if (p.startsWith(`repos/${REPO}/branches/`)) return failRequired ? fail('HTTP 502: bad gateway') : ok({ name: base, protected: branch.length > 0, protection: { enabled: branch.length > 0, required_status_checks: { contexts: branch, checks: branch.map((context) => ({ context, app_id: null })) } } });
    if (p.startsWith(`repos/${REPO}/rules/branches/`)) return ok([rules.length ? [{ type: 'required_status_checks', parameters: { required_status_checks: rules.map((context) => ({ context })) } }] : []]);
    if (p.includes('/check-runs')) {
      const runs = polls[Math.min(look, polls.length - 1)];
      look += 1;
      return ok([{ total_count: runs.length, check_runs: runs }]);
    }
    if (p.includes('/status')) return ok([{ state: 'pending', statuses }]);
    if (p.startsWith(`repos/${REPO}/pulls/${PR}/comments`)) return comments === 'fail' ? fail('HTTP 503: unavailable') : ok([comments]);
    return fail(`unexpected call: ${args.join(' ')}`);
  }
  fn.calls = calls;
  return fn;
}
const clock = () => { let t = 0; return { now: () => t, sleep: (ms) => { t += ms; } }; };
const gate = (policy, gh) => approvalGate(policy, { runGh: gh, repo: REPO, pr: PR, head: HEAD, ...clock(), intervalMs: 30_000 });

test('parsePolicy: the findings keys; severities default to high and medium; regexes are taken whole', () => {
  const p = WITH_FINDINGS();
  assert.equal(p.approve_gate_findings_author, BOT);
  assert.equal(p.approve_gate_findings_heading, HEADING);
  assert.equal(p.approve_gate_findings_preexisting, 'pre-?existing');
  assert.deepEqual(p.approve_gate_findings_severities, ['high', 'medium']);
  assert.deepEqual(policyOf(['approve_gate_findings_severities: [high]']).approve_gate_findings_severities, ['high']);
  assert.equal(policyOf(['approve_gate_findings_heading: "^#(?<check>\\S+) (?<severity>\\w+)"']).approve_gate_findings_heading, '^#(?<check>\\S+) (?<severity>\\w+)', 'quotes off, # kept');
  const none = policyOf([]);
  assert.deepEqual([none.approve_gate_findings_author, none.approve_gate_findings_heading, none.approve_gate_findings_preexisting], ['', '', '']);
});

test('only a review-gated required check pending, a neutral block check with only low findings: APPROVE', () => {
  const gh = ghStub({
    polls: [[run_('build'), run_('codeowners-gate', { status: 'in_progress', conclusion: null }), neutral('reviewer/team-a')]],
    branch: ['build', 'codeowners-gate'],
    threads: [thread(finding('reviewer/team-a', 'low')), thread(finding('reviewer/team-b', 'low'))],
  });
  const r = gate(WITH_FINDINGS(), gh);
  assert.equal(r.approve, true, r.reason);
  assert.equal(r.lead, undefined);
});

test('codeowners-gate the only non-pass, pending, required: never a block (no block checks, no findings)', () => {
  const gh = ghStub({ polls: [[run_('build'), run_('codeowners-gate', { status: 'queued', conclusion: null })]], rules: ['build', 'codeowners-gate'] });
  const r = gate(policyOf(['approve_gate_check: build', 'approve_gate_wait_min: 1']), gh);
  assert.equal(r.approve, true, r.reason);
});

test('a required check that waits on a review by its title is not a block either', () => {
  const gh = ghStub({ polls: [[run_('build'), run_('team sign-off', { conclusion: 'action_required', output: { title: 'Waiting on a review from a code owner' } })]], branch: ['build', 'team sign-off'] });
  const r = gate(policyOf(['approve_gate_check: build']), gh);
  assert.equal(r.approve, true, r.reason);
});

test('a required check failing: COMMENT naming it, at once', () => {
  const gh = ghStub({ polls: [[run_('build', { conclusion: 'failure' }), run_('lint')]], branch: ['build', 'lint'] });
  const r = gate(WITH_FINDINGS(), gh);
  assert.equal(r.approve, false);
  assert.equal(r.unreadable, undefined);
  assert.match(r.reason, /required check\(s\) failing: build \(failure\)/);
  assert.equal(r.lead, '**Approval held: build is failing** (posted as a comment).');
  assert.equal(r.waited_ms, 0, 'a failure is final: no wait');
});

test('a required commit status failing: COMMENT naming it; one that never reports: waiting', () => {
  const st = ghStub({ polls: [[run_('build')]], branch: ['build', 'ci/legacy'], statuses: [{ context: 'ci/legacy', state: 'error', target_url: 'https://ci.example/1' }] });
  const a = gate(policyOf(['approve_gate_check: build']), st);
  assert.equal(a.approve, false);
  assert.equal(a.lead, '**Approval held: ci/legacy is failing** (posted as a comment).');
  const none = ghStub({ polls: [[run_('build')]], rules: ['build', 'e2e'] });
  const b = gate(policyOf(['approve_gate_check: build', 'approve_gate_wait_min: 1']), none);
  assert.equal(b.approve, false);
  assert.match(b.reason, /e2e has not reported/);
  assert.equal(b.waiting, true, 'not reported is not failing: the approval waits for it');
  assert.deepEqual(b.pending, ['e2e']);
});

test('a required check still running at the deadline: waiting, never a COMMENT (pending does not cap); finishing green in time approves', () => {
  const slow = ghStub({ polls: [[run_('build', { status: 'in_progress', conclusion: null })]], branch: ['build'] });
  const a = gate(policyOf(['approve_gate_block_checks: [lint]', 'approve_gate_wait_min: 1']), slow);
  assert.equal(a.approve, false);
  assert.equal(a.waiting, true, 'held for the checks, not downgraded');
  assert.deepEqual(a.pending, ['build']);
  assert.equal(a.lead, undefined, 'nothing is posted, so there is no lead line');
  assert.match(a.reason, /still pending after 1 min.*build/);
  const later = ghStub({ polls: [[run_('build', { status: 'in_progress', conclusion: null })], [run_('build')]], branch: ['build'] });
  assert.equal(gate(policyOf(['approve_gate_block_checks: [lint]', 'approve_gate_wait_min: 1']), later).approve, true);
});

test('a required check that turns red during the wait: COMMENT naming it, at that look', () => {
  const red = ghStub({ polls: [[run_('build', { status: 'in_progress', conclusion: null })], [run_('build', { conclusion: 'failure' })]], branch: ['build'] });
  const r = gate(policyOf(['approve_gate_check: build', 'approve_gate_wait_min: 30']), red);
  assert.equal(r.approve, false);
  assert.equal(r.waiting, undefined);
  assert.equal(r.lead, '**Approval held: build is failing** (posted as a comment).');
  assert.equal(r.waited_ms, 30_000, 'decided at the second look, not the deadline');
});

test('waitMin overrides the policy (the post job\'s long wait); looks back off to every 2 min after 10 min', () => {
  const slow = ghStub({ polls: [[run_('build', { status: 'in_progress', conclusion: null })]], branch: ['build'] });
  const c = clock();
  const r = approvalGate(policyOf(['approve_gate_check: build']), { runGh: slow, repo: REPO, pr: PR, head: HEAD, ...c, intervalMs: 30_000, waitMin: 60 });
  assert.equal(r.waiting, true);
  assert.equal(r.waited_ms, 60 * 60_000);
  assert.match(r.reason, /after 60 min/);
  const looks = slow.calls.filter((a) => a.some((x) => typeof x === 'string' && x.includes('/check-runs'))).length;
  // 10 min at 30s (21 looks, the first at 0) then 50 min at 2 min (25 looks).
  assert.equal(looks, 21 + 25);
});

test('the head moving during the wait ends it at once: not approved, the move named', () => {
  let n = 0;
  const base = ghStub({ polls: [[run_('build', { status: 'in_progress', conclusion: null })]], branch: ['build'] });
  const moving = (args) => {
    const p = args.find((a) => typeof a === 'string' && a.startsWith('repos/')) ?? '';
    if (p === `repos/${REPO}/pulls/${PR}` && ++n > 2) return { status: 0, stdout: JSON.stringify({ number: PR, state: 'open', head: { sha: 'def456' }, base: { ref: 'main' } }), stderr: '' };
    return base(args);
  };
  const r = approvalGate(policyOf(['approve_gate_check: build']), { runGh: moving, repo: REPO, pr: PR, head: HEAD, ...clock(), intervalMs: 30_000, waitMin: 240 });
  assert.equal(r.approve, false);
  assert.equal(r.waiting, undefined);
  assert.equal(r.head_moved, 'def456');
  assert.match(r.reason, /head moved during gate wait \(abc123 -> def456\)/);
  assert.ok(r.waited_ms < 5 * 60_000, `stopped early, after ${r.waited_ms} ms`);
});

test('an open medium finding on a neutral block check: COMMENT naming the check and the finding, with its link', () => {
  const url = 'https://github.com/o/r/pull/123#discussion_r42';
  const gh = ghStub({ polls: [[run_('build'), neutral('reviewer/team-a')]], branch: ['build'], threads: [thread(finding('reviewer/team-a', 'low')), thread(finding('reviewer/team-a', 'medium'), { url, login: 'octo-reviewer' })] });
  const r = gate(WITH_FINDINGS(), gh);
  assert.equal(r.approve, false);
  assert.equal(r.unreadable, undefined);
  assert.match(r.reason, /reviewer\/team-a \(neutral\) has an open medium finding/);
  assert.equal(r.lead, `**Approval held: reviewer/team-a has an open medium finding** (${url}), posted as a comment.`);
});

test('an open high finding from the other block check, named by its own check', () => {
  const gh = ghStub({ polls: [[run_('Security Scan', { conclusion: 'failure' }), neutral('reviewer/team-a')]], threads: [thread(finding('Security Scan', 'High'))] });
  const r = gate(WITH_FINDINGS(), gh);
  assert.equal(r.approve, false);
  assert.match(r.lead, /^\*\*Approval held: Security Scan has an open high finding\*\*/);
});

test('a medium finding resolved, or outdated: APPROVE', () => {
  for (const opts of [{ resolved: true }, { outdated: true }]) {
    const gh = ghStub({ polls: [[neutral('reviewer/team-a')]], threads: [thread(finding('reviewer/team-a', 'medium'), opts)] });
    const r = gate(WITH_FINDINGS(), gh);
    assert.equal(r.approve, true, `${JSON.stringify(opts)}: ${r.reason}`);
  }
});

test('a medium finding marked pre-existing: APPROVE', () => {
  const gh = ghStub({ polls: [[neutral('reviewer/team-a')]], threads: [thread(finding('reviewer/team-a', 'medium', 'Pre-existing: this predates the change.'))] });
  assert.equal(gate(WITH_FINDINGS(), gh).approve, true);
});

test('a medium finding by someone other than the findings author, or for a check that is success: APPROVE', () => {
  const other = ghStub({ polls: [[neutral('reviewer/team-a')]], threads: [thread(finding('reviewer/team-a', 'medium'), { login: 'someone' })] });
  assert.equal(gate(WITH_FINDINGS(), other).approve, true);
  const green = ghStub({ polls: [[run_('reviewer/team-a'), neutral('reviewer/team-b')]], threads: [thread(finding('reviewer/team-a', 'medium'))] });
  assert.equal(gate(WITH_FINDINGS(), green).approve, true);
});

test('review threads unreadable over GraphQL and REST: held, never downgraded', () => {
  const gh = ghStub({ polls: [[neutral('reviewer/team-a')]], threads: 'fail', comments: 'fail' });
  const r = gate(WITH_FINDINGS(), gh);
  assert.equal(r.approve, false);
  assert.equal(r.unreadable, true);
  assert.match(r.reason, /could not read review threads.*rate limit.*HTTP 503/);
});

test('threads over REST: an open candidate finding whose resolution REST cannot tell holds; none approves; outdated ones do not count', () => {
  const root = (body, over = {}) => ({ id: 1, user: { login: BOT, type: 'Bot' }, body, html_url: 'https://github.com/o/r/pull/123#discussion_r7', position: 3, line: 3, path: 'svc/a.go', ...over });
  const held = gate(WITH_FINDINGS(), ghStub({ polls: [[neutral('reviewer/team-a')]], threads: 'fail', comments: [root(finding('reviewer/team-a', 'medium'))] }));
  assert.equal(held.unreadable, true);
  assert.match(held.reason, /resolution.*REST/);
  const low = gate(WITH_FINDINGS(), ghStub({ polls: [[neutral('reviewer/team-a')]], threads: 'fail', comments: [root(finding('reviewer/team-a', 'low'))] }));
  assert.equal(low.approve, true, low.reason);
  const stale = gate(WITH_FINDINGS(), ghStub({ polls: [[neutral('reviewer/team-a')]], threads: 'fail', comments: [root(finding('reviewer/team-a', 'medium'), { position: null })] }));
  assert.equal(stale.approve, true, stale.reason);
});

test('threads are read only when a block check is not success', () => {
  const gh = ghStub({ polls: [[run_('reviewer/team-a')]], threads: 'fail' });
  assert.equal(gate(WITH_FINDINGS(), gh).approve, true);
  assert.equal(gh.calls.filter((a) => a[1] === 'graphql').length, 0);
});

test('a findings heading that is not a valid regex, or lacks the named groups: held', () => {
  for (const bad of ['approve_gate_findings_heading: ^**(', 'approve_gate_findings_heading: ^\\*\\*(\\S+)\\*\\*']) {
    const p = policyOf([...FINDINGS.filter((l) => !l.startsWith('approve_gate_findings_heading')), bad]);
    const r = gate(p, ghStub({ polls: [[neutral('reviewer/team-a')]], threads: [] }));
    assert.equal(r.unreadable, true, bad);
    assert.match(r.reason, /approve_gate_findings_heading/);
  }
});

test('required checks unreadable: held', () => {
  const r = gate(WITH_FINDINGS(), ghStub({ polls: [[run_('build')]], failRequired: true }));
  assert.equal(r.unreadable, true);
  assert.match(r.reason, /could not read the required checks.*HTTP 502/);
});

test('no gate run after the wait: APPROVE (a gated check still running at the deadline waits for it)', () => {
  const none = ghStub({ polls: [[run_('build')]] });
  const r = gate(policyOf(['approve_gate_check: Review gate', 'approve_gate_wait_min: 1']), none);
  assert.equal(r.approve, true, r.reason);
  assert.equal(r.waited_ms, 60_000, 'it waited the policy\'s minutes first');
  assert.match(r.notes.join(), /Review gate: no run after 1 min/);
  const running = ghStub({ polls: [[run_('Review gate', { status: 'in_progress', conclusion: null })]] });
  const p = gate(policyOf(['approve_gate_check: Review gate', 'approve_gate_wait_min: 1']), running);
  assert.equal(p.approve, false);
  assert.equal(p.waiting, true);
  assert.deepEqual(p.pending, ['Review gate']);
});

test('no findings author configured: a block check not success blocks on its own, as before', () => {
  const gh = ghStub({ polls: [[neutral('reviewer/team-a')]], threads: 'fail' });
  const r = gate(policyOf(['approve_gate_block_checks: ["reviewer/*"]']), gh);
  assert.equal(r.approve, false);
  assert.equal(r.unreadable, undefined);
  assert.match(r.reason, /blocking check\(s\) not success: reviewer\/team-a \(neutral\)/);
  assert.equal(r.lead, '**Approval held: reviewer/team-a is neutral** (posted as a comment).');
  assert.equal(gh.calls.filter((a) => a[1] === 'graphql').length, 0, 'no threads read');
  const pend = ghStub({ polls: [[run_('reviewer/team-a', { status: 'in_progress', conclusion: null })]] });
  const q = gate(policyOf(['approve_gate_block_checks: ["reviewer/*"]', 'approve_gate_wait_min: 1']), pend);
  assert.equal(q.approve, false);
  assert.equal(q.waiting, true, 'a block check still running holds for it, it does not downgrade');
  assert.match(q.reason, /reviewer\/team-a/);
});

test('already approved at the head: COMMENT with its own lead, not the required-checks line', () => {
  const gh = ghStub({ polls: [[run_('Review gate', { output: { title: `Approved at ${HEAD}` } })]] });
  const r = gate(policyOf(['approve_gate_check: Review gate', 'approve_gate_skip_title: "Approved at {head}"']), gh);
  assert.equal(r.approve, false);
  assert.match(r.lead, /^\*\*Approval not posted again: Review gate says approved at this commit\*\*/);
});

test('a required check that is also a block check is decided by the findings clause when an author is set', () => {
  const runs = [[run_('build'), run_('Security Scan', { conclusion: 'failure', output: { title: '2 issues' } })]];
  const lowOnly = gate(WITH_FINDINGS(), ghStub({ polls: runs, branch: ['build', 'Security Scan'], threads: [thread(finding('Security Scan', 'low'))] }));
  assert.equal(lowOnly.approve, true, lowOnly.reason);
  const medium = gate(WITH_FINDINGS(), ghStub({ polls: runs, branch: ['build', 'Security Scan'], threads: [thread(finding('Security Scan', 'medium'))] }));
  assert.match(medium.lead, /Security Scan has an open medium finding/);
  const noAuthor = gate(policyOf(['approve_gate_block_checks: ["Security Scan"]']), ghStub({ polls: runs, branch: ['build', 'Security Scan'] }));
  assert.equal(noAuthor.lead, '**Approval held: Security Scan is failing** (posted as a comment).', 'without an author, the required clause names it, as a failure');
});

test('threads are read once per gate, however many looks it takes', () => {
  const gh = ghStub({ polls: [[neutral('reviewer/team-a'), run_('build', { status: 'in_progress', conclusion: null })]], branch: ['build'], threads: [] });
  gate(WITH_FINDINGS(), gh);
  assert.ok(gh.calls.filter((a) => a.includes('/check-runs') || a.some((x) => String(x).includes('/check-runs'))).length > 1, 'several looks');
  assert.equal(gh.calls.filter((a) => a[1] === 'graphql').length, 1);
});

test('evaluate stays a pure look: without a required list it decides from the runs alone', () => {
  const look = evaluate(policyOf(['approve_gate_check: build']), [run_('build')], HEAD);
  assert.equal(look.final.approve, true);
});
