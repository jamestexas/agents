#!/usr/bin/env node
// await.mjs <run> <file> [<file> ...] [--max <seconds>]
//
// Blocks until every named file exists (relative to <run> unless absolute)
// and touches <run>/heartbeat while it waits, so state.mjs can tell this run
// is alive. Exits 0 once all exist, or 3 when --max seconds (default 540,
// under the Bash tool's 10-minute ceiling) pass first; call it again then.
//
// This is how the /review orchestrator waits. It must not end its turn to
// wait for a background notification: a forked skill that the harness ran in
// the foreground is finished when its turn ends, and nothing resumes it.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
let max = 540;
const i = args.indexOf('--max');
if (i !== -1) { max = Number(args[i + 1]); args.splice(i, 2); }
const [run, ...files] = args;
if (!run || files.length === 0 || !(max > 0)) {
  console.error('usage: await.mjs <run> <file> [<file> ...] [--max <seconds>]');
  process.exit(2);
}
const targets = files.map((f) => (path.isAbsolute(f) ? f : path.join(run, f)));
const heartbeat = path.join(run, 'heartbeat');
const beat = () => { try { fs.writeFileSync(heartbeat, `${new Date().toISOString()}\n`); } catch { /* run dir not made yet */ } };
const missing = () => targets.filter((t) => !fs.existsSync(t));

const start = Date.now();
let lastBeat = 0;
for (;;) {
  if (Date.now() - lastBeat >= 30_000) { beat(); lastBeat = Date.now(); }
  const left = missing();
  if (left.length === 0) {
    beat();
    console.log(`ready: ${files.join(' ')}`);
    process.exit(0);
  }
  if (Date.now() - start >= max * 1000) {
    console.log(`still waiting after ${max}s for: ${left.map((t) => path.relative(run, t)).join(' ')}; run await.mjs again`);
    process.exit(3);
  }
  await new Promise((r) => setTimeout(r, 2000));
}
