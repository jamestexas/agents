// post.mjs uses the computed pieces: the model supplies judgments (findings,
// settlement records, dispositions), the scripts compute the consequences
// at stage and at send and refuse a mismatch. Fixtures are synthetic;
// GitHub is a stub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { send, stage } from '../scripts/post.mjs';
import { expectedVerdict, runInputs } from '../scripts/verdict.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const HEAD = 'abc123';
const SHA = `abc1234${'0'.repeat(33)}`;
const PATCH = ['diff --git a/svc/a.go b/svc/a.go', '--- a/svc/a.go', '+++ b/svc/a.go', '@@ -10,3 +10,4 @@ func f() {', ' keep', '-gone', '+new one', '+new two', ' keep', ''].join('\n');
const POLICY = '---\nprefix: "[bot] "\nown: stage\n---\n';
const OPT_IN = '---\nprefix: "[bot] "\nown: stage\nsettles_overrides_changes_requested: true\n---\n';
const RENDER = '---\nprefix: "[bot] "\nown: stage\nrender: theme --x\n---\n';
const IF_AUTO = '---\nprefix: "[bot] "\nown: stage\nfailed_checks: cap_if_automerge\n---\n';
const ok = () => true;

const finding = (over = {}) => ({ tag: 'Non-blocking', title: 'rename it', file_line: 'svc/a.go:11', blast: 'readability', rows: [1], claims: ['c1'], ...over });
const blocker = (over = {}) => finding({ tag: 'Blocking', title: 'nil deref', file_line: 'svc/a.go:12', ...over });
const question = (over = {}) => finding({ tag: 'Question', title: 'is this reachable', file_line: 'svc/a.go:40', could_block: true, ...over });
const thread = (over = {}, first = {}) => ({ id: 'T1', path: 'svc/a.go', line: 11, state: 'unresolved', resolved: false, outdated: false, comments: [{ author: 'octo-reviewer', is_bot: false, at: '2026-01-01T00:00:00Z', url: 'https://example.test/t/1', body: 'why?', ...first }], ...over });
const cr = (over = {}) => ({ kind: 'review', author: 'octo-reviewer', is_bot: false, state: 'CHANGES_REQUESTED', at: '2026-01-01T00:00:00Z', commit: 'older1', url: 'https://example.test/rv/1', body: 'please add the nil check', ...over });
const ctx = (over = {}) => ({ pr: { author: 'someone' }, reviews: { status: 'empty', items: [] }, threads: { status: 'ok', items: [] }, ...over });
const record = (over = {}) => ({ login: 'octo-reviewer', objection_id: 'https://example.test/t/1', evidence: { kind: 'commit', ref: 'abc1234' }, why: 'the nil check landed', ...over });
const LINE = 'Settles @octo-reviewer: the nil check landed (abc1234)';

/**
 * A rendered run whose work/verdict.json is what `state.mjs finish` writes
 * for its files (`finish: false` leaves it out; `verdictJson` overrides it).
 */
function runDir({ state = {}, fresh = {}, findings = [], body = 'TL;DR: fine.', policy = POLICY, context = {}, recheck = null, settlements = null, comments = null, finish = true, verdictJson = null } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-postc-'));
  const run = path.join(base, 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), run, { recursive: true });
  const s = { repo: 'owner/repo', pr: 1, head: HEAD, phase: 'rendered', verdict: 'APPROVE', mode: 'default', viewer: 'me', posted: null, ...state };
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify(s));
  fs.writeFileSync(path.join(run, 'work', 'freshness.json'), JSON.stringify({ state: { value: 'OPEN', open: true }, head: { then: HEAD, now: HEAD, moved: false }, verdict_cap: null, ...fresh }));
  fs.writeFileSync(path.join(run, 'work', 'findings.json'), JSON.stringify(findings));
  if (body !== null) fs.writeFileSync(path.join(run, 'work', 'post.md'), body);
  if (settlements) fs.writeFileSync(path.join(run, 'work', 'settlements.json'), JSON.stringify(settlements));
  if (comments) fs.writeFileSync(path.join(run, 'work', 'post.comments.json'), JSON.stringify(comments));
  fs.mkdirSync(path.join(run, 'evidence', 'git'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'git', 'diff.patch'), PATCH);
  fs.mkdirSync(path.join(run, 'evidence', 'probes', 'core'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'probes', 'core', 'commits.out'), `${SHA} add the nil check\n`);
  fs.mkdirSync(path.join(run, 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(run, 'evidence', 'pr', 'context.json'), JSON.stringify(ctx(context)));
  if (recheck) {
    fs.mkdirSync(path.join(run, 'recheck', 'evidence', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(run, 'recheck', 'evidence', 'pr', 'context.json'), JSON.stringify(ctx(recheck)));
  }
  if (finish) {
    const inputs = runInputs(run);
    const e = expectedVerdict({ ...inputs, classified: inputs.classified ?? [], mode: s.mode });
    fs.writeFileSync(path.join(run, 'work', 'verdict.json'), JSON.stringify(verdictJson ?? { verdict: s.verdict, expected: e.verdict, reasons: e.reasons, inputs_digest: inputs.inputs_digest }));
  }
  const root = path.join(base, 'hud');
  fs.mkdirSync(root);
  if (policy !== null) fs.writeFileSync(path.join(root, 'review-policy.md'), policy);
  return { run, root };
}

const rootOf = new Map();
function staged(over = {}, opts = {}) {
  const { run, root } = runDir(over);
  const r = stage(run, { root, runCheck: ok, autoMerge: () => false, ...opts });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify(r.payload));
  rootOf.set(run, root);
  return run;
}
const sendTo = (run, o = {}) => send(run, HEAD, { root: rootOf.get(run), record: () => {}, ...o });
const threadsReply = (nodes = []) => JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } } } } });
const liveThread = (over = {}) => ({ isResolved: false, isOutdated: false, path: 'svc/a.go', line: 11, comments: { nodes: [{ author: { login: 'octo-reviewer', __typename: 'User' }, url: 'https://example.test/t/1', createdAt: '2000-01-01T00:00:00Z' }] }, ...over });
const fakeGh = ({ autoMergeRequest = null, reviews = [], statusCheckRollup, threads = [], post = { html_url: 'https://example.test/r/1', state: 'APPROVED' } } = {}) => {
  const calls = [];
  const fn = (args, input) => {
    calls.push({ args, input });
    if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify({ state: 'OPEN', isDraft: false, headRefOid: HEAD, autoMergeRequest, reviews, statusCheckRollup }), stderr: '' };
    if (args[0] === 'api' && args[1] === 'graphql') return { status: 0, stdout: threadsReply(threads), stderr: '' };
    return { status: 0, stdout: JSON.stringify(post), stderr: '' };
  };
  fn.calls = calls;
  return fn;
};
const sentReview = (gh) => JSON.parse(gh.calls.find((c) => c.args.includes('--input')).input);
const reasonsOf = (r) => (r.reasons ?? []).join('\n');

// ---- 1. the verdict, recomputed at stage and send (audit finding 2)

test('stage: finish recorded APPROVE, then an open blocker was added: the stale record and the computed verdict both refuse', () => {
  const { run, root } = runDir();
  fs.writeFileSync(path.join(run, 'work', 'findings.json'), JSON.stringify([blocker()]));
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /work\/verdict\.json is stale: findings\.json or the PR context changed since `state\.mjs finish` recorded APPROVE/);
  assert.match(reasonsOf(r), /the verdict is APPROVE, but recomputed against the run's PR context the findings give REQUEST_CHANGES: "nil deref" \(row 1\) is a posted Blocking finding/);
});

test('stage: no work/verdict.json refuses; so does a record that disagrees with state.json', () => {
  const none = runDir({ finish: false });
  assert.match(reasonsOf(stage(none.run, { root: none.root, runCheck: ok })), /no work\/verdict\.json: run `state\.mjs <run> finish` again/);
  const inputs = (run) => runInputs(run).inputs_digest;
  const odd = runDir();
  const vj = JSON.parse(fs.readFileSync(path.join(odd.run, 'work', 'verdict.json'), 'utf8'));
  fs.writeFileSync(path.join(odd.run, 'work', 'verdict.json'), JSON.stringify({ ...vj, verdict: 'COMMENT', inputs_digest: inputs(odd.run) }));
  assert.match(reasonsOf(stage(odd.run, { root: odd.root, runCheck: ok })), /state\.json says APPROVE but work\/verdict\.json records COMMENT/);
});

test('stage: a COMMENT the findings do not give is refused; one a could-block Question gives passes', () => {
  const bare = runDir({ state: { verdict: 'COMMENT' } });
  assert.match(reasonsOf(stage(bare.run, { root: bare.root, runCheck: ok })), /the verdict is COMMENT, but recomputed against the run's PR context the findings give APPROVE/);
  const q = runDir({ state: { verdict: 'COMMENT' }, findings: [question()] });
  const r = stage(q.run, { root: q.root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('stage: the verdict is recomputed against the recheck\'s PR context, the newer read, which decides', () => {
  // The recheck reads a thread on the blocker's lines that the snapshot did
  // not hold: an already-raised open blocker gives COMMENT there.
  const t = thread({ id: 'T5', line: 12 }, { author: 'someone', url: 'https://example.test/t/5' });
  const { run, root } = runDir({ state: { verdict: 'REQUEST_CHANGES' }, findings: [blocker({ raised_in: 'https://example.test/t/5' })], recheck: { threads: { status: 'ok', items: [t] } } });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /the verdict is REQUEST_CHANGES, but recomputed against the recheck's PR context the findings give COMMENT/);
  assert.doesNotMatch(reasonsOf(r), /against the run's PR context/, 'the recheck, when there is one, is the context that decides');
});

test('stage: a post.md whose verdict line states another verdict is refused (parseVerdict, not a regex of its own)', () => {
  const { run, root } = runDir({ body: 'TL;DR: fine.\n\n**Verdict** — COMMENT, one question left.' });
  assert.match(reasonsOf(stage(run, { root, runCheck: ok })), /work\/post\.md states COMMENT on its \*\*Verdict\*\* line, but the run's verdict is APPROVE/);
  const same = runDir({ body: 'TL;DR: fine.\n\n**Verdict** — APPROVE.' });
  assert.equal(stage(same.run, { root: same.root, runCheck: ok }).ok, true);
});

test('send: findings changed after staging refuse the staged payload; a staged event that is not the run\'s verdict refuses', () => {
  const run = staged();
  fs.writeFileSync(path.join(run, 'work', 'findings.json'), JSON.stringify([blocker()]));
  const gh = fakeGh();
  const r = sendTo(run, { runGh: gh });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /the staged payload was built from other inputs \(findings\.json or the PR context changed since staging\); stage again/);
  assert.match(reasonsOf(r), /findings give REQUEST_CHANGES/);
  assert.equal(gh.calls.filter((c) => c.args.includes('--input')).length, 0, 'nothing posted');
  const edited = staged();
  const p = JSON.parse(fs.readFileSync(path.join(edited, 'work', 'post.payload.json'), 'utf8'));
  fs.writeFileSync(path.join(edited, 'work', 'post.payload.json'), JSON.stringify({ ...p, event: 'REQUEST_CHANGES' }));
  assert.match(reasonsOf(sendTo(edited, { runGh: fakeGh() })), /the staged payload carries REQUEST_CHANGES, but the run's verdict is APPROVE; stage again/);
});

// ---- 2. settlements by records (audit findings 4 and 5, post side)

const openThread = { threads: { status: 'ok', items: [thread()] } };

test('stage: a Settles line with no record is refused (extra line, and the objection stands)', () => {
  const { run, root } = runDir({ context: openThread, body: `TL;DR: fine.\n\nSettles @octo-reviewer: x` });
  const r = stage(run, { root, runCheck: ok });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /work\/post\.md carries a Settles line no settlement record supports: "Settles @octo-reviewer: x"/);
  assert.match(reasonsOf(r), /octo-reviewer's 1 open thread\(s\) stands; add a record to work\/settlements\.json/);
});

test('stage: a valid record with its generated line passes; the line missing, or a fabricated reference, refuses', () => {
  const good = runDir({ context: openThread, settlements: [record()], body: `TL;DR: fine.\n\n${LINE}` });
  const r = stage(good.run, { root: good.root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.match(r.payload.body, new RegExp(`\\n${LINE.replace(/[()]/g, '\\$&')}$`));
  const missing = runDir({ context: openThread, settlements: [record()] });
  assert.match(reasonsOf(stage(missing.run, { root: missing.root, runCheck: ok })), /work\/post\.md lacks the Settles line its settlement records generate: "Settles @octo-reviewer: the nil check landed \(abc1234\)"; run `post\.mjs <run> settles`/);
  const fake = runDir({ context: openThread, settlements: [record({ evidence: { kind: 'commit', ref: 'deadbee' } })], body: 'TL;DR: fine.\n\nSettles @octo-reviewer: the nil check landed (deadbee)' });
  const f = stage(fake.run, { root: fake.root, runCheck: ok });
  assert.equal(f.ok, false);
  assert.match(reasonsOf(f), /work\/settlements\.json record 0 \(octo-reviewer, https:\/\/example\.test\/t\/1\): deadbee is not one of the PR's commits/);
});

test('stage: a changes-requested needs the policy opt-in even with a valid record; opted in, it passes', () => {
  const rec = record({ objection_id: 'https://example.test/rv/1' });
  const body = `TL;DR: fine.\n\n${LINE}`;
  const held = runDir({ context: { reviews: { status: 'ok', items: [cr()] } }, settlements: [rec], body });
  assert.match(reasonsOf(stage(held.run, { root: held.root, runCheck: ok })), /octo-reviewer's changes-requested stands, and a Settles line does not approve over another person's changes-requested unless the review policy opts in/);
  const opted = runDir({ policy: OPT_IN, context: { reviews: { status: 'ok', items: [cr()] } }, settlements: [rec], body });
  const r = stage(opted.run, { root: opted.root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('stage: a render that drops the generated Settles line gets it back; one that invents a Settles line is refused', () => {
  const dropped = runDir({ policy: RENDER, context: openThread, settlements: [record()], body: `TL;DR: fine.\n\n${LINE}` });
  const p = stage(dropped.run, { root: dropped.root, runCheck: ok, runRender: () => ({ status: 0, stdout: 'Themed.' }) }).payload;
  assert.equal(p.body, `[bot] Themed.\n\n${LINE}`);
  const invented = runDir({ policy: RENDER, context: openThread, settlements: [record()], body: `TL;DR: fine.\n\n${LINE}` });
  const r = stage(invented.run, { root: invented.root, runCheck: ok, runRender: () => ({ status: 0, stdout: `Themed.\n\n${LINE}\nSettles @octo-cat: also fine` }) });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /the rendered body carries a Settles line no settlement record supports: "Settles @octo-cat: also fine"/);
});

test('send: records are checked against the live objections by objectionId; a removed record or an uncovered live thread refuses', () => {
  const over = { context: openThread, settlements: [record()], body: `TL;DR: fine.\n\n${LINE}` };
  const posts = sendTo(staged(over), { runGh: fakeGh({ threads: [liveThread()] }) });
  assert.equal(posts.ok, true, JSON.stringify(posts.reasons));
  // the thread resolved since staging: its record no longer has an objection, and that is fine
  const resolved = sendTo(staged(over), { runGh: fakeGh({ threads: [liveThread({ isResolved: true })] }) });
  assert.equal(resolved.ok, true, JSON.stringify(resolved.reasons));
  // a second live thread nobody settled
  const second = liveThread({ line: 12, comments: { nodes: [{ author: { login: 'octo-reviewer', __typename: 'User' }, url: 'https://example.test/t/2', createdAt: '2000-01-01T00:00:00Z' }] } });
  const r = sendTo(staged(over), { runGh: fakeGh({ threads: [liveThread(), second] }) });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /octo-reviewer's 1 open thread\(s\) stands; add a record to work\/settlements\.json/);
  // the record removed after staging: the staged body's line is now unsupported
  const run = staged(over);
  fs.writeFileSync(path.join(run, 'work', 'settlements.json'), '[]');
  const gone = sendTo(run, { runGh: fakeGh({ threads: [liveThread()] }) });
  assert.equal(gone.ok, false);
  assert.match(reasonsOf(gone), /the staged body carries a Settles line no settlement record supports/);
});

// ---- 3. reclassify at stage (audit finding 7)

test('stage: a thread opened on a finding\'s exact lines after the snapshot refuses the stage, naming it; a disposition lets it through', () => {
  const late = thread({ id: 'T9', line: 12 }, { author: 'octo-cat', url: 'https://example.test/t/9' });
  const base = { state: { verdict: 'REQUEST_CHANGES' }, findings: [blocker()], recheck: { threads: { status: 'ok', items: [late] } } };
  const r = stage(runDir(base).run, { root: runDir().root, runCheck: ok });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /"nil deref" \(svc\/a\.go:12\) would post, but a thread opened since the review sits on its lines: https:\/\/example\.test\/t\/9 by @octo-cat at svc\/a\.go:12; re-triage it/);
  // already raised there: never posted inline, verdict now COMMENT
  const raised = runDir({ ...base, state: { verdict: 'COMMENT' }, findings: [blocker({ raised_in: 'https://example.test/t/9' })] });
  const a = stage(raised.run, { root: raised.root, runCheck: ok });
  assert.equal(a.ok, true, JSON.stringify(a.reasons));
  assert.equal(a.payload.comments.length, 0, 'not posted again');
  // read, and it raises a different point: posted
  const differs = runDir({ ...base, findings: [blocker({ raised_in: false, not_raised_in: ['https://example.test/t/9'] })] });
  const b = stage(differs.run, { root: differs.root, runCheck: ok });
  assert.equal(b.ok, true, JSON.stringify(b.reasons));
  assert.equal(b.payload.comments.length, 1);
  // raised_in: false from triage alone does not cover a thread triage never saw
  const stale = runDir({ ...base, findings: [blocker({ raised_in: false })] });
  assert.match(reasonsOf(stage(stale.run, { root: stale.root, runCheck: ok })), /would post, but a thread opened since the review/);
});

// ---- 4. follow-up (audit finding 13)

function followupDir({ verdict = 'COMMENT', escalates } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-postc-fu-'));
  const run = path.join(base, 'run');
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.mkdirSync(path.join(run, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ repo: 'owner/repo', pr: 1, head: HEAD, phase: 'rendered', verdict, ...(escalates === undefined ? {} : { escalates }), mode: 'followup', viewer: 'me', posted: null, since: '2000-01-01T00:00:00Z' }));
  fs.writeFileSync(path.join(run, 'evidence', 'followup.json'), JSON.stringify({ same_head: true, author: 'someone', viewer: 'me', since: '2000-01-01T00:00:00Z' }));
  fs.writeFileSync(path.join(run, 'work', 'post.md'), 'Thanks, that settles it.');
  const root = path.join(base, 'hud');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'review-policy.md'), POLICY);
  return { run, root };
}
const checked = (verdict, ok_ = true) => () => ({ ok: ok_, lines: [], verdict, escalates: verdict === 'FULL REVIEW' });

test('stage: a follow-up whose draft now escalates, or whose verdict changed since finish, is refused', () => {
  const esc = followupDir();
  const r = stage(esc.run, { root: esc.root, runCheck: checked('FULL REVIEW') });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /the follow-up escalates to a full review/);
  const moved = followupDir();
  assert.match(reasonsOf(stage(moved.run, { root: moved.root, runCheck: checked('APPROVE') })), /the follow-up draft now gives APPROVE, but finish recorded COMMENT; run followup\.mjs finish again/);
  const flagged = followupDir({ escalates: true });
  assert.match(reasonsOf(stage(flagged.run, { root: flagged.root, runCheck: checked('COMMENT') })), /the follow-up escalates to a full review/);
  const fine = followupDir();
  assert.equal(stage(fine.run, { root: fine.root, runCheck: checked('COMMENT') }).ok, true);
});

test('send: a follow-up is checked again: FULL REVIEW, or a verdict other than the recorded one, is never posted', () => {
  const { run, root } = followupDir();
  const r = stage(run, { root, runCheck: checked('COMMENT') });
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify(r.payload));
  const gh = fakeGh({ post: { html_url: 'https://example.test/r/2', state: 'COMMENTED' } });
  const s = send(run, HEAD, { root, runGh: gh, record: () => {}, checkFollowup: checked('FULL REVIEW') });
  assert.equal(s.ok, false);
  assert.match(reasonsOf(s), /the follow-up escalates to a full review/);
  assert.equal(gh.calls.length, 0, 'refused before GitHub is asked');
  assert.match(reasonsOf(send(run, HEAD, { root, runGh: gh, record: () => {}, checkFollowup: checked('APPROVE') })), /the follow-up draft now gives APPROVE, but finish recorded COMMENT/);
  assert.equal(send(run, HEAD, { root, runGh: gh, record: () => {}, checkFollowup: checked('COMMENT') }).ok, true);
});

// ---- 5. logins (audit finding 15)

const activity = (author) => ({ activity: [{ kind: 'review', author, at: '2026-01-02T00:00:00Z', text: 'looks off' }] });

test('stage: @annette does not acknowledge ann; any case of the login does', () => {
  const longer = runDir({ fresh: activity('ann'), body: 'TL;DR: fine. @annette asked about it.' });
  assert.match(reasonsOf(stage(longer.run, { root: longer.root, runCheck: ok })), /ann posted 1 item\(s\) since the review, and work\/post\.md does not name them/);
  const cased = runDir({ fresh: activity('ann'), body: 'TL;DR: fine. Ann asked; it does not block.' });
  assert.equal(stage(cased.run, { root: cased.root, runCheck: ok }).ok, true);
});

test('stage: a render that drops a required author is refused', () => {
  const { run, root } = runDir({ policy: RENDER, fresh: activity('ann'), body: 'TL;DR: fine. @ann asked; it does not block.' });
  const r = stage(run, { root, runCheck: ok, runRender: () => ({ status: 0, stdout: 'Themed: fine.' }) });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /the rendered body does not name ann, who posted since the review/);
});

test('send: a reviewer since the snapshot is matched by login, bounded: annette does not name ann', () => {
  const run = staged({ fresh: { since: '2026-01-01T00:00:00Z' }, body: 'TL;DR: fine. annette approved too.' });
  const reviews = [{ author: { login: 'ann' }, submittedAt: '2026-01-02T00:00:00Z' }];
  assert.match(reasonsOf(sendTo(run, { runGh: fakeGh({ reviews }) })), /ann reviewed since the review, and the staged body does not name them/);
});

test('send: the staged new activity must still be named in the staged body', () => {
  const run = staged({ fresh: activity('ann'), body: 'TL;DR: fine. ann asked; it does not block.' });
  const p = JSON.parse(fs.readFileSync(path.join(run, 'work', 'post.payload.json'), 'utf8'));
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify({ ...p, body: '[bot] TL;DR: fine.' }));
  assert.match(reasonsOf(sendTo(run, { runGh: fakeGh() })), /the staged body does not name ann, who posted since the review; stage again/);
});

// ---- 6. the failed-check policy at send (audit finding 3)

const failingFresh = { verdict_cap: 'COMMENT', checks: { status: 'RAN', failing: ['ci / e2e'], pending: [] } };
const failingRollup = [{ __typename: 'CheckRun', name: 'ci / e2e', status: 'COMPLETED', conclusion: 'FAILURE' }];

test('send: approval staged over failing CI with auto-merge off; the policy changed to cap: send does not approve', () => {
  const run = staged({ policy: IF_AUTO, fresh: failingFresh });
  fs.writeFileSync(path.join(rootOf.get(run), 'review-policy.md'), POLICY);
  const gh = fakeGh({ statusCheckRollup: failingRollup });
  const r = sendTo(run, { runGh: gh });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /the failed-check policy as it is now \(failed_checks: cap\) gives COMMENT, but APPROVE was staged; stage again/);
  assert.equal(gh.calls.filter((c) => c.args.includes('--input')).length, 0);
  const still = staged({ policy: IF_AUTO, fresh: failingFresh });
  assert.equal(sendTo(still, { runGh: fakeGh({ statusCheckRollup: failingRollup }) }).ok, true);
});

// ---- 7. a COMMENT made from an approval says so (audit finding 5)

test('stage: a failed-check cap leads the body with a note that the approval was withheld', () => {
  const { run, root } = runDir({ fresh: failingFresh });
  const p = stage(run, { root, runCheck: ok }).payload;
  assert.equal(p.event, 'COMMENT');
  assert.match(p.body, /^\[bot\] \*\*Approval withheld: a check failed at this commit\*\* \(posted as a comment\)\.\n\nTL;DR: fine\./);
});

test('stage: a settled follow-up (APPROVE) leads its comment with a note that the approval was withheld', () => {
  const { run, root } = followupDir({ verdict: 'APPROVE' });
  const p = stage(run, { root, runCheck: checked('APPROVE') }).payload;
  assert.equal(p.event, 'COMMENT');
  assert.match(p.body, /^\[bot\] \*\*Approval withheld: a follow-up never approves\*\* \(posted as a comment\)\.\n\nThanks/);
});

// ---- 8. the public-content gate (audit finding 6)

test('stage: a reviewer-only title, a claim id, a ledger row or an internal heading in any public body is refused', () => {
  const ro = finding({ title: 'merge after octo-cat/other#7', audience: 'reviewer', file_line: 'svc/a.go:40' });
  const cases = [
    [{ findings: [ro], body: 'TL;DR: fine. Note: merge after octo-cat/other#7.' }, /work\/post\.md names the reviewer-only finding "merge after octo-cat\/other#7"/],
    [{ body: 'TL;DR: fine, per c2.' }, /work\/post\.md cites claim id c2/],
    [{ body: 'TL;DR: fine. Turned on ledger row 1.' }, /work\/post\.md cites the ledger \(row 1\)/],
    [{ body: 'TL;DR: fine.\n\n**For you only**\n- nothing' }, /work\/post\.md carries the internal heading "For you only"/],
    [{ findings: [finding()], comments: { 'rename it': 'see claim c1' } }, /the inline comment on svc\/a\.go:11 cites claim id c1/],
  ];
  for (const [over, why] of cases) {
    const { run, root } = runDir(over);
    const r = stage(run, { root, runCheck: ok });
    assert.equal(r.ok, false, String(why));
    assert.match(reasonsOf(r), why);
  }
  const clean = runDir({ body: 'TL;DR: fine. abc1234 is the fix; c10k is a load target.' });
  const r = stage(clean.run, { root: clean.root, runCheck: ok });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('stage: renderer output is held to the same gate', () => {
  const { run, root } = runDir({ policy: RENDER });
  const r = stage(run, { root, runCheck: ok, runRender: () => ({ status: 0, stdout: 'Themed.\n\n## Decision ledger\n| 1 | ... |' }) });
  assert.equal(r.ok, false);
  assert.match(reasonsOf(r), /the rendered body carries the internal heading "Decision ledger"/);
});

test('send: a staged body edited to carry a claim id is refused', () => {
  const run = staged();
  const p = JSON.parse(fs.readFileSync(path.join(run, 'work', 'post.payload.json'), 'utf8'));
  fs.writeFileSync(path.join(run, 'work', 'post.payload.json'), JSON.stringify({ ...p, body: `${p.body} (c3)` }));
  assert.match(reasonsOf(sendTo(run, { runGh: fakeGh() })), /the staged body cites claim id c3/);
});

// ---- the settles verb: Settles lines are generated output

test('post.mjs <run> settles prints the lines the records generate, and names a bad record', () => {
  const { run, root } = runDir({ context: openThread, settlements: [record()] });
  const r = spawnSync('node', [path.join(here, '..', 'scripts', 'post.mjs'), run, 'settles'], { encoding: 'utf8', env: { ...process.env, HUD_ROOT: root } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${LINE}\n`);
  const bad = runDir({ context: openThread, settlements: [record({ objection_id: 'https://example.test/t/404' })] });
  const b = spawnSync('node', [path.join(here, '..', 'scripts', 'post.mjs'), bad.run, 'settles'], { encoding: 'utf8', env: { ...process.env, HUD_ROOT: bad.root } });
  assert.equal(b.status, 1);
  assert.match(b.stderr, /record 0 \(octo-reviewer, https:\/\/example\.test\/t\/404\): no standing objection/);
});
