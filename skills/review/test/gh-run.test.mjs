// runGh: the one way the review scripts call gh and read what it printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGh, GH_MAX_BUFFER } from '../scripts/gh-run.mjs';

// A fake gh on PATH that prints `bytes` of JSON, as a large check-runs page does.
function fakeGh(bytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-run-'));
  const bin = path.join(dir, 'gh');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ pad: 'x'.repeat(${bytes}) }));\n`);
  fs.chmodSync(bin, 0o755);
  return { PATH: `${dir}${path.delimiter}${process.env.PATH}` };
}

test('a response over Node\'s 1 MiB default is read whole', () => {
  const env = fakeGh(2 * 1024 * 1024);
  const r = runGh(['api', 'x'], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).pad.length, 2 * 1024 * 1024);
});

test('the buffer is large enough for a commit with many check runs', () => {
  assert.ok(GH_MAX_BUFFER >= 32 * 1024 * 1024);
});

test('a spawn error is named, not reported as "exit null"', () => {
  const env = fakeGh(64 * 1024);
  const r = runGh(['api', 'x'], { env, maxBuffer: 1024 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENOBUFS/);
});
