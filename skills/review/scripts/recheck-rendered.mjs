#!/usr/bin/env node
// recheck-rendered.mjs [--root <runs dir>] — re-run check.mjs over every run
// that rendered but was not posted, so a run rendered under an older check.mjs
// that fails a newer gate shows up after a pull instead of at preview.
//
// A run is a directory holding state.json; it is rendered-not-posted when its
// phase is "rendered" (state.mjs finish). Posted, open, abandoned and failed
// runs are skipped, and so are --fast and pinned (--at) runs, which check.mjs
// refuses by design. With no --root it walks $HUD_ROOT/projects (the run is
// the raw/ beside each PR note) and /tmp/review, whichever exist.
//
// For each run it records, in the run's state.json,
//   check_stale: { at, lines: [the failing gate lines check.mjs printed] }
// when check.mjs exits non-zero, and removes check_stale when it passes. This
// is data only: nothing here blocks or posts, and a reader (the HUD, a loop)
// may show it. state.json is otherwise state.mjs's fold of events.jsonl; the
// annotation sits outside that log, so the next state.mjs op rebuilds
// state.json without it (by then the run is posted, or `finish` re-ran
// check.mjs), and the next recheck writes it again if it still applies.
//
// Prints one line per stale run with its failing lines indented, then a
// count. Exit 0 whatever it finds; 2 on bad arguments.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const check = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check.mjs');

const args = process.argv.slice(2);
let roots = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root' && args[i + 1]) { (roots ??= []).push(args[++i]); continue; }
  console.error('usage: recheck-rendered.mjs [--root <runs dir>]...');
  process.exit(2);
}
roots ??= [path.join(process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), 'projects'), '/tmp/review'];

// A run's own subdirectories hold no runs; walking them is wasted reads.
const SKIP = new Set(['evidence', 'work', 'recheck', 'node_modules', '.git']);
const MAX_DEPTH = 10;
function runsUnder(dir, depth = 0, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  if (entries.some((e) => e.isFile() && e.name === 'state.json')) out.push(dir);
  if (depth >= MAX_DEPTH) return out;
  for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) runsUnder(path.join(dir, e.name), depth + 1, out);
  return out;
}

const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const writeJSON = (p, v) => {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n');
  fs.renameSync(tmp, p);
};

let rendered = 0;
const stale = [];
for (const run of [...new Set(roots.filter((r) => fs.existsSync(r)).flatMap((r) => runsUnder(path.resolve(r))))].sort()) {
  const statePath = path.join(run, 'state.json');
  const s = readJSON(statePath);
  if (!s || s.phase !== 'rendered' || s.mode === 'fast' || s.pinned) continue;
  rendered++;
  const r = spawnSync('node', [check, run], { encoding: 'utf8' });
  const lines = String(r.stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !/— ok$/.test(l));
  if (r.status === 0) {
    if ('check_stale' in s) { delete s.check_stale; writeJSON(statePath, s); }
    continue;
  }
  if (!lines.length) lines.push(`check.mjs exited ${r.status ?? r.signal}${r.stderr ? `: ${String(r.stderr).trim().split('\n')[0]}` : ''}`);
  writeJSON(statePath, { ...s, check_stale: { at: new Date().toISOString(), lines } });
  stale.push({ run, pr: s.pr ?? null, lines });
}

for (const { run, pr, lines } of stale) {
  console.log(`stale: ${pr ?? '(no pr)'} ${run}`);
  for (const l of lines) console.log(`  ${l}`);
}
console.log(`recheck-rendered: ${rendered} rendered run(s), ${stale.length} stale`);
