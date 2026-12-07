import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findRuns, main } from "../scripts/elsewhere.mjs";

function tree(t, runs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "elsewhere-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, state] of Object.entries(runs)) {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    fs.writeFileSync(path.join(root, rel, "state.json"), JSON.stringify(state));
  }
  return root;
}

const run = { repo: "o/r", pr: 7, head: "h1", phase: "rendered", verdict: "APPROVE", ended: "2026-06-01T00:00:00Z" };

test("only a rendered run of this PR at this head counts, live or archived", (t) => {
  const root = tree(t, {
    "projects/a/prs/PR-7/raw": run,
    "archive/projects/b/prs/PR-7/raw": { ...run, verdict: "COMMENT" },
    "projects/c/prs/PR-7/raw": { ...run, phase: "settle" },
    "projects/d/prs/PR-7/raw": { ...run, verdict: "PRELIMINARY" },
  });
  assert.deepEqual(findRuns(root, "o/r", 7, "h1").map((r) => [r.path, r.verdict]), [
    ["projects/a/prs/PR-7/raw/state.json", "APPROVE"],
    ["archive/projects/b/prs/PR-7/raw/state.json", "COMMENT"],
  ]);
  assert.deepEqual(findRuns(root, "o/r", 7, "h2"), [], "an older head is not a review of this one");
  assert.deepEqual(findRuns(root, "o/other", 7, "h1"), [], "another repository's PR 7 is not this one");
});

test("main reports finished runs by store, and finds nothing rather than failing", async (t) => {
  const other = tree(t, { "projects/a/prs/PR-7/raw": run });
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (s) => out.push(s);
  try {
    assert.equal(await main(["o/r#7"], { listStores: async () => [{ name: "laptop", path: other }], head: () => "h1" }), 0);
    assert.equal(await main(["o/r#7"], { listStores: async () => [{ name: "laptop", path: other }], head: () => null }), 0);
    assert.equal(await main(["o/r#7", "h1"], { listStores: async () => [] }), 0);
  } finally {
    process.stdout.write = write;
  }
  assert.deepEqual(JSON.parse(out[0]).map((r) => [r.store, r.verdict]), [["laptop", "APPROVE"]]);
  assert.deepEqual(JSON.parse(out[1]), [], "no head: nothing to compare");
  assert.deepEqual(JSON.parse(out[2]), [], "no stores: nothing found");
});
