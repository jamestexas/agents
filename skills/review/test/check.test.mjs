import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { eventId } from '../scripts/runstate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const check = path.join(here, '..', 'scripts', 'check.mjs');
const run = (fixture) => spawnSync('node', [check, path.join(here, 'fixtures', fixture)], { encoding: 'utf8' });

// A copy of fixtures/good whose claims.jsonl replaces c1 with `c1`.
const withClaim = (c1) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-obs-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  const p = path.join(dir, 'work', 'claims.jsonl');
  const lines = fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  fs.writeFileSync(p, lines.map((c) => JSON.stringify(c.id === 'c1' ? { ...c, ...c1 } : c)).join('\n') + '\n');
  return dir;
};
const runDir = (dir) => spawnSync('node', [check, dir], { encoding: 'utf8' });
// A test that swaps findings.json in keeps the run consistent: candidates.md
// and triage.md become one confirmed candidate per finding, so the triage
// gate's reconciliation holds and the gate under test is the one that speaks.
// The fixture's refutations.md is about candidates this run no longer has,
// so it goes too.
const alignTriage = (dir, findings) => {
  fs.rmSync(path.join(dir, 'work', 'refutations.md'), { force: true });
  fs.writeFileSync(path.join(dir, 'work', 'candidates.md'), findings.map((f) => `- row ${f.rows[0]}: ${f.title}\n`).join(''));
  fs.writeFileSync(path.join(dir, 'work', 'triage.md'), [
    `## Triage — ${findings.length} candidates in, ${findings.length} dispositions out`, '',
    '| # | Candidate (one line) | Disposition | Evidence / reason |', '|---|---|---|---|',
    ...findings.map((f, i) => `| ${i + 1} | ${f.title} | confirmed | row ${f.rows[0]} |`), '',
    `**Confirmed: ${findings.length}. Dropped: 0. Already raised: 0. Already addressed: 0. Revised: 0.**`, ''].join('\n'));
};
// An observe.sh recording of `out` at the good fixture's head.
const recordAt = (dir, id, out = 'ok\n') => {
  fs.mkdirSync(path.join(dir, 'work', 'observe'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'work', 'observe', `${id}.out`), out);
  fs.writeFileSync(path.join(dir, 'work', 'observe', `${id}.json`), JSON.stringify({ id, at: 'abc123', cwd: '.', cmd: ['go', 'test'], exit: 0, out_sha256: createHash('sha256').update(out).digest('hex') }));
};

test('a Blocking finding resting on a behavior claim that was read, not run, fails; marked unobservable it passes', () => {
  const read = runDir(withClaim({ kind: 'behavior' }));
  assert.equal(read.status, 1);
  assert.match(read.stdout, /blocking: "[^"]+" rests on behavior claim c1 read, not run/);
  const unobs = runDir(withClaim({ kind: 'behavior', unobservable: 'needs the prod database' }));
  assert.equal(unobs.status, 0, unobs.stdout);
  assert.match(unobs.stdout, /observe: 0 recording\(s\) behind RAN claims — ok/);
});

test('a RAN claim citing an observation needs the recording behind it', () => {
  const dir = withClaim({ kind: 'behavior', class: 'RAN', source: 'work/observe/miss.json' });
  const missing = runDir(dir);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /observe: claim c1 cites work\/observe\/miss\.json, which is not an observe\.sh recording/);
  recordAt(dir, 'miss');
  const ok = runDir(dir);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /observe: 1 recording\(s\) behind RAN claims — ok/);
  // a RAN behavior claim with neither a recording nor a probe behind it fails
  const bare = runDir(withClaim({ kind: 'behavior', class: 'RAN', source: 'I ran it in my head' }));
  assert.match(bare.stdout, /observe: claim c1 is a RAN behavior claim with no recording or probe behind it/);
});

test('good fixture passes all three gates', () => {
  const r = run('good');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ledger: 3 asked, 3 decided\+unresolved — ok/);
  assert.match(r.stdout, /triage: 3 in, 3 out — ok/);
  assert.match(r.stdout, /blocking: 1 finding\(s\), evidence-backed — ok/);
});

test('a hanging ledger row fails gate 1 and names the row', () => {
  const r = run('bad-ledger');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /ledger: .*row 2 has no decision/);
});

test('a Blocking finding on an ASSUMED claim fails gate 3', () => {
  const r = run('bad-blocking');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /blocking: "deploy order unsafe" rests on ASSUMED claim c3/);
});

test('a footer that disagrees with the table fails gate 1; the other gates still report', () => {
  const r = run('bad-footer');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /ledger: footer says 4 asked, table has 3 rows/);
  assert.match(r.stdout, /triage: 3 in, 3 out — ok/);
  assert.match(r.stdout, /blocking: 1 finding\(s\), evidence-backed — ok/);
});

test('a Blocking finding citing an unknown claim id fails gate 3', () => {
  const r = run('bad-dangling-claim');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /blocking: "parse before signature check" cites unknown claim c99/);
});

test('gate 2 counts only the triage table, not a second numbered table in the file', () => {
  const r = run('two-tables');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /triage: 3 in, 3 out — ok/);
});

test('a ledger where every row is unresolved fails gate 1 even though the counts reconcile', () => {
  const r = run('all-unresolved');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /ledger: all 3 rows unresolved — nothing settled, not postable/);
});

test('"unresolved" inside a decided cell does not make the row unresolved', () => {
  const r = run('unresolved-wording');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ledger: 3 asked, 3 decided\+unresolved — ok/);
});

test('a Blocking finding attached to an unresolved ledger row fails gate 3', () => {
  const r = run('bad-unresolved-row');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /blocking: "parse before signature check" rests on unresolved ledger row 2/);
});

test('a Blocking finding with no ledger rows fails gate 3', () => {
  const r = run('bad-no-row');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /blocking: "parse before signature check" cites no ledger row/);
});

test('a Blocking finding citing a row the ledger does not have fails gate 3', () => {
  const r = run('bad-unknown-row');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /blocking: "parse before signature check" cites unknown ledger row 9/);
});

test('a broken claims.jsonl line is reported by line number, not as a stack trace', () => {
  const r = run('bad-json');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /blocking: work\/claims\.jsonl line 2 is not JSON/);
  assert.doesNotMatch(r.stderr, /SyntaxError/);
});

test('a findings.json that is not JSON is reported as such', () => {
  const r = run('bad-json-findings');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /blocking: work\/findings\.json is not JSON/);
  assert.doesNotMatch(r.stderr, /SyntaxError/);
});

test('an escaped pipe inside a cell is not a column break in either table', () => {
  const r = run('escaped-pipe');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ledger: 3 asked, 3 decided\+unresolved — ok/);
  assert.match(r.stdout, /triage: 2 in, 2 out — ok/);
});

test('a --fast run fails with a fourth line even though the three gates pass', () => {
  const r = run('fast-run');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /ledger: 3 asked, 3 decided\+unresolved — ok/);
  assert.match(r.stdout, /triage: 3 in, 3 out — ok/);
  assert.match(r.stdout, /blocking: 0 finding\(s\), evidence-backed — ok/);
  assert.match(r.stdout, /^passthrough: fast: 3 candidate\(s\), each a Question, as passthrough\.mjs writes them — ok$/m);
  assert.match(r.stdout, /^fast: PRELIMINARY — not postable$/m);
  assert.deepEqual(r.stdout.trim().split('\n').map((l) => l.split(':')[0]), ['ledger', 'triage', 'blocking', 'findings', 'passthrough', 'fast'], 'every gate passes; only the fast line fails');
});

test('a PRELIMINARY summary alone, with no state.json, is enough for the fast line', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-check-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'fast-run'), dir, { recursive: true });
  fs.rmSync(path.join(dir, 'state.json'));
  const r = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^fast: PRELIMINARY — not postable$/m);
  // and a state.json saying fast is enough on its own, whatever the summary says
  fs.writeFileSync(path.join(dir, 'work', 'summary.md'), '**Verdict** — COMMENT.\n');
  assert.equal(spawnSync('node', [check, dir], { encoding: 'utf8' }).status, 0, 'no fast marker left: postable');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ mode: 'fast' }));
  const again = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(again.status, 1);
  assert.match(again.stdout, /^fast: PRELIMINARY — not postable$/m);
});

test('outputs gate: printed only with events.jsonl; fails when a run phase left no output and was not skipped', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-check-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  const check1 = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(check1.status, 0, check1.stdout + check1.stderr);
  assert.doesNotMatch(check1.stdout, /^outputs:/m, 'a run with no events.jsonl gets no outputs line');

  const line = (op, data, at) => JSON.stringify({ id: eventId(op, data), at, op, data }) + '\n';
  const log = path.join(dir, 'events.jsonl');
  fs.writeFileSync(log, [
    line('init', { mode: 'default', evidence_started: '2026-01-01T00:00:00.000Z' }, '2026-01-01T00:00:01.000Z'),
    line('phase', { name: 'questions', skipped: [] }, '2026-01-01T00:00:02.000Z'),
    line('output', { phase: 'questions', file: 'work/ledger.md', rows: 3 }, '2026-01-01T00:00:03.000Z'),
    line('phase', { name: 'settle', skipped: [] }, '2026-01-01T00:00:04.000Z'),
  ].join(''));
  const missing = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /^outputs: settle has no output and was not skipped$/m);
  assert.match(missing.stdout, /^blocking: .* — ok$/m, 'the other gates still report');

  fs.appendFileSync(log, line('output', { phase: 'settle', file: 'work/candidates.md', rows: 0 }, '2026-01-01T00:00:05.000Z')
    + line('phase', { name: 'teach', skipped: [{ phase: 'refute', reason: 'zero-candidates' }, { phase: 'triage', reason: 'zero-candidates' }] }, '2026-01-01T00:00:06.000Z')
    + line('output', { phase: 'teach', file: 'work/summary.md', rows: 1 }, '2026-01-01T00:00:07.000Z'));
  const ok = spawnSync('node', [check, dir], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /^outputs: 3 phase\(s\) with output, 2 skipped — ok$/m);
});

// A copy of fixtures/good whose triage.md table body is replaced by `rows`.
// candidates.md is removed: these tests are about the # cell, not about
// reconciling with the candidates (reconcile.test.mjs covers that).
const withTriage = (rows) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-tri-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  fs.rmSync(path.join(dir, 'work', 'candidates.md'));
  fs.writeFileSync(path.join(dir, 'work', 'triage.md'), [
    `## Triage — ${rows.length} candidates in, ${rows.length} dispositions out`, '',
    '| # | Candidate (one line) | Disposition | Evidence / reason |', '|---|---|---|---|',
    ...rows, '', '**Confirmed: 0. Dropped: 0. Already raised: 0. Already addressed: 0. Revised: 0.**', ''].join('\n'));
  return dir;
};

test('a triage # cell written as "row N", "#N" or bold still counts as row N', () => {
  const r = runDir(withTriage([
    '| row 1 | a | question (light) | row 4 |',
    '| #2 | b | question (light) | row 5 |',
    '| **3** | c | question (light) | row 6 |']));
  assert.match(r.stdout, /triage: 3 in, 3 out — ok/);
});

test('a triage row whose # cell holds no number is named, not silently dropped from the count', () => {
  const r = runDir(withTriage([
    '| 1 | a | confirmed | x |',
    '| candidate two | b | dropped | y |']));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /triage: table row\(s\) "candidate two" have no number in the # cell/);
});

test('a RAN claim may cite several recordings in one source, as an array or a list; each is checked', () => {
  const rec = (dir, id) => recordAt(dir, id);
  const arr = withClaim({ kind: 'behavior', class: 'RAN', source: ['work/observe/a.json', 'work/observe/b.json'] });
  rec(arr, 'a'); rec(arr, 'b');
  const okArr = runDir(arr);
  assert.equal(okArr.status, 0, okArr.stdout);
  assert.match(okArr.stdout, /observe: 2 recording\(s\) behind RAN claims — ok/);

  const list = withClaim({ kind: 'behavior', class: 'RAN', source: 'work/observe/a.json, work/observe/b.json' });
  rec(list, 'a');
  const missing = runDir(list);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /observe: claim c1 cites work\/observe\/b\.json, which is not an observe\.sh recording/);
  assert.doesNotMatch(missing.stdout, /cites work\/observe\/a\.json/);
});

test('a pinned run fails with a pinned line even though the three gates pass', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-check-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  assert.equal(runDir(dir).status, 0, 'the good fixture is postable before it is pinned');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ mode: 'default', pinned: 'a'.repeat(40) }));
  const r = runDir(dir);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^pinned: aaaaaaaaaaaa — a replay at an earlier head, not postable$/m);
});

// A copy of fixtures/good with a fourth ledger row that asks about a rule
// file, settled by `decision`. `verdict` rewrites the summary's verdict line,
// `findings` replaces findings.json, `waivers` writes <run>/waivers.json and
// `unverified` adds a **Unverified** section to the summary.
const withRuleRow = (decision, { verdict, findings, waivers, unverified, question } = {}) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-rule-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  const ledger = path.join(dir, 'work', 'ledger.md');
  const q = question ?? '(rule `rules/db/AGENTS.md:14`) Does the change keep the old index for one release, as the rule asks?';
  const text = fs.readFileSync(ledger, 'utf8')
    .replace(/(\| 3 \|[^\n]*\n)/, `$1| 4 | ${q} | \`rules/db/AGENTS.md\` line 14, \`git/diff.patch\` hunk 3 | ${decision} |\n`)
    .replace('Questions asked: 3.', 'Questions asked: 4.');
  fs.writeFileSync(ledger, text);
  const summary = path.join(dir, 'work', 'summary.md');
  let s = fs.readFileSync(summary, 'utf8');
  if (verdict) s = s.replace(/\*\*Verdict\*\* — [A-Z_]+/, `**Verdict** — ${verdict}`);
  if (unverified) s = s.replace(/(\*\*Verdict\*\*[^\n]*\n)/, `$1\n**Unverified**\n- ${unverified}\n`);
  fs.writeFileSync(summary, s);
  if (findings) { fs.writeFileSync(path.join(dir, 'work', 'findings.json'), JSON.stringify(findings)); alignTriage(dir, findings); }
  if (waivers) fs.writeFileSync(path.join(dir, 'waivers.json'), JSON.stringify(waivers));
  return dir;
};
const noBlocking = [{ tag: 'Non-blocking', title: 'rollback note', file_line: 'db.go:200', blast: 'whoever rolls back', rows: [4], claims: ['c1'] }];

test('a rule row settled violates refuses an APPROVE with no Blocking finding citing the rule', () => {
  const r = runDir(withRuleRow('**violates** — the old index is dropped in the same release (`git/diff.patch` hunk 3)', { verdict: 'APPROVE', findings: noBlocking }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /rules: row 4 settles that the change violates db\/AGENTS\.md, but the verdict approves with no Blocking finding citing it and no operator waiver/);
});

test('a violation is satisfied by a Blocking finding on that row, or one naming the rule', () => {
  const onRow = runDir(withRuleRow('violates — dropped in the same release', { verdict: 'APPROVE', findings: [{ tag: 'Blocking', title: 'index dropped too early', file_line: 'db.go:200', blast: 'rollback', rows: [4], claims: ['c1'] }] }));
  assert.match(onRow.stdout, /rules: 1 rule row\(s\): 1 violates, 0 complies, 0 unclear — ok/);
  const named = runDir(withRuleRow('violates — dropped in the same release', { verdict: 'APPROVE', findings: [{ tag: 'Blocking', title: 'breaks db/AGENTS.md:14', file_line: 'db.go:200', blast: 'rollback', rows: [1], claims: ['c1'] }] }));
  assert.match(named.stdout, /rules: 1 rule row\(s\): 1 violates, 0 complies, 0 unclear — ok/);
});

test('an operator waiver lets an APPROVE stand over a violation, and the waiver is printed', () => {
  const r = runDir(withRuleRow('violates — dropped in the same release', { verdict: 'APPROVE', findings: noBlocking, waivers: [{ rule: 'db/AGENTS.md', reason: 'the flag is off everywhere until the follow-up lands' }] }));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /rules: row 4 violates db\/AGENTS\.md, waived by the operator: the flag is off everywhere until the follow-up lands/);
  const noReason = runDir(withRuleRow('violates — dropped', { verdict: 'APPROVE', findings: noBlocking, waivers: [{ rule: 'db/AGENTS.md' }] }));
  assert.equal(noReason.status, 1);
  assert.match(noReason.stdout, /rules: waivers\.json entry for db\/AGENTS\.md gives no reason/);
});

test('a violation under a REQUEST_CHANGES or COMMENT verdict passes', () => {
  for (const verdict of ['REQUEST_CHANGES', 'COMMENT']) {
    const r = runDir(withRuleRow('violates — dropped', { verdict, findings: noBlocking }));
    assert.match(r.stdout, /rules: 1 rule row\(s\): 1 violates/, `${verdict}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /rules: row 4 settles/);
  }
});

test('complies passes; unclear passes only when the summary lists the row as unverified', () => {
  const ok = runDir(withRuleRow('**complies** — the old index stays until the next release', { verdict: 'APPROVE', findings: noBlocking }));
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /rules: 1 rule row\(s\): 0 violates, 1 complies, 0 unclear — ok/);
  const missing = runDir(withRuleRow('**unclear** — the rollout order is not in the evidence', { verdict: 'APPROVE', findings: noBlocking }));
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /rules: row 4 \(db\/AGENTS\.md\) is unclear but \*\*Unverified\*\* does not name it/);
  const listed = runDir(withRuleRow('**unclear** — the rollout order is not in the evidence', { verdict: 'APPROVE', findings: noBlocking, unverified: 'row 4: whether the change obeys db/AGENTS.md:14 — the rollout order' }));
  assert.equal(listed.status, 0, listed.stdout);
  const unresolved = runDir(withRuleRow('**Unresolved** — rule file missing', { verdict: 'APPROVE', findings: noBlocking, unverified: 'row 4: db/AGENTS.md — the rule file' }));
  assert.match(unresolved.stdout, /rules: 1 rule row\(s\): 0 violates, 0 complies, 1 unclear — ok/);
});

// Who a violation reaches. A row with no audience, or `reaches: others`,
// gates as it always did; `reaches: author` lets an APPROVE stand once any
// finding raises it.
const notCiting = [{ tag: 'Non-blocking', title: 'naming nit', file_line: 'db.go:12', blast: 'readability', rows: [1], claims: ['c1'] }];

test('a violation with no audience, or one reaching others, still needs a Blocking finding: a Non-blocking one does not do', () => {
  for (const decision of ['**violates** — the old index is dropped in the same release', '**violates** (reaches: others) — rollback fails once a second row exists']) {
    const r = runDir(withRuleRow(decision, { verdict: 'APPROVE', findings: noBlocking }));
    assert.equal(r.status, 1, `${decision}: ${r.stdout}`);
    assert.match(r.stdout, /rules: row 4 settles that the change violates db\/AGENTS\.md, but the verdict approves with no Blocking finding citing it/);
  }
});

test('a violation reaching only the author lets an APPROVE stand once a Non-blocking finding cites it', () => {
  for (const decision of ['**violates** (reaches: author) — the description does not name the test suite', 'violates (reaches: author) — doc comment wording', '**violates (reaches: author)** — doc comment wording']) {
    const r = runDir(withRuleRow(decision, { verdict: 'APPROVE', findings: noBlocking }));
    assert.equal(r.status, 0, `${decision}: ${r.stdout}`);
    assert.match(r.stdout, /rules: 1 rule row\(s\): 1 violates, 0 complies, 0 unclear — ok/);
  }
  const named = runDir(withRuleRow('violates (reaches: author) — wording', { verdict: 'APPROVE', findings: [{ ...notCiting[0], title: 'see db/AGENTS.md:14' }] }));
  assert.equal(named.status, 0, named.stdout);
});

test('a violation reaching only the author is never dropped: an APPROVE with no finding citing it fails, with its own message', () => {
  const r = runDir(withRuleRow('**violates** (reaches: author) — the description does not name the test suite', { verdict: 'APPROVE', findings: notCiting }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /rules: row 4 settles that the change violates db\/AGENTS\.md \(reaching the author only\), but no finding cites it and no operator waiver in waivers\.json covers it; raise it, Non-blocking is enough/);
});

test('an operator waiver still lets an APPROVE stand over either audience', () => {
  for (const decision of ['violates (reaches: others) — dropped', 'violates (reaches: author) — wording']) {
    const r = runDir(withRuleRow(decision, { verdict: 'APPROVE', findings: notCiting, waivers: [{ rule: 'db/AGENTS.md', reason: 'agreed with the author out of band' }] }));
    assert.equal(r.status, 0, `${decision}: ${r.stdout}`);
    assert.match(r.stdout, /rules: row 4 violates db\/AGENTS\.md, waived by the operator/);
  }
});

test('a rule row whose decision is not violates, complies or unclear fails', () => {
  const r = runDir(withRuleRow('Mostly fine, disclosed in the body', { verdict: 'APPROVE', findings: noBlocking }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /rules: row 4 asks about db\/AGENTS\.md but its decision does not start with violates, complies or unclear/);
});

test('a run with no rule rows prints no rules line', () => {
  const r = runDir(withRuleRow('Yes — fine', { question: 'Is the timeout bounded?' }));
  assert.doesNotMatch(r.stdout, /^rules:/m);
});

// ---- checks never decide the verdict: post.mjs caps mechanically, and a check
// that only waits on a review (a codeowners or approval gate) holds nothing.

// A copy of fixtures/good with a checks probe and a verdict line.
const withChecks = (checks, verdictLine, post = null) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-chk-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'evidence', 'probes', 'core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence', 'probes', 'core', 'pr-checks.out'), JSON.stringify(checks));
  const s = path.join(dir, 'work', 'summary.md');
  fs.writeFileSync(s, fs.readFileSync(s, 'utf8').replace(/^\*\*Verdict\*\*.*$/m, verdictLine));
  if (post !== null) fs.writeFileSync(path.join(dir, 'work', 'post.md'), post);
  return dir;
};
const GATED_ONLY = [{ name: 'build', state: 'SUCCESS' }, { name: 'codeowners-gate check', state: 'FAILURE' }];

test('checks: a verdict line that turns on a review-gated check fails', () => {
  const r = runDir(withChecks(GATED_ONLY, '**Verdict** — COMMENT. codeowners-gate check is failing, so not approving. Turned on ledger row 1.'));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /checks: the verdict line names codeowners-gate check/);
});

test('checks: a non-approving body that cites a review-gated check fails; an approving one may mention it', () => {
  const held = runDir(withChecks(GATED_ONLY, '**Verdict** — COMMENT. Turned on ledger row 1.', 'Not approving while codeowners-gate check fails.\n'));
  assert.equal(held.status, 1, held.stdout);
  assert.match(held.stdout, /checks: post\.md cites codeowners-gate check.*waits on a review/);
  const ok = runDir(withChecks(GATED_ONLY, '**Verdict** — REQUEST_CHANGES. Turned on ledger row 1.'));
  assert.match(ok.stdout, /checks: .*— ok/);
});

test('checks: any check named in the verdict line fails (checks never decide the verdict)', () => {
  const r = runDir(withChecks([{ name: 'unit-tests', state: 'FAILURE' }], '**Verdict** — COMMENT. unit-tests failing. Turned on ledger row 1.'));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /checks: the verdict line names unit-tests/);
});

// A check is cited by its exact name: in backticks, or bare only when the name
// cannot be an ordinary word (it carries a space, digit or punctuation), or a
// one-word name followed by "check". The REVIEW_GATED pattern picks which real
// checks are review-gated; it never searches prose.
const WORD_CHECK = [{ name: 'build', state: 'SUCCESS' }, { name: 'approved', state: 'FAILURE' }];

test('checks: the English word "approved" in post.md is not a citation of a check named approved', () => {
  const r = runDir(withChecks(WORD_CHECK, '**Verdict** — COMMENT. Turned on ledger row 1.', 'No person has approved since the doc commit.\n'));
  assert.doesNotMatch(r.stdout, /checks: post\.md cites/);
  assert.match(r.stdout, /checks: .*— ok/);
});

test('checks: a backticked one-word check name, or "<name> check", is a citation', () => {
  const tick = runDir(withChecks(WORD_CHECK, '**Verdict** — COMMENT. Turned on ledger row 1.', 'Holding while `approved` is red.\n'));
  assert.match(tick.stdout, /checks: post\.md cites approved/);
  const named = runDir(withChecks(WORD_CHECK, '**Verdict** — COMMENT. Turned on ledger row 1.', 'Holding while the approved check is red.\n'));
  assert.match(named.stdout, /checks: post\.md cites approved/);
});

test('checks: `codeowners-gate` cited on a non-APPROVE post fails', () => {
  const checks = [{ name: 'build', state: 'SUCCESS' }, { name: 'codeowners-gate', state: 'FAILURE' }];
  const r = runDir(withChecks(checks, '**Verdict** — COMMENT. Turned on ledger row 1.', 'Not approving while `codeowners-gate` is failing.\n'));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /checks: post\.md cites codeowners-gate,/);
});

test('checks: a check name inside a longer word is not a citation', () => {
  const checks = [{ name: 'lint-go', state: 'FAILURE' }, { name: 'approval', state: 'FAILURE' }];
  const r = runDir(withChecks(checks, '**Verdict** — COMMENT. Turned on ledger row 1.', 'See golint-go-extra and the approvals log.\n'));
  assert.doesNotMatch(r.stdout, /checks: post\.md cites/);
});

test('checks: the verdict line names real checks only, never the English word', () => {
  const prose = runDir(withChecks(WORD_CHECK, '**Verdict** — REQUEST_CHANGES. Nobody has approved this yet; the build order is wrong. Turned on ledger row 1.'));
  assert.doesNotMatch(prose.stdout, /checks: the verdict line names/);
  assert.match(prose.stdout, /checks: .*— ok/);
  const cited = runDir(withChecks(WORD_CHECK, '**Verdict** — REQUEST_CHANGES. `approved` is red. Turned on ledger row 1.'));
  assert.equal(cited.status, 1, cited.stdout);
  assert.match(cited.stdout, /checks: the verdict line names approved;/);
});

test('verdict: a verdict word on the line after **Verdict** is not read, and the gate says where it goes', () => {
  const dir = withChecks([{ name: 'build', state: 'SUCCESS' }], '**Verdict** —\nREQUEST_CHANGES. Turned on ledger row 1.');
  const r = runDir(dir);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /verdict: summary\.md states no verdict.*put the verdict word on the \*\*Verdict\*\* line itself/);
});

test('checks: no checks probe means the gate does not run', () => {
  const r = run('good');
  assert.doesNotMatch(r.stdout, /^checks:/m);
});

// ---- verdict: summary.md's verdict is the one verdict.mjs computes from the
// classified findings.

// A copy of fixtures/good with findings, a verdict line and, optionally, PR
// threads swapped in.
const withVerdict = ({ findings, verdictLine, threads }) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-verdict-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  if (findings) { fs.writeFileSync(path.join(dir, 'work', 'findings.json'), JSON.stringify(findings)); alignTriage(dir, findings); }
  const s = path.join(dir, 'work', 'summary.md');
  fs.writeFileSync(s, fs.readFileSync(s, 'utf8').replace(/^\*\*Verdict\*\*.*$/m, verdictLine));
  if (threads) {
    fs.mkdirSync(path.join(dir, 'evidence', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'evidence', 'pr', 'context.json'), JSON.stringify({ pr: { author: 'octo-cat' }, threads: { status: 'ok', items: threads }, reviews: { status: 'ok', items: [] } }));
  }
  return dir;
};
const nonBlocking = [{ tag: 'Non-blocking', title: 'swap the calls', file_line: 'handler.go:88', blast: 'one path', rows: [1], claims: ['c1'] }];
const raisedOnly = [{ tag: 'Blocking', title: 'the list misses a file', file_line: 'svc/oauth.go:13', blast: 'test fails once merged', rows: [3], claims: ['c1'] }];
const openThread = [{ path: 'svc/oauth.go', line: 13, state: 'open', comments: [{ author: 'octo-cat', url: 'https://example.test/o/r/pull/123#discussion_r9', body: 'this list misses a file' }] }];

test('verdict: the good fixture states the verdict its findings give', () => {
  const r = run('good');
  assert.match(r.stdout, /^verdict: REQUEST_CHANGES, as the findings give — ok$/m);
});

test('verdict: a posted Blocking finding under an APPROVE summary fails, naming the finding', () => {
  const r = runDir(withVerdict({ verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.' }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^verdict: summary\.md says APPROVE, but the findings give REQUEST_CHANGES: "parse before signature check" \(row 1\) is a posted Blocking finding$/m);
});

test('verdict: REQUEST_CHANGES with no posted Blocking finding fails', () => {
  const r = runDir(withVerdict({ findings: nonBlocking, verdictLine: '**Verdict** — REQUEST_CHANGES. Turned on ledger row 1.' }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^verdict: summary\.md says REQUEST_CHANGES, but the findings give APPROVE: .*no posted finding is Blocking/m);
  const ok = runDir(withVerdict({ findings: nonBlocking, verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.' }));
  assert.equal(ok.status, 0, ok.stdout);
});

test('verdict: only an open already-raised blocker — APPROVE and REQUEST_CHANGES fail, COMMENT that references it passes', () => {
  const approve = runDir(withVerdict({ findings: raisedOnly, threads: openThread, verdictLine: '**Verdict** — APPROVE. Turned on ledger row 1.' }));
  assert.equal(approve.status, 1);
  assert.match(approve.stdout, /^verdict: summary\.md says APPROVE, but the findings give COMMENT: "the list misses a file" \(row 3\) is a Blocking finding still open in https:\/\/example\.test\/o\/r\/pull\/123#discussion_r9/m);
  const rc = runDir(withVerdict({ findings: raisedOnly, threads: openThread, verdictLine: '**Verdict** — REQUEST_CHANGES. Turned on ledger row 3.' }));
  assert.equal(rc.status, 1);
  assert.match(rc.stdout, /^verdict: summary\.md says REQUEST_CHANGES, but the findings give COMMENT: .*an already-raised blocker never justifies REQUEST_CHANGES on its own$/m);
  const comment = runDir(withVerdict({ findings: raisedOnly, threads: openThread, verdictLine: '**Verdict** — COMMENT. Turned on ledger row 3, open in its thread.' }));
  assert.equal(comment.status, 0, comment.stdout);
  assert.match(comment.stdout, /^verdict: COMMENT, as the findings give — ok$/m);
  const bare = runDir(withVerdict({ findings: raisedOnly, threads: openThread, verdictLine: '**Verdict** — COMMENT. Turned on ledger row 1.' }));
  assert.equal(bare.status, 1);
  assert.match(bare.stdout, /^verdict: the COMMENT verdict line does not reference "the list misses a file"/m);
});

test('verdict: a posted Question that could block holds the verdict at COMMENT', () => {
  const q = [{ tag: 'Question', title: 'is the retry bounded', file_line: 'handler.go:90', blast: 'retries', rows: [2], claims: ['c1'], could_block: true }];
  assert.equal(runDir(withVerdict({ findings: q, verdictLine: '**Verdict** — COMMENT. Turned on ledger row 2.' })).status, 0);
  const r = runDir(withVerdict({ findings: q, verdictLine: '**Verdict** — APPROVE. Turned on ledger row 2.' }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /verdict: summary\.md says APPROVE, but the findings give COMMENT: "is the retry bounded" \(row 2\) is a posted Question whose answer could block/);
  const no = runDir(withVerdict({ findings: [{ ...q[0], could_block: false }], verdictLine: '**Verdict** — APPROVE. Turned on ledger row 2.' }));
  assert.equal(no.status, 0, no.stdout);
});

test('verdict: a summary with no verdict line fails; so does a missing summary', () => {
  const none = runDir(withVerdict({ verdictLine: '**Verdict** — blocks, see below.' }));
  assert.equal(none.status, 1);
  assert.match(none.stdout, /^verdict: summary\.md states no verdict .*expected REQUEST_CHANGES/m);
  const dir = withVerdict({ verdictLine: '**Verdict** — REQUEST_CHANGES.' });
  fs.rmSync(path.join(dir, 'work', 'summary.md'));
  const missing = runDir(dir);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /^verdict: work\/summary\.md missing; expected REQUEST_CHANGES/m);
});

test('verdict: the parser is strict — "COMMENT, not APPROVE" is a COMMENT to every gate', () => {
  const r = runDir(withRuleRow('violates — dropped in the same release', { verdict: 'COMMENT, not APPROVE', findings: noBlocking }));
  assert.doesNotMatch(r.stdout, /rules: row 4 settles/, 'the rules gate does not read APPROVE off this line');
});
