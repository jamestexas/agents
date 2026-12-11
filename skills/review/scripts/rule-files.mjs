#!/usr/bin/env node
// rule-files.mjs <repo-dir> <base> <head> < changed-files  →  rules.json on stdout
//
// Collects the repo's rule files (AGENTS.md, CLAUDE.md) that apply to the
// changed paths: one in every directory from the root down to each changed
// file's own. Each one found is copied to rules/<path>, relative to the
// current directory.
//
// The base copy is the rule the change answers to. A PR that edits or adds a
// rule file gets its version copied to rules/head/<path> and flagged
// (`changed_in_pr`, or `at: "head-only"`), never put in the base copy's place,
// so a change cannot relax the rules it is reviewed against. The reviewer
// still sees the edit and can ask about it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const NAMES = ['AGENTS.md', 'CLAUDE.md'];
const [repo, base, head] = process.argv.slice(2);
if (!repo || !base || !head) {
  process.stderr.write('usage: rule-files.mjs <repo-dir> <base> <head> < files\n');
  process.exit(1);
}

const show = (ref, p) => {
  try {
    return execFileSync('git', ['-C', repo, 'show', `${ref}:${p}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 });
  } catch {
    return null;
  }
};

const files = fs.readFileSync(0, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
const found = new Map(); // rule path -> Set of changed files it applies to
for (const f of files) {
  const parts = f.split('/').slice(0, -1);
  for (let i = 0; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join('/');
    for (const n of NAMES) {
      const p = dir ? `${dir}/${n}` : n;
      if (!found.has(p)) found.set(p, new Set());
      found.get(p).add(f);
    }
  }
}

const write = (rel, text) => {
  fs.mkdirSync(path.dirname(rel), { recursive: true });
  fs.writeFileSync(rel, text);
};

const rules = [];
for (const [p, applies] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
  const b = show(base, p);
  const h = show(head, p);
  if (b === null && h === null) continue;
  if (b !== null) write(path.join('rules', p), b);
  const changed = h !== b;
  if (changed && h !== null) write(path.join('rules', 'head', p), h);
  rules.push({
    path: p,
    at: b !== null ? 'base' : 'head-only',
    changed_in_pr: changed,
    ...(h === null ? { removed_in_pr: true } : {}),
    applies_to: [...applies].sort(),
    copy: b !== null ? `rules/${p}` : `rules/head/${p}`,
  });
}

process.stdout.write(JSON.stringify({ base, head, names: NAMES, rules }, null, 2) + '\n');
