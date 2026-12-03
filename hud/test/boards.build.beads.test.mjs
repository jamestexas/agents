// The `beads` block: rows and dependency edges from an rsry store. The store
// is a recorded `rsry bead export --jsonl` fixture behind an injected runner,
// never a live rsry. Ids and titles are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import { validateBoard } from "../boards.mjs";
import { SPEC_SCHEMA, buildBoard } from "../boards-build.mjs";

const NOW = () => new Date("2026-03-04T05:06:07.890Z");

const EXPORT = [
  { schema_version: 1, id: "demo-aaa001", title: "The epic", status: "open", issue_type: "epic", dependencies: [] },
  { schema_version: 1, id: "demo-aaa002", title: "First step", status: "done", issue_type: "task", dependencies: ["demo-aaa009"] },
  { schema_version: 1, id: "demo-aaa003", title: "Second step", status: "in_progress", issue_type: "feature", dependencies: ["demo-aaa002"] },
  { schema_version: 1, id: "demo-aaa004", title: "Third step", status: "blocked", issue_type: "bug", dependencies: ["demo-aaa002", "demo-aaa003"] },
  { schema_version: 1, id: "demo-aaa009", title: "Off the board", status: "done", issue_type: "task", dependencies: [] },
].map((b) => JSON.stringify(b)).join("\n") + "\n";

function recorder(stdout = EXPORT) {
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts?.cwd });
    if (stdout instanceof Error) throw stdout;
    return stdout;
  };
  return { run, calls };
}

const spec = (block = {}, extra = {}) => ({
  schema: SPEC_SCHEMA,
  title: "Demo",
  columns: [{ id: "status", label: "Status" }, { id: "type", label: "Type" }, { id: "loe", label: "LoE" }],
  blocks: [{ kind: "beads", checkout: "~/src/demo", ids: ["demo-aaa001", "demo-aaa002", "demo-aaa003", "demo-aaa004"], epic: "demo-aaa001", cells: { status: "status", type: "issue_type" }, ...block }],
  ...extra,
});

test("a beads block lists the named beads in order, with mapped status and the chosen cells", async () => {
  const { run } = recorder();
  const { doc, warnings } = await buildBoard(spec(), { specRef: "s", now: NOW, run });
  assert.deepEqual(validateBoard(doc).errors, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(doc.rows.map((r) => [r.id, r.label, r.status, r.sub]), [
    ["demo-aaa001", "The epic", "Open", "epic"],
    ["demo-aaa002", "First step", "Done", "part of demo-aaa001"],
    ["demo-aaa003", "Second step", "In Progress", "part of demo-aaa001"],
    ["demo-aaa004", "Third step", "Blocked", "part of demo-aaa001"],
  ]);
  const third = doc.rows[3].cells;
  assert.deepEqual(third.status, { value: "Blocked", chip: "blocked", source: "rsry bead export --jsonl --status all in ~/src/demo" });
  assert.equal(third.type.value, "bug");
  assert.ok(doc.sources.some((s) => s.kind === "beads" && s.at === "2026-03-04T05:06:07Z"));
});

test("dependencies between listed beads become edges; one on an unlisted bead is left off", async () => {
  const { run } = recorder();
  const { doc, warnings } = await buildBoard(spec(), { specRef: "s", now: NOW, run });
  assert.deepEqual(doc.edges, [
    { from: "demo-aaa002", to: "demo-aaa003", kind: "dep" },
    { from: "demo-aaa002", to: "demo-aaa004", kind: "dep" },
    { from: "demo-aaa003", to: "demo-aaa004", kind: "dep" },
  ]);
  assert.deepEqual(warnings, []);
});

test("the store is read with export --jsonl in the named checkout, ~ expanded", async () => {
  const { run, calls } = recorder();
  await buildBoard(spec(), { specRef: "s", now: NOW, run });
  assert.deepEqual(calls, [{ cmd: "rsry", args: ["bead", "export", "--jsonl", "--status", "all"], cwd: path.join(os.homedir(), "src/demo") }]);
});

test("when rsry cannot run, every row says Unknown and the build still succeeds", async () => {
  const { run } = recorder(new Error("spawn rsry ENOENT"));
  const { doc, warnings } = await buildBoard(spec(), { specRef: "s", now: NOW, run });
  assert.deepEqual(validateBoard(doc).errors, []);
  assert.ok(doc.rows.every((r) => r.status === "Unknown: rsry unavailable"));
  assert.match(doc.rows[0].cells.status.source, /failed: spawn rsry ENOENT/);
  assert.deepEqual(doc.edges, []);
  assert.match(warnings.join("\n"), /rsry unavailable \(spawn rsry ENOENT\); 4 rows marked Unknown/);
});

test("an id the store does not hold is an Unknown row and a warning, not a failed build", async () => {
  const { run } = recorder();
  const { doc, warnings } = await buildBoard(spec({ ids: ["demo-aaa002", "demo-zzz999"] }), { specRef: "s", now: NOW, run });
  assert.equal(doc.rows.find((r) => r.id === "demo-zzz999").status, "Unknown: not in the bead store");
  assert.match(warnings.join("\n"), /demo-zzz999 is not in the store of ~\/src\/demo/);
});

test("a later rows block adds hand-kept cells to bead rows by id", async () => {
  const { run } = recorder();
  const s = spec();
  s.blocks.push({ kind: "rows", rows: [{ id: "demo-aaa003", cells: { loe: { value: "2d" } } }] });
  const { doc } = await buildBoard(s, { specRef: "specs/demo.json", now: NOW, run });
  const row = doc.rows.find((r) => r.id === "demo-aaa003");
  assert.equal(row.label, "Second step");
  assert.equal(row.cells.status.value, "In Progress");
  assert.deepEqual(row.cells.loe, { value: "2d", source: "hand-kept in specs/demo.json" });
});

test("a beads block with a missing checkout, no ids or an unknown key is refused by name", async () => {
  const { run } = recorder();
  await assert.rejects(buildBoard(spec({ checkout: "" }), { specRef: "s", run }), /blocks\[0\] \(beads\): checkout must name/);
  await assert.rejects(buildBoard(spec({ ids: [] }), { specRef: "s", run }), /blocks\[0\] \(beads\): ids must be a non-empty list/);
  await assert.rejects(buildBoard(spec({ repo: "x" }), { specRef: "s", run }), /blocks\[0\] \(beads\): unknown key "repo"/);
});
