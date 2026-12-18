import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'scripts', 'prior-context.mjs');
const run = (dir, op) => spawnSync(process.execPath, [script, dir, op], { encoding: 'utf8' });

// A PR folder (prs/PR-1) with raw/ as the run directory.
const prFolder = () => {
  const pr = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-'));
  const raw = path.join(pr, 'raw');
  fs.mkdirSync(raw);
  return { pr, raw };
};

// Pack an ended run the way state.mjs does: work/ inside a runs/<stamp>.tar.gz,
// one history line naming it.
// `context` is the run's evidence/pr/context.json, which the posted
// classification is computed against; `state` its state.json.
const archive = (raw, { findings, post, head = 'abc1234', posted = null, context = { threads: { items: [] }, reviews: { items: [] } }, state, postedKey = true }) => {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-'));
  fs.mkdirSync(path.join(stage, 'work'));
  fs.writeFileSync(path.join(stage, 'work', 'findings.json'), JSON.stringify(findings));
  fs.writeFileSync(path.join(stage, 'work', 'summary.md'), '**Verdict** APPROVE\n');
  if (post) fs.writeFileSync(path.join(stage, 'work', 'post.md'), post);
  const members = ['work'];
  if (context) {
    fs.mkdirSync(path.join(stage, 'evidence', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'evidence', 'pr', 'context.json'), JSON.stringify(context));
    members.push('evidence');
  }
  if (state) { fs.writeFileSync(path.join(stage, 'state.json'), JSON.stringify(state)); members.push('state.json'); }
  fs.mkdirSync(path.join(raw, 'runs'), { recursive: true });
  const name = 'runs/2026-11-24T00-00-00-000Z.tar.gz';
  const r = spawnSync('tar', ['-czf', path.join(raw, name), '-C', stage, ...members]);
  assert.equal(r.status, 0);
  const line = { archive: name, mode: 'deep', verdict: 'APPROVE', head, ...(postedKey ? { posted } : {}) };
  fs.appendFileSync(path.join(raw, 'runs', 'history.jsonl'), `${JSON.stringify(line)}\n`);
};

test('head: empty with no history, the last line\'s head otherwise', () => {
  const { raw } = prFolder();
  assert.equal(run(raw, 'head').stdout, '');
  archive(raw, { findings: [], head: 'old0000' });
  archive(raw, { findings: [], head: 'new1111' });
  assert.equal(run(raw, 'head').stdout, 'new1111\n');
});

test('write: a posted run gives prior-finding lines marked posted, and copies post.md and meta', () => {
  const { raw } = prFolder();
  const posted = { url: 'https://example/pull/1#r1', state: 'APPROVED' };
  archive(raw, {
    findings: [{ tag: 'Non-blocking', title: 'cap is per token\nmore', file_line: 'a.md:3' }, { tag: 'Question', title: 'sign-off?', file_line: 'b.md:9' }],
    post: '🤖 body\n',
    posted,
  });
  const r = run(raw, 'write');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout,
    '- prior finding [Non-blocking] a.md:3 — cap is per token (posted)\n'
    + '- prior finding [Question] b.md:9 — sign-off? (posted)\n');
  const prior = path.join(raw, 'evidence', 'prior');
  assert.equal(fs.readFileSync(path.join(prior, 'post.md'), 'utf8'), '🤖 body\n');
  const meta = JSON.parse(fs.readFileSync(path.join(prior, 'meta.json'), 'utf8'));
  assert.deepEqual(meta.posted, posted);
  assert.equal(meta.findings, 2);
});

test('write: an unposted run marks its findings not posted and writes no post.md', () => {
  const { raw } = prFolder();
  archive(raw, { findings: [{ tag: 'Non-blocking', title: 't', file_line: 'x.go:1' }] });
  assert.match(run(raw, 'write').stdout, /\(not posted\)\n$/);
  assert.equal(fs.existsSync(path.join(raw, 'evidence', 'prior', 'post.md')), false);
});

test('write: an unposted rendered run with post.md yields no posted findings', () => {
  // post.md is rendered before anything is sent: its presence in the archive
  // proves nothing about what the author saw.
  const { raw } = prFolder();
  archive(raw, {
    findings: [{ tag: 'Blocking', title: 'drops the error', file_line: 'x.go:4' }],
    post: '🤖 never sent\n',
    state: { phase: 'rendered', posted: null },
  });
  const r = run(raw, 'write');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /\(posted\)/);
  assert.match(r.stdout, /drops the error \(not posted\)\n$/);
  assert.equal(fs.existsSync(path.join(raw, 'evidence', 'prior', 'post.md')), false, 'an unsent post.md is not what the author was answering');
});

test('write: a published run marks only its public findings posted', () => {
  const { raw } = prFolder();
  archive(raw, {
    findings: [
      { tag: 'Blocking', title: 'public one', file_line: 'a.go:3' },
      { tag: 'Non-blocking', title: 'merge order', file_line: 'b.go:1', audience: 'reviewer' },
      { tag: 'Non-blocking', title: 'someone else raised it', file_line: 'c.go:7' },
    ],
    post: '🤖 body\n',
    posted: { url: 'https://example/pull/1#pullrequestreview-5', state: 'COMMENTED' },
    context: { pr: { author: 'dev' }, threads: { items: [{ path: 'c.go', line: 7, state: 'unresolved', comments: [{ url: 'https://example/t1', author: 'peer', body: 'hm' }] }] }, reviews: { items: [] } },
  });
  const r = run(raw, 'write');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('- prior finding')).join('\n'),
    '- prior finding [Blocking] a.go:3 — public one (posted)\n'
    + '- prior finding [Non-blocking] b.go:1 — merge order (not posted)\n'
    + '- prior finding [Non-blocking] c.go:7 — someone else raised it (not posted)');
  const meta = JSON.parse(fs.readFileSync(path.join(raw, 'evidence', 'prior', 'meta.json'), 'utf8'));
  assert.deepEqual(meta.publication.findings.map((f) => f.status), ['posted', 'not posted', 'not posted']);
});

test('write: a posted record with no classification in the archive is unknown, never posted', () => {
  const { raw } = prFolder();
  archive(raw, {
    findings: [{ tag: 'Blocking', title: 'b', file_line: 'a.go:1' }, { tag: 'Question', title: 'q', file_line: 'a.go:2', audience: 'reviewer' }],
    post: '🤖 body\n',
    posted: { url: 'https://example/pull/1#pullrequestreview-5', state: 'COMMENTED' },
    context: null,
  });
  const out = run(raw, 'write').stdout;
  assert.match(out, /a\.go:1 — b \(publication unknown\)/);
  assert.match(out, /a\.go:2 — q \(not posted\)/, 'a reviewer-only finding is never public, context or not');
});

test('write: a history line from before posts were recorded is unknown', () => {
  const { raw } = prFolder();
  archive(raw, { findings: [{ tag: 'Blocking', title: 'b', file_line: 'a.go:1' }], post: 'x', postedKey: false });
  assert.match(run(raw, 'write').stdout, /\(publication unknown\)\n$/);
});

test('write: legacy artifacts become rows; review.md counts as legacy only before any history', () => {
  const { pr, raw } = prFolder();
  fs.writeFileSync(path.join(pr, 'structural-review.md'), '# old\n');
  fs.writeFileSync(path.join(pr, 'review.md'), '# hand review\n');
  const before = run(raw, 'write').stdout;
  assert.match(before, /legacy\/structural-review\.md/);
  assert.match(before, /legacy\/review\.md/);
  assert.ok(fs.existsSync(path.join(raw, 'evidence', 'prior', 'legacy', 'review.md')));

  fs.rmSync(path.join(raw, 'evidence'), { recursive: true });
  archive(raw, { findings: [] });
  const after = run(raw, 'write').stdout;
  assert.match(after, /legacy\/structural-review\.md/);
  assert.doesNotMatch(after, /legacy\/review\.md/, 'once /review has run here, review.md is its own note');
});

test('write: nothing earlier leaves no evidence/prior and prints nothing', () => {
  const { raw } = prFolder();
  const r = run(raw, 'write');
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(path.join(raw, 'evidence', 'prior')), false);
});

test('write: a re-review lists open threads, threads resolved since, and newer reviews only', () => {
  const { raw } = prFolder();
  archive(raw, { findings: [] });
  // archive() records no ended time; give the history line one.
  const hf = path.join(raw, 'runs', 'history.jsonl');
  fs.writeFileSync(hf, fs.readFileSync(hf, 'utf8').replace('"mode"', '"ended":"2026-11-24T05:00:00Z","mode"'));
  fs.mkdirSync(path.join(raw, 'evidence', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(raw, 'evidence', 'pr', 'context.json'), JSON.stringify({
    threads: { items: [
      { path: 'a.go', line: 1, state: 'unresolved', resolved: false, comments: [{ at: '2026-11-20T00:00:00Z', body: 'still open' }] },
      { path: 'b.go', line: 2, state: 'resolved', resolved: true, comments: [{ at: '2026-11-20T00:00:00Z', body: 'moved it' }, { at: '2026-11-24T06:00:00Z', body: 'done' }] },
      { path: 'c.go', line: 3, state: 'resolved', resolved: true, comments: [{ at: '2026-11-20T00:00:00Z', body: 'old and settled' }] },
    ] },
    reviews: { items: [
      { kind: 'review', author: 'old', state: 'COMMENTED', at: '2026-11-20T00:00:00Z', body: 'settled last round' },
      { kind: 'review', author: 'new', state: 'APPROVED', at: '2026-11-24T07:00:00Z', body: 'lgtm\nmore' },
      { kind: 'review', author: 'wrap', state: 'COMMENTED', at: '2026-11-24T07:00:00Z', body: '' },
    ] },
  }));
  assert.equal(run(raw, 'write').stdout,
    '- thread a.go:1 — still open\n'
    + '- thread b.go:2 (resolved since the last review) — moved it\n'
    + '- review by new (APPROVED) — lgtm\n');
});

// ---- reuse: the same head as an ended run is not reviewed again

const runArgs = (dir, ...a) => spawnSync(process.execPath, [script, dir, ...a], { encoding: 'utf8' });
const withState = (raw, over) => fs.writeFileSync(path.join(raw, 'state.json'), JSON.stringify({ repo: 'o/r', pr: 1, head: 'h1', phase: 'rendered', ended: '2026-11-24T00:00:00Z', verdict: 'APPROVE', mode: 'default', posted: null, ...over }));

test('reuse: an ended, rendered run at the live head is reused, with its verdict', () => {
  const { raw } = prFolder();
  withState(raw, {});
  const r = runArgs(raw, 'reuse', 'h1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^reuse: APPROVE at h1/);
});

test('reuse: refused for another head, an unfinished, abandoned, fast or preliminary run, or no run', () => {
  const cases = [[{}, 'h2'], [{ ended: null }, 'h1'], [{ phase: 'abandoned' }, 'h1'], [{ mode: 'fast' }, 'h1'], [{ verdict: 'PRELIMINARY' }, 'h1']];
  for (const [over, head] of cases) {
    const { raw } = prFolder();
    withState(raw, over);
    const r = runArgs(raw, 'reuse', head);
    assert.equal(r.status, 1, `${JSON.stringify(over)} ${head}: ${r.stdout}`);
    assert.match(r.stdout, /^no reuse: /);
  }
  const { raw } = prFolder();
  assert.equal(runArgs(raw, 'reuse', 'h1').status, 1);
});

// --fresh is the operator's (or a HUD loop's) "run it again anyway": the same
// head is not a reason to stop. It overrides alone and beside --engage; --deep
// overrides too, as SKILL.md has always said. The reason names what overrode.
test('reuse: --fresh or --deep forces a full run at the same head, saying why', () => {
  for (const flags of [['--fresh'], ['--engage', '--fresh'], ['--fresh', '--engage', '--deep'], ['--deep']]) {
    const { raw } = prFolder();
    withState(raw, { posted: { url: 'https://example/pull/1#r', state: 'COMMENTED' } });
    const r = runArgs(raw, 'reuse', 'h1', ...flags);
    assert.equal(r.status, 1, `${flags.join(' ')}: ${r.stdout}`);
    const why = flags.includes('--fresh') ? '--fresh' : '--deep';
    assert.equal(r.stdout, `no reuse: ${why} forces a full run; the run here already covers h1 (APPROVE)\n`);
  }
});

test('reuse: --engage alone does not override the same head', () => {
  const { raw } = prFolder();
  withState(raw, {});
  const r = runArgs(raw, 'reuse', 'h1', '--engage');
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^reuse: APPROVE at h1/);
});

test('reuse: an unknown flag is refused, not ignored', () => {
  const { raw } = prFolder();
  withState(raw, {});
  const r = runArgs(raw, 'reuse', 'h1', '--frsh');
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /unknown flag --frsh/);
});

// ---- plan: prior-only or a full re-review

const blocking = { tag: 'Blocking', title: 'leaks the count', file_line: 'a.go:10' };
const POSTED = { url: 'https://example/pull/1#pullrequestreview-9', state: 'CHANGES_REQUESTED' };
// A re-review's run dir once evidence has run: the last run archived, its
// posted review on GitHub at the old head, someone else's approval at the new.
const planFixture = ({ findings = [blocking], posted = POSTED, reviews, since = '## commits since the last review (old..new)\nabc fix\n', sinceStatus = 'RAN', sinceMeta = { truncated: false, limit: 3000 } } = {}) => {
  const { raw } = prFolder();
  archive(raw, { findings, post: '🤖 blocked\n', head: 'old0000', posted });
  withState(raw, { head: 'new1111', ended: null, phase: 'pending', viewer: 'me' });
  const ev = path.join(raw, 'evidence');
  fs.mkdirSync(path.join(ev, 'pr'), { recursive: true });
  fs.mkdirSync(path.join(ev, 'probes', 'core'), { recursive: true });
  fs.writeFileSync(path.join(ev, 'target.json'), JSON.stringify({ head: 'new1111' }));
  fs.writeFileSync(path.join(ev, 'probes', 'core', 'since-last-review.out'), since);
  if (sinceMeta) fs.writeFileSync(path.join(ev, 'probes', 'core', 'since-last-review.meta.json'), JSON.stringify(sinceMeta));
  fs.writeFileSync(path.join(ev, 'manifest.json'), JSON.stringify({ probes: [{ name: 'core/since-last-review', status: sinceStatus }] }));
  fs.writeFileSync(path.join(ev, 'pr', 'context.json'), JSON.stringify({ pr: { author: 'dev' }, reviews: { items: reviews ?? [
    { kind: 'review', author: 'me', state: 'CHANGES_REQUESTED', at: '2026-11-24T01:00:00Z', url: POSTED.url, commit: 'old0000', body: 'blocked', is_bot: false },
    { kind: 'review', author: 'peer', state: 'APPROVED', at: '2026-11-25T01:00:00Z', url: 'https://example/r2', commit: 'new1111', body: '', is_bot: false },
  ] }, threads: { items: [] } }));
  return raw;
};
const plan = (raw) => runArgs(raw, 'plan').stdout.trim();

test('plan: prior-only when the posted blocking review stands at an older head and someone else approved this one', () => {
  assert.match(plan(planFixture()), /^prior-only: /);
});

test('plan: a full re-review whenever any condition fails, saying which', () => {
  const later = (r) => [{ kind: 'review', author: 'me', state: 'COMMENTED', at: '2026-11-26T00:00:00Z', url: 'https://example/r3', commit: 'new1111', body: 'x', is_bot: false }, ...r];
  const base = planFixture();
  const ctx = JSON.parse(fs.readFileSync(path.join(base, 'evidence', 'pr', 'context.json'), 'utf8')).reviews.items;
  const cases = [
    [{ posted: null }, /not posted/],
    [{ findings: [{ ...blocking, tag: 'Question' }] }, /no Blocking finding/],
    [{ reviews: later(ctx) }, /latest review .* is not the one this run posted/],
    [{ reviews: [{ ...ctx[0], commit: 'zzz9999' }, ctx[1]] }, /was made at zzz9999, not/],
    [{ reviews: [ctx[0], { ...ctx[1], commit: 'old0000' }] }, /nobody else approved/],
    [{ reviews: [ctx[0], { ...ctx[1], author: 'dev' }] }, /nobody else approved/],
    [{ reviews: [ctx[0], { ...ctx[1], is_bot: true }] }, /nobody else approved/],
    [{ sinceStatus: 'UNAVAILABLE' }, /since-last-review is UNAVAILABLE/],
    [{ since: '## history rewritten: x\n' }, /history was rewritten/],
    [{ since: 'none: the head has not moved since the last review\n' }, /head has not moved/],
    [{ sinceMeta: { truncated: true, limit: 3000 } }, /truncated at its 3000-line limit/],
    [{ sinceMeta: null }, /records no truncation flag/],
  ];
  for (const [over, want] of cases) {
    const got = plan(planFixture(over));
    assert.match(got, /^full: /, `${JSON.stringify(over).slice(0, 80)} -> ${got}`);
    assert.match(got, want, got);
  }
});

test('plan: a long delta is not truncated unless the probe says so', () => {
  // The ancestor branch of since-last-review is never cut; only the probe
  // knows whether it cut its output, so the plan reads its flag.
  const raw = planFixture({ since: `## commits since the last review (old..new)\n${'x\n'.repeat(3500)}` });
  assert.match(plan(raw), /^prior-only: /);
});

test('plan: APPROVED then CHANGES_REQUESTED at the same head is no prior-only', () => {
  const base = planFixture();
  const ctx = JSON.parse(fs.readFileSync(path.join(base, 'evidence', 'pr', 'context.json'), 'utf8')).reviews.items;
  const later = { ...ctx[1], state: 'CHANGES_REQUESTED', at: '2026-11-25T02:00:00Z', url: 'https://example/r4' };
  const got = plan(planFixture({ reviews: [...ctx, later] }));
  assert.match(got, /^full: /, got);
  assert.match(got, /peer.*CHANGES_REQUESTED/, got);
});

test('plan: a COMMENTED review after an approval leaves the approval standing', () => {
  const base = planFixture();
  const ctx = JSON.parse(fs.readFileSync(path.join(base, 'evidence', 'pr', 'context.json'), 'utf8')).reviews.items;
  const note = { ...ctx[1], state: 'COMMENTED', at: '2026-11-25T02:00:00Z', url: 'https://example/r5', body: 'nit' };
  assert.match(plan(planFixture({ reviews: [...ctx, note] })), /^prior-only: /);
});

test('plan: an approval from a bot login is ignored even when is_bot is false', () => {
  const base = planFixture();
  const ctx = JSON.parse(fs.readFileSync(path.join(base, 'evidence', 'pr', 'context.json'), 'utf8')).reviews.items;
  const got = plan(planFixture({ reviews: [ctx[0], { ...ctx[1], author: 'helper[bot]' }] }));
  assert.match(got, /^full: nobody else approved/, got);
});

test('plan --json: the plan comes back as data with each reviewer\'s latest position', () => {
  const base = planFixture();
  const ctx = JSON.parse(fs.readFileSync(path.join(base, 'evidence', 'pr', 'context.json'), 'utf8')).reviews.items;
  const raw = planFixture({ reviews: [...ctx, { ...ctx[1], author: 'helper[bot]', state: 'CHANGES_REQUESTED' }] });
  const r = runArgs(raw, 'plan', '--json');
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.plan, 'prior-only');
  assert.match(doc.reason, /peer approved new1111/);
  assert.deepEqual(doc.standing, { me: 'CHANGES_REQUESTED', peer: 'APPROVED' });
});

test('planPrior: importable, same answer as the CLI', async () => {
  const { planPrior } = await import('../scripts/prior-context.mjs');
  const got = planPrior(planFixture({ posted: null }));
  assert.equal(got.plan, 'full');
  assert.match(got.reason, /not posted/);
  assert.deepEqual(Object.keys(got).sort(), ['plan', 'reason', 'standing']);
});
