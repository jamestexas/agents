// Board specs: `hud board build` turns a spec of blocks into a hud.board/1
// document. These cover the core and the hand-kept blocks; each source block
// (beads, lectio, gh, git) has its own test file. Fixtures are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BOARD_SCHEMA, checkBoards, validateBoard } from "../boards.mjs";
import { SPEC_SCHEMA, buildBoard, specPath } from "../boards-build.mjs";

const BOARDS_CLI = path.join(import.meta.dirname, "..", "boards.mjs");
const NOW = () => new Date("2026-03-04T05:06:07.890Z");

const spec = (extra = {}) => ({
  schema: SPEC_SCHEMA,
  title: "Detail",
  layout: "LR",
  group_by: "lane",
  columns: [{ id: "lane", label: "Lane" }, { id: "owner", label: "Owner" }],
  blocks: [
    {
      kind: "rows",
      rows: [
        { id: "A", label: "Step a", status: "Done", cells: { lane: { value: "build" }, owner: { value: "me", source: "the design doc" } } },
        { id: "B", label: "Step b", status: "Todo", cells: { lane: { value: "build" } } },
      ],
    },
    { kind: "edges", edges: [{ from: "A", to: "B" }, { from: "B", to: "A", why: "b feeds back into a" }] },
  ],
  ...extra,
});

test("a spec of hand blocks builds a board the validator accepts", async () => {
  const { doc, warnings } = await buildBoard(spec(), { specRef: "specs/detail.json", now: NOW });
  assert.deepEqual(validateBoard(doc).errors, []);
  assert.deepEqual(warnings, []);
  assert.equal(doc.schema, BOARD_SCHEMA);
  assert.equal(doc.generated, "2026-03-04T05:06:07Z");
  assert.deepEqual(doc.rows.map((r) => r.id), ["A", "B"]);
  assert.equal(doc.layout, "LR");
  assert.equal(doc.group_by, "lane");
});

test("a hand-kept cell says so, and a cell with its own source keeps it", async () => {
  const { doc } = await buildBoard(spec(), { specRef: "specs/detail.json", now: NOW });
  const a = doc.rows.find((r) => r.id === "A");
  assert.equal(a.cells.lane.source, "hand-kept in specs/detail.json");
  assert.equal(a.cells.owner.source, "the design doc");
  assert.ok(doc.sources.some((s) => s.kind === "config" && s.ref === "hand-kept in specs/detail.json"));
});

test("an edge with a why is inferred, one without is a dependency", async () => {
  const { doc } = await buildBoard(spec(), { specRef: "s", now: NOW });
  assert.deepEqual(doc.edges, [
    { from: "A", to: "B", kind: "dep" },
    { from: "B", to: "A", kind: "inferred", why: "b feeds back into a" },
  ]);
});

test("an edge to a row no block produced is dropped with a warning, not a broken board", async () => {
  const s = spec();
  s.blocks[1].edges.push({ from: "A", to: "GONE" });
  const { doc, warnings } = await buildBoard(s, { specRef: "s", now: NOW });
  assert.equal(doc.edges.length, 2);
  assert.match(warnings.join("\n"), /edge A -> GONE dropped: no row "GONE"/);
});

test("a later block naming the same row adds to it instead of duplicating it", async () => {
  const s = spec();
  s.blocks.push({ kind: "rows", rows: [{ id: "B", label: "Step b", status: "In Progress", cells: { owner: { value: "you" } } }] });
  const { doc } = await buildBoard(s, { specRef: "s", now: NOW });
  const b = doc.rows.filter((r) => r.id === "B");
  assert.equal(b.length, 1);
  assert.equal(b[0].status, "In Progress");
  assert.equal(b[0].cells.lane.value, "build");
  assert.equal(b[0].cells.owner.value, "you");
});

test("parent, tags, notes and external rows pass through", async () => {
  const s = spec({ parent: { board: "overview", row: "T-1" }, tags: ["x"], notes: [{ title: "Read me", items: ["one"] }] });
  s.blocks[0].rows.push({ id: "T-2", label: "Second item", external: true });
  const { doc } = await buildBoard(s, { specRef: "s", now: NOW });
  assert.deepEqual(doc.parent, { board: "overview", row: "T-1" });
  assert.deepEqual(doc.tags, ["x"]);
  assert.equal(doc.notes[0].title, "Read me");
  assert.equal(doc.rows.find((r) => r.id === "T-2").external, true);
});

test("a spec with an unknown key, block kind or schema is refused by name", async () => {
  await assert.rejects(buildBoard(spec({ colour: "red" }), { specRef: "s" }), /unknown key "colour"/);
  await assert.rejects(buildBoard(spec({ blocks: [{ kind: "nope" }] }), { specRef: "s" }), /blocks\[0\]: unknown kind "nope"/);
  await assert.rejects(buildBoard(spec({ schema: "x" }), { specRef: "s" }), /schema must be "hud.board-spec\/1"/);
});

test("a spec whose result the validator refuses fails the build with the validator's errors", async () => {
  const s = spec();
  s.blocks[0].rows[0].cells.nocolumn = { value: 1 };
  await assert.rejects(buildBoard(s, { specRef: "s" }), /rows\[0\]\.cells\.nocolumn: no such column/);
});

test("hud board build writes the board from projects/<p>/specs/<b>.json and check accepts the tree", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-build-"));
  const write = (rel, doc) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), JSON.stringify(doc));
  };
  write("projects/demo/boards/overview.json", {
    schema: BOARD_SCHEMA, title: "Overview", generated: "2026-01-02T03:04:05Z",
    rows: [{ id: "T-1", label: "First item" }, { id: "T-2", label: "Second item" }],
  });
  const s = spec({ parent: { board: "overview", row: "T-1" } });
  s.blocks[0].rows.push({ id: "T-2", label: "Second item", external: true });
  write(path.relative(root, specPath(root, "demo", "detail")), s);

  const r = spawnSync(process.execPath, [BOARDS_CLI, "build", "demo/detail", "--root", root], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /wrote projects\/demo\/boards\/detail\.md/);
  const built = JSON.parse(fs.readFileSync(path.join(root, "projects/demo/boards/detail.json"), "utf8"));
  assert.equal(built.rows.find((x) => x.id === "A").cells.lane.source, "hand-kept in projects/demo/specs/detail.json");
  assert.deepEqual(checkBoards(root).problems, []);

  const dry = spawnSync(process.execPath, [BOARDS_CLI, "build", "demo/detail", "--dry-run", "--root", root], { encoding: "utf8" });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).title, "Detail");
});
