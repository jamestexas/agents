#!/usr/bin/env node
// await.mjs <run> <file> [<file> ...] [--max <seconds>] [--budget <seconds>]
//
// Blocks until every named file exists (relative to <run> unless absolute)
// and touches <run>/heartbeat while it waits, so state.mjs can tell this run
// is alive. Exits 0 once all exist, or 3 when --max seconds (default 540,
// under the Bash tool's 10-minute ceiling) pass first; call it again then.
//
// --budget caps the whole wait across calls: the first call for a set of
// files records when it began (under <run>/.await/), and a call made after
// the budget is spent exits 4 and clears that record, so a re-dispatched
// phase starts a fresh budget. Without it a sub-agent that died before
// writing its file would be waited on forever.
//
// This is how the /review orchestrator waits. It must not end its turn to
// wait for a background notification: a forked skill that the harness ran in
// the foreground is finished when its turn ends, and nothing resumes it.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = Number(args[i + 1]);
  args.splice(i, 2);
  return v;
};
const max = opt('--max') ?? 540;
const budget = opt('--budget');
const [run, ...files] = args;
if (!run || files.length === 0 || !(max > 0) || (budget !== undefined && !(budget > 0))) {
  console.error('usage: await.mjs <run> <file> [<file> ...] [--max <seconds>] [--budget <seconds>]');
  process.exit(2);
}
const targets = files.map((f) => (path.isAbsolute(f) ? f : path.join(run, f)));
const heartbeat = path.join(run, 'heartbeat');
const beat = () => { try { fs.writeFileSync(heartbeat, `${new Date().toISOString()}\n`); } catch { /* run dir not made yet */ } };
const missing = () => targets.filter((t) => !fs.existsSync(t));

// One record per set of files, so the readers' wait and the explain wait
// keep separate budgets.
const key = files.join('\n').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 200);
const record = path.join(run, '.await', key);
const clear = () => fs.rmSync(record, { force: true });
let began = Date.now();
if (budget !== undefined) {
  try { began = Number(fs.readFileSync(record, 'utf8')) || began; } catch {
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, String(began));
  }
}

const start = Date.now();
let lastBeat = 0;
for (;;) {
  if (Date.now() - lastBeat >= 30_000) { beat(); lastBeat = Date.now(); }
  const left = missing();
  if (left.length === 0) {
    clear();
    beat();
    console.log(`ready: ${files.join(' ')}`);
    process.exit(0);
  }
  if (budget !== undefined && Date.now() - began >= budget * 1000) {
    clear();
    console.log(`gave up after ${Math.round((Date.now() - began) / 1000)}s (budget ${budget}s) waiting for: ${left.map((t) => path.relative(run, t)).join(' ')}`);
    process.exit(4);
  }
  if (Date.now() - start >= max * 1000) {
    console.log(`still waiting after ${max}s for: ${left.map((t) => path.relative(run, t)).join(' ')}; run await.mjs again`);
    process.exit(3);
  }
  await new Promise((r) => setTimeout(r, 2000));
}
