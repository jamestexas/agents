// The pull-request command's check and bot rules come from the review
// skill's data file (skills/review/data/checks.json), read at runtime as
// plain JSON; the command keeps built-in values for a hud installed without
// the skills beside it. The review skill pins its own scripts to the same
// file and the same examples.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CHECKS_FILE, REVIEW_GATED, ciHold, isBot, loadCheckRules, parseArgs } from "../loops/github-prs.mjs";

const DATA = JSON.parse(fs.readFileSync(CHECKS_FILE, "utf8"));
const run = (name, conclusion) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion });

test("the data file is found where the repository keeps it, and read", () => {
  assert.match(CHECKS_FILE.pathname ?? String(CHECKS_FILE), /skills\/review\/data\/checks\.json$/);
  const r = loadCheckRules();
  assert.equal(r.source, "file");
  assert.equal(REVIEW_GATED.source, new RegExp(DATA.review_gated, DATA.review_gated_flags).source);
  assert.equal(REVIEW_GATED.flags, DATA.review_gated_flags);
});

test("ciHold classifies the data file's examples and states as the file says", () => {
  for (const n of DATA.examples.review_gated) assert.equal(ciHold([run(n, "FAILURE")]), null, `${n} waits on a review`);
  for (const n of DATA.examples.not_review_gated) assert.match(ciHold([run(n, "FAILURE")]), /checks failing/, n);
  for (const s of DATA.failing_states) assert.match(ciHold([run("build", s)]), /checks failing: build/, s);
  for (const s of DATA.passing_states) assert.equal(ciHold([run("build", s)]), null, s);
  assert.match(ciHold([run("build", "STALE")]), /still running/, "a state in neither list is not settled");
});

test("bots: the data file's login rule, the Bot type, and an entry with no author", () => {
  for (const login of DATA.examples.bot) assert.equal(isBot({ login, __typename: "User" }), true, login);
  for (const login of DATA.examples.person) assert.equal(isBot({ login, __typename: "User" }), false, login);
  assert.equal(isBot({ login: "octo-cat", __typename: "Bot" }), true, "GraphQL's own type");
  // The one intended difference from the review skill's bots.mjs: GitHub
  // returns no author for a deleted account, and an entry nobody can be named
  // for is no person who answered, so it never re-arms a follow-up.
  assert.equal(isBot(null), true);
  assert.equal(isBot(undefined), true);
});

test("without the data file (hud installed alone) the built-in values classify the same examples the same way", () => {
  const r = loadCheckRules(new URL("file:///nonexistent/checks.json"));
  assert.equal(r.source, "builtin");
  for (const n of DATA.examples.review_gated) assert.equal(r.reviewGated.test(n), true, n);
  for (const n of DATA.examples.not_review_gated) assert.equal(r.reviewGated.test(n), false, n);
  assert.deepEqual([...r.failing].sort(), [...DATA.failing_states].sort());
  assert.deepEqual([...r.passing].sort(), [...DATA.passing_states].sort());
  for (const l of DATA.examples.bot) assert.equal(r.botLogin.test(l), true, l);
  for (const l of DATA.examples.person) assert.equal(r.botLogin.test(l), false, l);
});

test("an edited data file changes the rules: they are read, not mirrored; a broken field keeps its built-in", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hud-checks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "checks.json");
  fs.writeFileSync(file, JSON.stringify({ ...DATA, review_gated: "^merge-queue$", failing_states: ["FAILURE"], bot_login_suffixes: ["-robot"], bot_login_names: ["buildkeeper"] }));
  const r = loadCheckRules(file);
  assert.equal(r.source, "file");
  assert.equal(r.reviewGated.test("merge-queue"), true);
  assert.equal(r.reviewGated.test("codeowners"), false);
  assert.deepEqual([...r.failing], ["FAILURE"]);
  assert.equal(r.botLogin.test("deploy-robot"), true);
  assert.equal(r.botLogin.test("buildkeeper-two"), true);
  assert.equal(r.botLogin.test("helper[bot]"), false);
  fs.writeFileSync(file, JSON.stringify({ review_gated: "(", failing_states: "FAILURE" }));
  const broken = loadCheckRules(file);
  assert.equal(broken.reviewGated.test("codeowners"), true, "an invalid regex keeps the built-in");
  assert.ok(broken.failing.has("STARTUP_FAILURE"), "a non-list keeps the built-in");
  fs.writeFileSync(file, "{oops");
  assert.equal(loadCheckRules(file).source, "builtin");
});

test("--review-gated still overrides the data file", () => {
  const { opts } = parseArgs(["--query", "is:open is:pr", "--ci", "--review-gated", "^merge-queue$"], {});
  assert.equal(opts.reviewGated.test("merge-queue"), true);
  assert.equal(ciHold([run("codeowners", "FAILURE")], opts.reviewGated) !== null, true, "codeowners counts as an ordinary check under the override");
  assert.equal(parseArgs(["--query", "is:open is:pr"], {}).opts.reviewGated, REVIEW_GATED, "no flag: the data file's rule");
});
