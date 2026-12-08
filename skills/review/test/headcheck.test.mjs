// state.mjs phase stops a review whose PR head moved while it ran, so the
// rest of the run is not spent on a commit that is no longer the PR. GitHub is
// a stub `gh` on PATH; fixtures are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const state = path.join(here, '..', 'scripts', 'state.mjs');

function setup(liveHead) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-head-'));
  const dir = path.join(base, 'run');
  fs.cpSync(path.join(here, 'fixtures', 'good'), dir, { recursive: true });
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  // The stub answers `gh pr view ... -q .headRefOid` with liveHead, and fails when there is none.
  fs.writeFileSync(path.join(bin, 'gh'), liveHead ? `#!/bin/sh\necho ${liveHead}\n` : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = { ...process.env, HUD_ROOT: path.join(base, 'hud'), HOME: base, PATH: `${bin}:/usr/bin:/bin` };
  const run = (...args) => spawnSync(process.execPath, [state, dir, ...args], { encoding: 'utf8', env });
  assert.equal(run('init', 'viewer=v').status, 0);
  return run;
}

test('a phase boundary refuses to go on once the PR head has moved', () => {
  const r = setup('def456')('phase', 'questions');
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /head moved from abc123 to def456/);
  assert.match(r.stderr, /abandon/);
});

test('an unmoved head, or a head that cannot be checked, lets the phase start', () => {
  assert.equal(setup('abc123')('phase', 'questions').status, 0);
  assert.equal(setup(null)('phase', 'questions').status, 0, 'gh failing is not a reason to stop');
});
