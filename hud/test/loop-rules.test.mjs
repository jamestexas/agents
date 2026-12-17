// The pull-request command's skip/hold policy is one ordered table, first
// match wins. Its order is the policy, so the ids are pinned here: a reorder,
// an addition or a removal is a visible diff in this file.

import { test } from "node:test";
import assert from "node:assert/strict";

import { RULES } from "../loops/github-prs.mjs";

test("RULES: the pull-request skip/hold rules, in precedence order", () => {
  assert.deepEqual(
    RULES.map((r) => r.id),
    [
      "draft",
      "own",
      "reviewed-by-you-at-head",
      "bot-over-limit",
      "yours-to-lift",
      "asked-changes-requested",
      "asked",
      "reviewed-at-head-waiting-on-you",
      "reviewed-at-head",
    ],
  );
});

test("RULES: each rule has a why, a when and a then", () => {
  for (const r of RULES) {
    assert.equal(typeof r.why, "string", r.id);
    assert.ok(r.why.trim().length > 0, `${r.id} has an empty why`);
    assert.equal(typeof r.when, "function", r.id);
    assert.equal(typeof r.then, "function", r.id);
  }
  assert.equal(new Set(RULES.map((r) => r.id)).size, RULES.length, "rule ids are unique");
});
