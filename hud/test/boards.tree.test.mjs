// A project's boards as one tree: a board may name the row on another board
// it zooms into (`parent`), a row is owned by one board and referenced from
// the rest (`external`), and the page of each shows the links both ways and
// the owner's status for a reference. Fixtures are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { BOARD_SCHEMA, boardContext, checkProject, renderBoardMarkdown, validateBoard } from "../boards.mjs";
import { lint } from "../hud-lint.mjs";
import { fixture, serve } from "./review-fixtures.mjs";

const BOARDS_CLI = path.join(import.meta.dirname, "..", "boards.mjs");

function board(title, rows, extra = {}) {
  return { schema: BOARD_SCHEMA, title, generated: "2026-01-02T03:04:05Z", rows, ...extra };
}

// A broad board with two items, and a drill-down into one of them.
const overview = () =>
  board("Overview", [
    { id: "T-1", label: "First item", status: "In Progress", url: "https://example.invalid/T-1" },
    { id: "T-2", label: "Second item", status: "Todo" },
  ]);
const detail = (extra = {}) =>
  board(
    "First item in detail",
    [
      { id: "A", label: "Step a", status: "Done" },
      { id: "T-2", label: "Second item", external: true },
    ],
    { parent: { board: "overview", row: "T-1" }, ...extra },
  );

// ---------------------------------------------------------------- validate

test("parent names a board and a row; anything else in it is refused", () => {
  assert.deepEqual(validateBoard(detail()).errors, []);
  const errs = (parent) => validateBoard(detail({ parent })).errors.join("\n");
  assert.match(errs("overview"), /parent must be an object/);
  assert.match(errs({ board: "Not A Name", row: "T-1" }), /parent\.board must match/);
  assert.match(errs({ board: "overview" }), /parent\.row must match/);
  assert.match(errs({ board: "overview", row: "T-1", why: "x" }), /parent\.why: unknown key/);
});

// ------------------------------------------------------------ checkProject

test("a project whose parents resolve and whose rows have one owner each is clean", () => {
  assert.deepEqual(checkProject([{ name: "overview", doc: overview() }, { name: "detail", doc: detail() }]), []);
});

test("a row owned by two boards is reported once, naming both", () => {
  const other = board("Other", [{ id: "T-1", label: "First item", status: "Done" }]);
  const errs = checkProject([
    { name: "overview", doc: overview() },
    { name: "other", doc: other },
  ]);
  assert.deepEqual(errs, ['row "T-1" is owned by more than one board (other, overview); keep it on one and mark the others "external": true']);
});

test("a parent that names a missing board, a missing row, an external row or itself is reported", () => {
  const cases = [
    [{ board: "nope", row: "T-1" }, /detail: parent board "nope" is not in this project/],
    [{ board: "overview", row: "T-9" }, /detail: parent row "T-9" is not on board "overview"/],
    [{ board: "detail", row: "A" }, /detail: parent is the board itself/],
  ];
  for (const [parent, re] of cases) {
    const errs = checkProject([{ name: "overview", doc: overview() }, { name: "detail", doc: detail({ parent }) }]);
    assert.match(errs.join("\n"), re, JSON.stringify(parent));
  }
  const ext = overview();
  ext.rows[0].external = true;
  const errs = checkProject([{ name: "overview", doc: ext }, { name: "detail", doc: detail() }]);
  assert.match(errs.join("\n"), /detail: parent row "T-1" is external on "overview"; point at the board that owns it/);
});

test("a cycle of parents is reported", () => {
  const a = board("A", [{ id: "x", label: "x" }], { parent: { board: "b", row: "y" } });
  const b = board("B", [{ id: "y", label: "y" }], { parent: { board: "a", row: "x" } });
  const errs = checkProject([{ name: "a", doc: a }, { name: "b", doc: b }]);
  assert.match(errs.join("\n"), /parent cycle: a → b → a/);
});

test("a board that does not validate is reported by name and left out of the cross-board checks", () => {
  const errs = checkProject([{ name: "overview", doc: overview() }, { name: "broken", doc: { schema: "nope" } }]);
  assert.ok(errs.some((e) => e.startsWith("broken: not valid hud.board/1")), errs.join("\n"));
  assert.equal(errs.length, 1);
});

// ------------------------------------------------------------------ render

test("a drill-down's page links up to its parent board and row", () => {
  const boards = [{ name: "overview", doc: overview() }, { name: "detail", doc: detail() }];
  const md = renderBoardMarkdown({ ...detail(), __name: "detail" }, boardContext("p", "detail", boards));
  assert.match(md, /^Part of \[Overview\]\(\/n\/projects\/p\/boards\/overview\) › \*\*First item\*\* \(`T-1`\)$/m);
});

test("the parent's table links each row to the boards that zoom into it", () => {
  const boards = [{ name: "overview", doc: overview() }, { name: "detail", doc: detail() }];
  const md = renderBoardMarkdown({ ...overview(), columns: [{ id: "c", label: "C" }], __name: "overview" }, boardContext("p", "overview", boards));
  const row = md.split("\n").find((l) => l.startsWith("| [**First item**]"));
  assert.ok(row, md);
  assert.match(row, /↳ \[First item in detail\]\(\/n\/projects\/p\/boards\/detail\)/);
  const other = md.split("\n").find((l) => l.startsWith("| **Second item**"));
  assert.ok(!other.includes("↳"), "a row nobody zooms into gets no link");
});

test("a reference takes its status and url from the owning board, and says which board owns it", () => {
  const boards = [{ name: "overview", doc: overview() }, { name: "detail", doc: detail() }];
  const ctx = boardContext("p", "detail", boards);
  const doc = { ...detail(), columns: [{ id: "c", label: "C" }], __name: "detail" };
  doc.rows[1] = { ...doc.rows[1], status: "Stale copy" };
  const md = renderBoardMarkdown(doc, ctx);
  const row = md.split("\n").find((l) => l.includes("**Second item**"));
  assert.match(row, /`Todo`/, "status comes from the owner");
  assert.ok(!md.includes("Stale copy"), "the reference's own status is not shown");
  assert.match(row, /owned by \[Overview\]\(\/n\/projects\/p\/boards\/overview\)/);
});

test("without a context the page renders as before", () => {
  const md = renderBoardMarkdown({ ...detail(), __name: "detail" });
  assert.ok(!md.includes("Part of"));
  assert.ok(!md.includes("owned by"));
});

// ------------------------------------------------------------------ served

test("the served page links parent and child, reading its sibling boards", async (t) => {
  const root = fixture(t, "hud-boardtree-", {
    "projects/p/boards/overview.json": JSON.stringify({ ...overview(), columns: [{ id: "c", label: "C" }] }),
    "projects/p/boards/detail.json": JSON.stringify(detail()),
  });
  const hud = await serve(t, root);
  const get = async (p) => (await hud.get("/api/md?path=" + encodeURIComponent(p))).text();
  assert.match(await get("projects/p/boards/detail.md"), /^Part of \[Overview\]/m);
  assert.match(await get("projects/p/boards/overview.md"), /↳ \[First item in detail\]/);
});

// -------------------------------------------------------------- check, lint

test("hud board check exits 1 and lists the problems; 0 on a clean tree", (t) => {
  const dirty = fixture(t, "hud-boardcheck-", {
    "projects/p/boards/overview.json": JSON.stringify(overview()),
    "projects/p/boards/other.json": JSON.stringify(board("Other", [{ id: "T-1", label: "First item" }])),
  });
  const bad = spawnSync(process.execPath, [BOARDS_CLI, "check", "--root", dirty], { encoding: "utf8" });
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(bad.stderr, /^p: row "T-1" is owned by more than one board \(other, overview\)/m);

  const clean = fixture(t, "hud-boardcheck-", {
    "projects/p/boards/overview.json": JSON.stringify(overview()),
    "projects/p/boards/detail.json": JSON.stringify(detail()),
  });
  const ok = spawnSync(process.execPath, [BOARDS_CLI, "check", "--root", clean], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^ok: 2 boards in 1 project$/m);
});

test("hud lint reports board problems per project", (t) => {
  const root = fixture(t, "hud-boardlint-", {
    "projects/p/boards/overview.json": JSON.stringify(overview()),
    "projects/p/boards/other.json": JSON.stringify(board("Other", [{ id: "T-1", label: "First item" }])),
  });
  assert.deepEqual(lint(root).boards, [{ project: "p", errors: ['row "T-1" is owned by more than one board (other, overview); keep it on one and mark the others "external": true'] }]);
});
