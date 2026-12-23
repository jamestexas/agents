// SKILL.md is the part of /review that no token-free test covers: the scripts
// are tested, the procedure a model follows from prose is not. So the prose is
// held to its size. Each `## ` section has a word ceiling in
// fixtures/skill-ceiling.json and may not outgrow it: a new step belongs in a
// script the procedure already calls, not in more procedure. Words, not lines,
// so re-wrapping a paragraph neither trips a ceiling nor hides growth under it.
//
// A ceiling also follows its section down. One more than a tenth above the
// section is stale and fails, so what a cut removed cannot quietly grow back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const skillFile = path.resolve(import.meta.dirname, '../SKILL.md');
const ceilingFile = path.join(import.meta.dirname, 'fixtures/skill-ceiling.json');
const TOP = '(before the first ## heading)';
const STALE = 0.9; // a ceiling is stale once its section is under this share of it

/** The `## ` sections of a markdown text, in order, with their word counts. A heading inside a code fence is content. */
function sections(text) {
  const out = [{ title: TOP, words: 0 }];
  let fence = null;
  for (const line of text.split('\n')) {
    const mark = line.match(/^\s*(`{3,}|~{3,})/)?.[1][0];
    if (mark && fence === null) fence = mark;
    else if (mark && mark === fence) fence = null;
    else if (fence === null && line.startsWith('## ')) out.push({ title: line.slice(3).trim(), words: 0 });
    out.at(-1).words += line.split(/\s+/).filter(Boolean).length;
  }
  return out;
}

/** Where measured sections and their ceilings disagree, one line each; empty when every ceiling holds. */
function problems(measured, ceilings) {
  const out = [];
  const seen = new Set();
  for (const { title, words } of measured) {
    if (seen.has(title)) {
      out.push(`two sections are titled "${title}"; ceilings go by title, so one needs another name`);
      continue;
    }
    seen.add(title);
    const ceiling = ceilings[title];
    if (ceiling === undefined) out.push(`"${title}" (${words} words) has no ceiling: a new section is new prose`);
    else if (!Number.isInteger(ceiling) || ceiling < 1) out.push(`the ceiling for "${title}" is ${JSON.stringify(ceiling)}, not a count of words`);
    else if (words > ceiling) out.push(`"${title}" is ${words} words, ${words - ceiling} over its ceiling of ${ceiling}`);
    else if (words < ceiling * STALE) out.push(`"${title}" is ${words} words, more than a tenth under its ceiling of ${ceiling}: lower the ceiling to ${words}`);
  }
  for (const title of Object.keys(ceilings)) if (!seen.has(title)) out.push(`the ceiling for "${title}" names no section: remove or rename it`);
  return out;
}

const RULE = [
  'The procedure in SKILL.md is the part of /review no test covers, so it may not grow unseen.',
  'A new step belongs in a script the procedure already calls; failing that, cut elsewhere in',
  'the section. Raise a ceiling only when the prose has to be there, and say why in the pull',
  'request. When a section shrinks by more than a tenth, its ceiling comes down to match.',
].join('\n');

test('no section of SKILL.md has outgrown its ceiling, and no ceiling is stale', () => {
  const { unit, sections: ceilings } = JSON.parse(fs.readFileSync(ceilingFile, 'utf8'));
  assert.equal(unit, 'words');
  const found = problems(sections(fs.readFileSync(skillFile, 'utf8')), ceilings);
  assert.ok(!found.length, `SKILL.md and test/fixtures/skill-ceiling.json disagree:\n${found.map((p) => `  - ${p}`).join('\n')}\n${RULE}`);
});

// The checker itself, on text small enough to count by hand.
const doc = ['intro one two', '## A', 'a1 a2 a3 a4 a5 a6 a7 a8 a9 a10', '### still A', 'a11', '## B', 'b1 b2'].join('\n');
const held = { [TOP]: 3, A: 16, B: 4 };

test('sections are split at ## headings only, and a heading inside a code fence is content', () => {
  assert.deepEqual(sections(doc), [{ title: TOP, words: 3 }, { title: 'A', words: 16 }, { title: 'B', words: 4 }]);
  const fenced = ['## A', 'one', '```markdown', '## not a section', '```', '~~~', '```', '## nor this', '~~~', '## B', 'two'].join('\n');
  assert.deepEqual(sections(fenced).map((s) => s.title), [TOP, 'A', 'B']);
  assert.equal(sections(fenced)[1].words, 2 + 1 + 1 + 4 + 1 + 1 + 1 + 3 + 1); // one term per line of A
});

test('re-wrapping a section changes nothing; one more word fails and says by how much', () => {
  assert.deepEqual(problems(sections(doc), held), []);
  assert.deepEqual(problems(sections(doc.replace('a1 a2 a3', 'a1\na2\n   a3')), held), []);
  assert.deepEqual(problems(sections(doc.replace('b1 b2', 'b1 b2 b3')), held), ['"B" is 5 words, 1 over its ceiling of 4']);
});

test('a cut of more than a tenth must lower the ceiling; a smaller one need not', () => {
  assert.deepEqual(problems(sections(doc), { ...held, A: 17 }), []);
  assert.deepEqual(problems(sections(doc), { ...held, A: 18 }), ['"A" is 16 words, more than a tenth under its ceiling of 18: lower the ceiling to 16']);
});

test('a section without a ceiling, a ceiling without a section and a repeated title all fail', () => {
  assert.deepEqual(problems(sections(`${doc}\n## C\nc1`), held), ['"C" (3 words) has no ceiling: a new section is new prose']);
  assert.deepEqual(problems(sections(doc), { ...held, Gone: 9 }), ['the ceiling for "Gone" names no section: remove or rename it']);
  assert.deepEqual(problems(sections(`${doc}\n## A\nagain`), held), ['two sections are titled "A"; ceilings go by title, so one needs another name']);
  assert.deepEqual(problems(sections(doc), { ...held, B: '4' }), ['the ceiling for "B" is "4", not a count of words']);
});
