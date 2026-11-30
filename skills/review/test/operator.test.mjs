import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'scripts', 'operator.mjs');
const split = (text, ...refs) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-op-')), 'in.md');
  fs.writeFileSync(f, text);
  const r = spawnSync(process.execPath, [script, f, ...refs], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

// The shape operators actually write: shared context with wrapped bullets,
// then one bullet per PR, one of which wraps onto a second line.
const INPUT = `Context for all four (verify against the code, don't assume):
  - Design: docs/egress.md on mono
  main (#89255 merged).
  - Decided: route B.

  Per PR:
  - mono#90916 (ready, docs): does the 1h35m claim hold? Check §3
  records B.
  - mono#91017 (draft): is the role insert-only?
    - and is no key created in Terraform?
  - egress-poc#1 (+4448): constant-time compare?
  - chainguard-dev/mono#91001: zone authority, see also infra#6070 zone.

  Read-only. Don't post.
`;
const BATCH = ['chainguard-dev/mono#90916', 'chainguard-dev/mono#91017', 'chainguard-dev/mono#91001', 'chainguard-dev/egress-poc#1'];
const forPR = (ref) => split(INPUT, ref, ...BATCH.filter((r) => r !== ref));

test('a PR gets the shared context and only its own bullets, wrapped lines included', () => {
  const out = forPR('chainguard-dev/mono#90916');
  assert.match(out, /Design: docs\/egress.md on mono\n {2}main \(#89255 merged\)/, 'wrapped shared bullet kept whole');
  assert.match(out, /Decided: route B/);
  assert.match(out, /mono#90916 \(ready, docs\): does the 1h35m claim hold\? Check §3\n {2}records B\./, 'wrapped PR bullet kept whole');
  assert.doesNotMatch(out, /insert-only|constant-time|zone authority/);
  assert.match(out, /Read-only\. Don't post\./, 'run instructions are shared; the prompt skips them');
});

test('a nested bullet goes with its parent PR', () => {
  const out = forPR('chainguard-dev/mono#91017');
  assert.match(out, /is the role insert-only\?\n {4}- and is no key created in Terraform\?/);
  assert.doesNotMatch(out, /1h35m/);
});

test('repo#N and a full owner/repo#N both name a PR; a PR outside the batch names nothing', () => {
  assert.match(forPR('chainguard-dev/egress-poc#1'), /constant-time compare/);
  const out = forPR('chainguard-dev/mono#91001');
  assert.match(out, /zone authority, see also infra#6070 zone/, 'infra#6070 is not in the batch, so it does not move the block');
  assert.match(out, /#89255 merged/, 'a merged design PR leaves its block shared');
});

test('#N alone names a batch PR only when the number matches', () => {
  const out = split('- #12: question A\n- #13: question B\n- background\n', 'o/r#12', 'o/r#13');
  assert.match(out, /question A/);
  assert.doesNotMatch(out, /question B/);
  assert.match(out, /background/);
});

test('a block naming two PRs goes to both', () => {
  const text = '- compare o/a#1 with o/b#2\n- only o/b#2\n';
  assert.match(split(text, 'o/a#1', 'o/b#2'), /compare/);
  assert.doesNotMatch(split(text, 'o/a#1', 'o/b#2'), /only o\/b#2/);
});

test('empty input prints (none)', () => {
  assert.equal(split('\n\n', 'o/r#1'), '(none)\n');
});

test('a bad ref is refused', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-op-')), 'in.md');
  fs.writeFileSync(f, 'x');
  assert.equal(spawnSync(process.execPath, [script, f, 'not-a-ref']).status, 2);
});

const check = path.join(here, '..', 'scripts', 'check.mjs');
const goodRun = () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-opck-')), 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  return dir;
};
const ledgerGate = (dir) => spawnSync(process.execPath, [check, dir], { encoding: 'utf8' }).stdout.split('\n').find((l) => l.includes('ledger'));

test('check.mjs: operator input with no (operator) row fails the ledger gate', () => {
  const dir = goodRun();
  assert.doesNotMatch(ledgerGate(dir), /operator/, 'no operator.md: gate unchanged');
  fs.writeFileSync(path.join(dir, 'operator.md'), '(none)\n');
  assert.doesNotMatch(ledgerGate(dir), /no ledger row/, '(none) needs no operator row');
  fs.writeFileSync(path.join(dir, 'operator.md'), '- is the role insert-only?\n');
  assert.match(ledgerGate(dir), /operator.md has input but no ledger row starts with \(operator\)/);
});

test('check.mjs: an (operator) row satisfies the gate and is counted', () => {
  const dir = goodRun();
  fs.writeFileSync(path.join(dir, 'operator.md'), '- does the guard run first?\n');
  const p = path.join(dir, 'work', 'ledger.md');
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('| 1 | Does the new guard', '| 1 | (operator) Does the new guard'));
  assert.match(ledgerGate(dir), /1 from the operator/);
});
