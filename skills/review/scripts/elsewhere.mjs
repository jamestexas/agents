#!/usr/bin/env node
// elsewhere.mjs — finished reviews of this pull request at this head in the
// HUD's read-only stores: another machine's synced tree, a shared tree. Run
// before phase 1, so a PR already reviewed somewhere you can see is not paid
// for twice.
//
//   elsewhere.mjs <owner/repo#N> [<head>]
//
// Prints a JSON array, one entry per finished run found: { store, path, head,
// verdict, ended, started }. Empty when there is none, when no head can be
// told, or when the HUD's machinery cannot be found: the check is a saving,
// never a gate, so anything it cannot do is "found nothing" and the review
// goes ahead. Without <head>, asks GitHub for the current one through `gh`.
//
// Only this pull request at this head counts, and only a run that rendered a
// verdict: a run still in progress, one at an older head, or a --fast first
// look (PRELIMINARY) is not a review of what is there now.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REF = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;

/** Finished runs of repo#pr at head under one tree's projects/ and archive/projects/. */
export function findRuns(root, repo, pr, head) {
  const out = [];
  for (const base of ['projects', 'archive/projects']) {
    let projects;
    try {
      projects = fs.readdirSync(path.join(root, base), { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const p of projects) {
      const file = path.join(root, base, p.name, 'prs', `PR-${pr}`, 'raw', 'state.json');
      let s;
      try {
        s = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      // A --fast run renders too, but PRELIMINARY is a first look, not a review.
      if (s.repo !== repo || Number(s.pr) !== Number(pr) || s.head !== head || s.phase !== 'rendered' || s.verdict === 'PRELIMINARY') continue;
      out.push({ path: path.relative(root, file), head: s.head, verdict: s.verdict ?? null, ended: s.ended ?? null, started: s.started ?? null });
    }
  }
  return out;
}

/** The HUD's read-only stores, through the HUD's own resolver when it is reachable. */
async function stores(root) {
  // The skill lives beside the HUD in one checkout: skills/review/scripts/ -> hud/.
  const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
  const server = path.resolve(here, '..', '..', '..', 'hud', 'server.mjs');
  if (!fs.existsSync(server)) return [];
  try {
    const { readStores } = await import(pathToFileURL(server).href);
    return readStores(root).stores;
  } catch {
    return [];
  }
}

function currentHead(repo, pr) {
  const r = spawnSync('gh', ['pr', 'view', String(pr), '-R', repo, '--json', 'headRefOid', '-q', '.headRefOid'], { encoding: 'utf8', timeout: 60000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

export async function main(argv, { root = process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), listStores = stores, head: headOf = currentHead } = {}) {
  const [ref, given] = argv;
  const m = REF.exec(ref ?? '');
  if (!m) {
    process.stderr.write('usage: elsewhere.mjs <owner/repo#N> [<head>]\n');
    return 2;
  }
  const [, repo, pr] = m;
  const head = given || headOf(repo, pr);
  const found = [];
  if (head) {
    for (const st of await listStores(root)) {
      for (const run of findRuns(st.path, repo, pr, head)) found.push({ store: st.name, ...run });
    }
  }
  process.stdout.write(JSON.stringify(found) + '\n');
  return 0;
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => (process.exitCode = code));
}
