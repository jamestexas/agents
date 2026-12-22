// check.mjs reconciliation gates: what the model wrote is checked against
// what the scripts generated or recorded — candidates.md against triage.md
// and findings.json, every finding's rows and claims, recordings and probes
// behind RAN claims, the light and fast pass-throughs, the required-question
// manifest, and refutations. Fixtures are copies of fixtures/good.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { buildPassthrough } from '../scripts/passthrough.mjs';
import { reviewRefutations } from '../scripts/runstate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const check = path.join(here, '..', 'scripts', 'check.mjs');
const stateMjs = path.join(here, '..', 'scripts', 'state.mjs');
const good = () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-rec-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  return dir;
};
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const get = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const runCheck = (dir) => spawnSync('node', [check, dir], { encoding: 'utf8' });
const lines = (r, gate) => r.stdout.split('\n').filter((l) => l.startsWith(`${gate}:`));
const triage = (rows, { n = rows.length, footer } = {}) => [
  `## Triage — ${n} candidates in, ${n} dispositions out`, '',
  '| # | Candidate (one line) | Disposition | Evidence / reason |', '|---|---|---|---|', ...rows, '',
  footer ?? '**Confirmed: 1. Dropped: 2. Already raised: 0. Already addressed: 0. Revised: 0.**', ''].join('\n');
const R1 = '| 1 | parse before signature check | confirmed | `handler.go:88` vs `:104` |';
const R2 = '| 2 | helper could be generic | dropped | fails MATTERS |';
const R3 = '| 3 | naming inconsistent | dropped | status quo at `other.go:40` |';
const sha = (t) => createHash('sha256').update(t).digest('hex');

// ---- triage reconciles with candidates.md and findings.json (finding 10)

test('triage: three real candidates and a self-consistent two-row triage fails, naming the one left out', () => {
  const dir = good();
  put(dir, 'work/triage.md', triage([R1, R2], { footer: '**Confirmed: 1. Dropped: 1. Already raised: 0. Already addressed: 0. Revised: 0.**' }));
  const r = runCheck(dir);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^triage: header says 2 in, but work\/candidates\.md has 3 candidate\(s\)$/m);
  assert.match(r.stdout, /^triage: candidate #3 \(row 3: naming inconsistent\) has no disposition$/m);
});

test('triage: a candidate dispositioned twice, an out-of-range #, or a disposition outside the five fails', () => {
  const dir = good();
  put(dir, 'work/triage.md', triage([R1, R2, R2.replace('| 2 |', '| 2 |')]));
  assert.match(runCheck(dir).stdout, /^triage: candidate #2 has 2 dispositions; each candidate gets exactly one$/m);
  put(dir, 'work/triage.md', triage([R1, R2, R3.replace('| 3 |', '| 4 |')]));
  assert.match(runCheck(dir).stdout, /^triage: row #4 is not a candidate; work\/candidates\.md has 3$/m);
  put(dir, 'work/triage.md', triage([R1, R2, R3.replace('dropped', 'maybe later')]));
  assert.match(runCheck(dir).stdout, /^triage: candidate #3 has disposition "maybe later", not one of confirmed, dropped, already-raised, already-addressed, revised, question$/m);
});

test('triage: the counted footer must equal the table', () => {
  const dir = good();
  put(dir, 'work/triage.md', triage([R1, R2, R3], { footer: '**Confirmed: 2. Dropped: 1. Already raised: 0. Already addressed: 0. Revised: 0.**' }));
  assert.match(runCheck(dir).stdout, /^triage: footer says Confirmed 2, Dropped 1, Already raised 0, Already addressed 0, Revised 0; the table has 1, 2, 0, 0, 0$/m);
  put(dir, 'work/triage.md', triage([R1, R2, R3], { footer: '' }));
  assert.match(runCheck(dir).stdout, /^triage: the counted footer "\*\*Confirmed: N\. Dropped: N\. \.\.\.\*\*" is missing$/m);
});

test('triage: a confirmed candidate with no finding, and a finding with no confirmed candidate, each fail', () => {
  const dir = good();
  put(dir, 'work/triage.md', triage([R1, R2.replace('dropped', 'confirmed'), R3], { footer: '**Confirmed: 2. Dropped: 1. Already raised: 0. Already addressed: 0. Revised: 0.**' }));
  assert.match(runCheck(dir).stdout, /^triage: candidate #2 \(row 3\) is confirmed, but no finding in findings\.json cites row 3$/m);
  const d2 = good();
  const fs2 = JSON.parse(get(d2, 'work/findings.json'));
  put(d2, 'work/findings.json', JSON.stringify([...fs2, { tag: 'Non-blocking', title: 'stray', file_line: 'x.go:1', blast: 'b', rows: [3], claims: ['c1'] }]));
  assert.match(runCheck(d2).stdout, /^triage: finding "stray" rests on no candidate triage confirmed, revised or already-raised \(rows 3\)$/m);
});

test('triage: the good fixture reconciles', () => {
  const r = runCheck(good());
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^triage: 3 in, 3 out — ok$/m);
});

// ---- every finding cites real rows and claims; unsupported ones are Questions (finding 12)

const withFindings = (findings, claimsExtra = []) => {
  const dir = good();
  put(dir, 'work/findings.json', JSON.stringify(findings));
  if (claimsExtra.length) fs.appendFileSync(path.join(dir, 'work', 'claims.jsonl'), claimsExtra.map((c) => JSON.stringify(c)).join('\n') + '\n');
  return dir;
};
const B = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'good', 'work', 'findings.json'), 'utf8'))[0];
const nb = (over) => ({ tag: 'Non-blocking', title: 'retry unbounded', file_line: 'h.go:3', blast: 'b', rows: [1], claims: ['c1'], ...over });

test('findings: a Non-blocking finding on ASSUMED claims only, an unknown claim, no or unknown row each fail', () => {
  const r = runCheck(withFindings([B, nb({ claims: ['c3'] })]));
  assert.match(r.stdout, /^findings: "retry unbounded" rests only on ASSUMED claim c3; it is a Question$/m);
  assert.match(runCheck(withFindings([B, nb({ claims: ['c99'] })])).stdout, /^findings: "retry unbounded" cites unknown claim c99$/m);
  assert.match(runCheck(withFindings([B, nb({ rows: [] })])).stdout, /^findings: "retry unbounded" cites no ledger row$/m);
  assert.match(runCheck(withFindings([B, nb({ rows: [9] })])).stdout, /^findings: "retry unbounded" cites unknown ledger row 9$/m);
  assert.match(runCheck(withFindings([B, nb({ claims: [] })])).stdout, /^findings: "retry unbounded" cites no claim$/m);
});

test('findings: a Non-blocking finding about behavior that was read, not run, is a Question; tagged Question it passes', () => {
  const claim = { id: 'c4', class: 'READ', kind: 'behavior', text: 'loop never exits', source: 'git/diff.patch hunk 1', row: 1 };
  const r = runCheck(withFindings([B, nb({ claims: ['c4'] })], [claim]));
  assert.match(r.stdout, /^findings: "retry unbounded" rests on behavior claim c4 read, not run; observe it, or tag it Question$/m);
  const q = runCheck(withFindings([B, nb({ tag: 'Question', could_block: false, claims: ['c4'] })], [claim]));
  assert.doesNotMatch(q.stdout, /^findings: "retry unbounded"/m, q.stdout);
});

test('findings: duplicate claim ids, an unknown tag, and a repeated finding fail', () => {
  const dir = withFindings([B], [{ id: 'c1', class: 'READ', text: 'again', source: 'x', row: 1 }]);
  assert.match(runCheck(dir).stdout, /^findings: work\/claims\.jsonl has claim id c1 2 times; ids are unique$/m);
  assert.match(runCheck(withFindings([B, nb({ tag: 'Nit' })])).stdout, /^findings: "retry unbounded" has tag "Nit", not one of Blocking, Non-blocking, Question, Observation$/m);
  assert.match(runCheck(withFindings([B, { ...B }])).stdout, /^findings: "parse before signature check" at handler\.go:88 appears 2 times$/m);
});

test('findings: the good fixture passes', () => {
  assert.match(runCheck(good()).stdout, /^findings: 1 finding\(s\), 3 claim\(s\), every reference resolves — ok$/m);
});

// ---- a RAN claim rests on a real recording or an applicable probe (finding 11)

const record = (dir, id, { out = 'ok\n', at = 'abc123', exit = 0, recId = id, hash } = {}) => {
  put(dir, `work/observe/${id}.out`, out);
  put(dir, `work/observe/${id}.json`, JSON.stringify({ id: recId, at, cwd: '.', cmd: ['go', 'test'], exit, out_sha256: hash ?? sha(out), started: 't', ended: 't' }));
};
const withClaim = (over) => {
  const dir = good();
  const p = path.join(dir, 'work', 'claims.jsonl');
  const cs = get(dir, 'work/claims.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  fs.writeFileSync(p, cs.map((c) => JSON.stringify(c.id === 'c1' ? { ...c, ...over } : c)).join('\n') + '\n');
  return dir;
};
const behaviorRan = (source) => withClaim({ kind: 'behavior', class: 'RAN', source });

test('observe: a recording with another id, from another head, or whose output changed fails', () => {
  const a = behaviorRan('work/observe/a.json'); record(a, 'a', { recId: 'b' });
  assert.match(runCheck(a).stdout, /^observe: claim c1 cites work\/observe\/a\.json, whose id is "b", not "a"$/m);
  const h = behaviorRan('work/observe/a.json'); record(h, 'a', { at: 'zzz999' });
  assert.match(runCheck(h).stdout, /^observe: claim c1 cites work\/observe\/a\.json, recorded at zzz999, not the head under review abc123$/m);
  const c = behaviorRan('work/observe/a.json'); record(c, 'a'); put(c, 'work/observe/a.out', 'edited\n');
  assert.match(runCheck(c).stdout, /^observe: claim c1 cites work\/observe\/a\.json, whose output work\/observe\/a\.out does not match its recorded sha256$/m);
  const m = behaviorRan('work/observe/a.json'); record(m, 'a'); fs.rmSync(path.join(m, 'work', 'observe', 'a.out'));
  assert.match(runCheck(m).stdout, /^observe: claim c1 cites work\/observe\/a\.json, whose output work\/observe\/a\.out is missing$/m);
});

test('observe: a recorded nonzero test result stays usable evidence', () => {
  const dir = behaviorRan('work/observe/a.json'); record(dir, 'a', { exit: 1, out: '--- FAIL: TestX\n' });
  const r = runCheck(dir);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^observe: 1 recording\(s\) behind RAN claims — ok$/m);
});

test('observe: a RAN behavior claim citing a probe needs one the manifest lists, that ran, with its output intact', () => {
  assert.match(runCheck(behaviorRan('probes/core/nope.out')).stdout, /^observe: claim c1 cites probe core\/nope, which evidence\/manifest\.json does not list$/m);
  assert.match(runCheck(behaviorRan('probes/deploy/staging.out')).stdout, /^observe: claim c1 cites probe deploy\/staging, which is UNAVAILABLE: it never ran$/m);
  const missing = behaviorRan('probes/core/diff.out');
  assert.match(runCheck(missing).stdout, /^observe: claim c1 cites probe core\/diff, whose output evidence\/probes\/core\/diff\.out is missing$/m);
  const ok = behaviorRan('probes/core/diff.out');
  put(ok, 'evidence/probes/core/diff.out', 'diff\n');
  const r = runCheck(ok);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^observe: 0 recording\(s\), 1 probe\(s\) behind RAN claims — ok$/m);
  // a manifest that records the output's sha256 must still match it
  const m = JSON.parse(get(ok, 'evidence/manifest.json'));
  m.probes[0].sha256 = sha('something else\n');
  put(ok, 'evidence/manifest.json', JSON.stringify(m));
  assert.match(runCheck(ok).stdout, /^observe: claim c1 cites probe core\/diff, whose output evidence\/probes\/core\/diff\.out does not match the manifest's sha256$/m);
});

// ---- light and fast runs are exactly their pass-throughs (finding 19)

const asMode = (mode, { verdict = 'COMMENT. Turned on ledger row 1.' } = {}) => {
  const dir = good();
  put(dir, 'state.json', JSON.stringify({ mode }));
  fs.rmSync(path.join(dir, 'work', 'refutations.md'));
  if (mode === 'fast') put(dir, 'work/early.json', '[]');
  const files = buildPassthrough(mode, { candidatesText: get(dir, 'work/candidates.md'), ledgerText: get(dir, 'work/ledger.md'), claimsText: get(dir, 'work/claims.jsonl'), earlyText: '[]' });
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  if (mode === 'light') put(dir, 'work/summary.md', get(dir, 'work/summary.md').replace(/^\*\*Verdict\*\*.*$/m, `**Verdict** — ${verdict}`));
  return dir;
};

test('passthrough: a light run that is passthrough.mjs\'s output passes', () => {
  const r = runCheck(asMode('light'));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^passthrough: light: 3 candidate\(s\), each a Question, as passthrough\.mjs writes them — ok$/m);
});

test('passthrough: a light run with a Blocking finding fails', () => {
  const dir = asMode('light');
  const fs1 = JSON.parse(get(dir, 'work/findings.json'));
  fs1[0].tag = 'Blocking';
  put(dir, 'work/findings.json', JSON.stringify(fs1));
  assert.match(runCheck(dir).stdout, /^passthrough: "parse before signature check" is Blocking, but a light run never produces a Blocking finding; rerun without --light$/m);
});

test('passthrough: a light or fast run whose triage or findings differ from the pass-through fails', () => {
  const dir = asMode('light');
  put(dir, 'work/findings.json', JSON.stringify(JSON.parse(get(dir, 'work/findings.json')).slice(0, 2)));
  assert.match(runCheck(dir).stdout, /^passthrough: work\/findings\.json is not the light pass-through; run passthrough\.mjs <run> light$/m);
  const fast = asMode('fast');
  put(fast, 'work/triage.md', get(fast, 'work/triage.md').replace('question (fast)', 'confirmed'));
  assert.match(runCheck(fast).stdout, /^passthrough: work\/triage\.md is not the fast pass-through; run passthrough\.mjs <run> fast$/m);
  assert.match(runCheck(asMode('fast')).stdout, /^passthrough: fast: 3 candidate\(s\).* — ok$/m);
});

// ---- the ledger covers the required-question manifest, within budget (finding 20)

const manifest = (rows, { mode = 'default', budget = 14, over = false } = {}) => {
  const counted = rows.filter((r) => !r.budget_exempt).length;
  return JSON.stringify({ version: 1, mode, budget, rows: rows.map((r) => ({ settler: 's', ...r })), counted, exempt: rows.length - counted,
    remaining: budget == null ? null : Math.max(0, budget - counted), overflow: { over, counted, budget, excess: over ? counted - budget : 0 } });
};
const withLedgerSources = (dir, sources) => {
  let t = get(dir, 'work/ledger.md');
  for (const [n, ids] of Object.entries(sources)) {
    t = t.replace(new RegExp(`^(\\| ${n} \\| [^|]*?)( \\|)`, 'm'), `$1 ${ids.map((id) => `[\`${id}\`]`).join(' ')}$2`);
  }
  put(dir, 'work/ledger.md', t);
};
const STAGING = { source_id: 'probe:deploy/staging', kind: 'probe-unavailable', budget_exempt: false };
const DEEP = { source_id: 'deep-skip', kind: 'deep-skip', budget_exempt: false };
const THREAD = { source_id: 'thread:https://example.test/pr/1#discussion_r1', kind: 'thread', budget_exempt: true };

test('manifest: a required row the ledger does not cite fails, naming the source', () => {
  const dir = good();
  put(dir, 'work/questions-manifest.json', manifest([STAGING, DEEP]));
  withLedgerSources(dir, { 2: ['probe:deploy/staging'] });
  const r = runCheck(dir);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^manifest: the ledger has no row for deep-skip \(deep-skip\); its Question cell ends \[`deep-skip`\]$/m);
  withLedgerSources(dir, { 3: ['deep-skip'] });
  const ok = runCheck(dir);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /^manifest: 2 required row\(s\) covered, 3 of 14 budgeted — ok$/m);
});

test('manifest: a row citing a source the manifest does not list fails', () => {
  const dir = good();
  put(dir, 'work/questions-manifest.json', manifest([STAGING]));
  withLedgerSources(dir, { 2: ['probe:deploy/staging'], 3: ['sibling:#9'] });
  assert.match(runCheck(dir).stdout, /^manifest: row 3 cites source sibling:#9, which work\/questions-manifest\.json does not list$/m);
});

test('manifest: budgeted rows over the budget fail; exempt rows do not count', () => {
  const over = good();
  put(over, 'work/questions-manifest.json', manifest([STAGING], { mode: 'light', budget: 2 }));
  withLedgerSources(over, { 2: ['probe:deploy/staging'] });
  assert.match(runCheck(over).stdout, /^manifest: 3 row\(s\) count against the light budget of 2$/m);
  const exempt = good();
  put(exempt, 'work/questions-manifest.json', manifest([STAGING, THREAD], { mode: 'light', budget: 2 }));
  withLedgerSources(exempt, { 1: [THREAD.source_id], 2: ['probe:deploy/staging'] });
  assert.match(runCheck(exempt).stdout, /^manifest: 2 required row\(s\) covered, 2 of 2 budgeted — ok$/m);
});

test('manifest: a reported overflow allows the required rows past the budget, and nothing else', () => {
  const dir = good();
  const REQ = [STAGING, DEEP, { source_id: 'base-drift', kind: 'base-drift', budget_exempt: false }];
  put(dir, 'work/questions-manifest.json', manifest(REQ, { budget: 2, over: true }));
  withLedgerSources(dir, { 1: ['base-drift'], 2: ['probe:deploy/staging'], 3: ['deep-skip'] });
  assert.match(runCheck(dir).stdout, /^manifest: 3 required row\(s\) covered, 3 of 2 budgeted \(overflow reported\) — ok$/m);
  const extra = good();
  put(extra, 'work/questions-manifest.json', manifest([STAGING, DEEP], { budget: 1, over: true }));
  withLedgerSources(extra, { 2: ['probe:deploy/staging'], 3: ['deep-skip'] });
  assert.match(runCheck(extra).stdout, /^manifest: the manifest reports overflow \(2 required rows, budget 1\), so only the required rows may count; the ledger has 3$/m);
});

test('manifest: the manifest\'s mode must be the run\'s', () => {
  const dir = good();
  put(dir, 'state.json', JSON.stringify({ mode: 'default' }));
  put(dir, 'work/questions-manifest.json', manifest([], { mode: 'light', budget: 8 }));
  assert.match(runCheck(dir).stdout, /^manifest: work\/questions-manifest\.json was built for mode light; this run is default$/m);
});

// ---- a citation-free "falls" never reaches triage (finding 21)

const REF_HEAD = '| Finding | Verdict | Why |\n|---|---|---|\n';
test('reviewRefutations: verdict enum, a known candidate, and a citation on every falls', () => {
  const cands = [{ row: 1, text: 'parse before signature check' }, { row: 3, text: 'helper could be generic' }];
  const { accepted, rejected } = reviewRefutations(REF_HEAD + [
    '| parse before signature check | stands | re-read `git/diff.patch` hunk 2 |',
    '| helper could be generic | falls | it is fine |',
    '| row 3 | falls | second caller at `svc/other.go:12` |',
    '| something new | stands | x |',
    '| parse before signature check | maybe | x |',
  ].join('\n'), cands);
  assert.deepEqual(accepted.map((a) => [a.candidate, a.verdict]), [[1, 'stands'], [2, 'falls']]);
  assert.deepEqual(rejected.map((r) => r.reason), [
    'falls with no citation: a refutation cites the file and line or hunk it rests on',
    'names no candidate in work/candidates.md',
    'verdict "maybe" is not stands, falls or narrows (to: ...)',
  ]);
});

test('reviewRefutations: a bare number is a ledger row; one that is also another candidate\'s position is refused, not guessed', () => {
  // candidates listed as "- row 28:", "- row 2:", "- row 40:"
  const cands = [{ row: 28, text: 'nil map write' }, { row: 2, text: 'retry never stops' }, { row: 40, text: 'log leaks token' }];
  const { accepted, rejected } = reviewRefutations(REF_HEAD + [
    '| 28 | stands | `git/diff.patch` hunk 1 |', // ledger row 28, no position 28: candidate 1
    '| 40 | stands | `git/diff.patch` hunk 2 |', // ledger row 40: candidate 3
    '| 2 | stands | `git/diff.patch` hunk 3 |', // row 2 is candidate 2, position 2 is candidate 2: the same, fine
    '| 3 | stands | x |', // no ledger row 3; position 3 is candidate 3
    '| #1 | stands | x |', // "#1" is a position
  ].join('\n'), cands);
  assert.deepEqual(accepted.map((a) => [a.finding, a.row]), [['28', 28], ['40', 40], ['2', 2], ['3', 40], ['#1', 28]]);
  assert.deepEqual(rejected, []);

  const clash = [{ row: 2, text: 'a' }, { row: 1, text: 'b' }];
  const r = reviewRefutations(REF_HEAD + '| 1 | stands | x |', clash);
  assert.equal(r.accepted.length, 0, 'row 1 is candidate 2 but position 1 is candidate 1: refused');
  assert.match(r.rejected[0].reason, /both ledger row 1 and a different candidate's position; write "row N"/);
});

test('refute: check fails a refutations.md that still holds a rejected row; state.mjs output refute keeps it from triage', () => {
  const dir = good();
  put(dir, 'work/refutations.md', `${REF_HEAD}| parse before signature check | stands | re-read \`git/diff.patch\` hunk 2 |\n| helper could be generic | falls | not needed |\n`);
  const r = runCheck(dir);
  assert.match(r.stdout, /^refute: row "helper could be generic" falls with no citation: a refutation cites the file and line or hunk it rests on; state\.mjs output refute discards it before triage$/m);
  put(dir, 'events.jsonl', `${JSON.stringify({ id: 'init/x', at: '2026-01-01T00:00:00.000Z', op: 'init', data: { mode: 'default' } })}\n`);
  const out = spawnSync(process.execPath, [stateMjs, dir, 'output', 'refute'], { encoding: 'utf8', env: { ...process.env, REVIEW_HEAD_CHECK: '0' } });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /discarded "helper could be generic": falls with no citation/);
  assert.doesNotMatch(get(dir, 'work/refutations.md'), /helper could be generic/, 'triage never sees it');
  assert.match(get(dir, 'work/refutations.raw.md'), /helper could be generic/, 'kept for audit');
  assert.equal(JSON.parse(get(dir, 'work/refutations.json')).rejected.length, 1);
  assert.equal(JSON.parse(get(dir, 'state.json')).outputs.refute.rows, 1);
  const again = runCheck(dir);
  assert.match(again.stdout, /^refute: 1 refutation\(s\), each naming a candidate, 1 discarded — ok$/m);
});

// ---- the verdict gate classifies against the recheck's PR context when there is one

test('verdict: a finding raised in a thread that exists only in the recheck computes COMMENT, not REQUEST_CHANGES', () => {
  const dir = good();
  const url = 'https://example.test/o/r/pull/1#discussion_r50';
  put(dir, 'work/findings.json', JSON.stringify([{ ...B, raised_in: url }]));
  put(dir, 'work/summary.md', get(dir, 'work/summary.md').replace(/^\*\*Verdict\*\*.*$/m, `**Verdict** — COMMENT. Turned on ledger row 1, open in ${url}.`));
  const ctx = (threads) => JSON.stringify({ pr: { author: 'octo-author' }, threads: { status: 'ok', items: threads }, reviews: { status: 'ok', items: [] } });
  put(dir, 'evidence/pr/context.json', ctx([]));
  assert.match(runCheck(dir).stdout, /^verdict: summary\.md says COMMENT, but the findings give REQUEST_CHANGES/m, 'against the snapshot it is a posted blocker');
  put(dir, 'recheck/evidence/pr/context.json', ctx([{ path: 'other.go', line: 3, state: 'unresolved', resolved: false, comments: [{ author: 'octo-peer', url, body: 'parse runs before verify' }] }]));
  const r = runCheck(dir);
  assert.match(r.stdout, /^verdict: COMMENT, as the findings give — ok$/m, r.stdout);
});
