#!/usr/bin/env node
// operator.mjs <input-file> <this owner/repo#N> [<other owner/repo#N> ...]
//
// Picks, from the operator's free text for a /review invocation, the part
// that belongs to one PR, and prints it (or `(none)`). The operator writes
// the way people do: shared context, then "per PR" bullets. So the text is
// cut into blocks (a bullet with its wrapped and nested lines, a heading, or
// a paragraph), and each block goes to the PRs of this invocation it names:
// none named means every PR, otherwise only those named. A PR is named as
// owner/repo#N, repo#N, or #N; a reference to a PR outside the invocation
// (say, a merged design PR) names nothing, so its block stays shared.
//
// No model is involved, so which PR sees which question is reproducible.
import fs from 'node:fs';

const [input, self, ...others] = process.argv.slice(2);
const REF = /^([^/#\s]+)\/([^#\s]+)#(\d+)$/;
if (!input || !REF.test(self ?? '') || others.some((o) => !REF.test(o))) {
  console.error('usage: operator.mjs <input-file> <this owner/repo#N> [<other owner/repo#N> ...]');
  process.exit(2);
}
const batch = [self, ...others].map((r) => { const [, owner, repo, n] = r.match(REF); return { ref: r, owner, repo, n }; });

// Which PRs of the invocation a block names.
const MENTION = /(?:([\w.-]+)\/)?([\w.-]+)?#(\d+)\b/g;
const named = (text) => {
  const hit = new Set();
  for (const [, owner, repo, n] of text.matchAll(MENTION)) {
    for (const b of batch) {
      if (b.n !== n) continue;
      if (repo && repo !== b.repo) continue;
      if (owner && owner !== b.owner) continue;
      hit.add(b.ref);
    }
  }
  return hit;
};

const BULLET = /^(\s*)([-*+]|\d+[.)])\s/;
const HEADING = /^#{1,6}\s/;
const indent = (l) => l.match(/^\s*/)[0].length;

const blocks = [];
let cur = null;
let prevBlank = true;
for (const line of fs.readFileSync(input, 'utf8').split('\n')) {
  const blank = line.trim() === '';
  const bullet = BULLET.test(line);
  const starts = !blank && (
    cur === null
    || HEADING.test(line)
    // a bullet nested deeper than the block's own bullet stays in the block
    || (bullet && !(cur.bullet && indent(line) > cur.indent))
    // a plain line after a blank line, no deeper than the block, is a new paragraph
    || (!bullet && prevBlank && indent(line) <= cur.indent));
  if (starts) { cur = { lines: [], indent: indent(line), bullet }; blocks.push(cur); }
  if (cur) cur.lines.push(line);
  prevBlank = blank;
}

const kept = blocks.filter((b) => {
  const hit = named(b.lines.join('\n'));
  return hit.size === 0 || hit.has(self);
}).map((b) => b.lines.join('\n').replace(/\s+$/, ''));

const out = kept.join('\n').trim();
process.stdout.write(`${out || '(none)'}\n`);
