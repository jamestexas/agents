// The docs that list what the HUD has must list all of it. Each list here is
// read from the code that defines it (the dispatcher's case, jobs.mjs's KINDS)
// and checked against the doc that promises to name it, so a verb or kind
// added to the code fails this suite until the docs say so too.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { KINDS } from "../jobs.mjs";

const HUD = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(HUD, rel), "utf8");

/** Every verb `hud` dispatches, from its `case "$command" in` block. */
function verbs() {
  const src = read("hud");
  const block = src.slice(src.indexOf('case "$command" in'), src.indexOf("\nesac", src.indexOf('case "$command" in')));
  const out = [];
  for (const m of block.matchAll(/^ {4}([a-z][a-z |-]*)\)/gm)) {
    for (const v of m[1].split("|").map((s) => s.trim())) if (/^[a-z]+$/.test(v) && v !== "help") out.push(v);
  }
  return out;
}

test("the dispatcher's verbs are read from the code, not a list kept here", () => {
  const v = verbs();
  assert.ok(v.length > 20, `found only ${v.length} verbs: ${v}`);
  for (const known of ["init", "new", "job", "mail", "loop", "remote"]) assert.ok(v.includes(known), known);
});

test("README's command table names every verb hud dispatches", () => {
  const readme = read("README.md");
  const table = readme.slice(readme.indexOf("## The `hud` command"), readme.indexOf("\n## ", readme.indexOf("## The `hud` command") + 1));
  const missing = verbs().filter((v) => !new RegExp("^\\|[^|]*`hud " + v + "\\b", "m").test(table) && !table.includes(`\`hud ${v}\``));
  assert.deepEqual(missing, [], `add a row to hud/README.md's command table for: ${missing.join(", ")}`);
});

test("the --help header names every verb hud dispatches", () => {
  const src = read("hud");
  const header = src.slice(0, src.indexOf("\nset -euo pipefail"));
  const missing = verbs().filter((v) => !new RegExp(`^#   ${v}\\b`, "m").test(header));
  assert.deepEqual(missing, [], `add to the usage header at the top of hud/hud: ${missing.join(", ")}`);
});

test("JOBS.md's kinds table has a row for every kind jobs.mjs declares", () => {
  const doc = read("docs/JOBS.md");
  const missing = Object.keys(KINDS).filter((k) => !new RegExp(`^\\| \`${k}\` \\|`, "m").test(doc));
  assert.deepEqual(missing, [], `add a row to the kinds table in hud/docs/JOBS.md for: ${missing.join(", ")}`);
});
