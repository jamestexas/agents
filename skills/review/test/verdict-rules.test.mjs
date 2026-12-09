// The verdict rules the model phases follow live in prompt text, so these
// pin the text: a pending check never caps, reviewer-only and already-raised
// findings never decide the verdict, and triage marks both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const prompt = (f) => fs.readFileSync(path.join(here, '..', 'prompts', f), 'utf8');
const skill = fs.readFileSync(path.join(here, '..', 'SKILL.md'), 'utf8');

test('teach: checks never change the verdict; a failed check is named, and the post-time cap is post.mjs\'s', () => {
  const t = prompt('teach.md');
  assert.doesNotMatch(t, /an APPROVE\s+becomes COMMENT/);
  assert.match(t, /Checks do not change the verdict: decide it on the code/);
  assert.match(t, /`post\.mjs` decides it[\s\S]*?`failed_checks`/);
  assert.match(t, /still\s+running[\s\S]*?\bdo(es)?\s+not\s+cap/i);
  assert.match(t, /only\s+a\s+check\s+that\s+failed/i);
});

test('teach drafts work/post.md with the policy; SKILL.md waits for it and runs check.mjs before finish', () => {
  const t = prompt('teach.md');
  assert.match(t, /Write four files/);
  assert.match(t, /`\{\{WORK\}\}\/post\.md`[\s\S]*?\{\{POLICY\}\}/);
  assert.match(skill, /await\.mjs <run> work\/summary\.md work\/post\.md/);
  assert.match(skill, /`check\.mjs` runs before `finish`/);
});

test('SKILL.md: the check cap is applied at post time only', () => {
  assert.match(skill, /phase 6 never caps it/);
});

test('teach: reviewer-only and already-raised findings do not decide the verdict', () => {
  const t = prompt('teach.md');
  assert.match(t, /`audience: "reviewer"`/);
  assert.match(t, /never\s+decides?\s+the\s+verdict/i);
  assert.match(t, /postable\.json/);
});

test('triage: marks sibling sequencing reviewer-only and records raised_in for a thread it matches', () => {
  const t = prompt('triage.md');
  assert.match(t, /"audience":"reviewer"/);
  assert.match(t, /merge order|sequencing/i);
  assert.match(t, /"raised_in"/);
});

test('SKILL.md: phase 7 posts from postable.json and pending checks do not cap', () => {
  assert.match(skill, /postable\.mjs/);
  assert.doesNotMatch(skill, /a check is failing or pending, or the checks probe is\s+UNAVAILABLE, so the verdict is capped/);
});

test('teach: an open already-raised blocker caps the verdict at COMMENT, and the TL;DR takes the "mostly good, but" shape', () => {
  const t = prompt('teach.md');
  assert.match(t, /Blocking whose thread is still open[\s\S]*?caps the verdict at COMMENT/);
  assert.match(t, /"mostly good, but"[\s\S]*?what held[\s\S]*?who raised it[\s\S]*?route to approval/);
});

test('triage: raised_in false overrules a line-only thread match', () => {
  assert.match(prompt('triage.md'), /"raised_in": false/);
});

test('SKILL.md: a COMMENT body keeps the "mostly good, but" shape', () => {
  assert.match(skill, /"mostly good, but" shape/);
});
