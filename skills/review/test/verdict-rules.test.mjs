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

test('teach: only a failing check caps the verdict; running checks are listed', () => {
  const t = prompt('teach.md');
  assert.doesNotMatch(t, /failing or still pending/);
  assert.match(t, /still\s+running[\s\S]*?\bdo(es)?\s+not\s+cap/i);
  assert.match(t, /only\s+a\s+check\s+that\s+failed/i);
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
