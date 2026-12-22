// Hermetic tests for boards.mjs: the hud.board/1 shape, the two projections,
// and the history rule. Every fixture here is synthetic — no person, company
// or project name — and every write goes to a fresh temp root.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BOARD_SCHEMA,
  EMPTY_TEXT,
  historyStamp,
  linkHref,
  listBoards,
  mermaidText,
  renderBoardMarkdown,
  renderGraph,
  renderLegend,
  renderOverview,
  renderGroupGraph,
  groupsOf,
  SHAPES,
  statusClass,
  validateBoard,
  writeBoard,
} from "../boards.mjs";
import { buildBoard } from "../boards-build.mjs";

function board(extra = {}) {
  return {
    schema: BOARD_SCHEMA,
    title: "Widgets vs the bar",
    generated: "2026-01-02T03:04:05Z",
    sources: [{ kind: "git", ref: "example/main@abc1234", at: "2026-01-02T03:00:00Z" }],
    columns: [
      { id: "stage", label: "Stage" },
      { id: "prod", label: "Prod" },
    ],
    rows: [
      { id: "w-one", label: "Widget one", status: "In Progress", cells: { stage: { value: "shadow", chip: "shadow", source: "env/a.tf:12" }, prod: { value: "legacy" } } },
      { id: "w-two", label: "Widget two", status: "Done", url: "https://example.invalid/w2", cells: { stage: { value: "beta", url: "https://example.invalid/pr/1" } } },
      { id: "EXT-1", label: "Outside ticket", external: true, status: "Todo" },
    ],
    edges: [
      { from: "w-two", to: "w-one", kind: "dep" },
      { from: "EXT-1", to: "w-one", kind: "inferred", why: 'needs "quotes" | and pipes' },
    ],
    notes: [{ title: "Risks", items: ["one", "two"] }],
    ...extra,
  };
}

test("a well-formed board validates", () => {
  const { ok, errors } = validateBoard(board());
  assert.deepEqual(errors, []);
  assert.equal(ok, true);
});

test("validate reports every problem, not the first", () => {
  const doc = board({ schema: "nope", title: "", extra: 1 });
  doc.rows.push({ id: "w-one", label: "dup" });
  doc.edges.push({ from: "w-one", to: "missing", kind: "soft" });
  doc.rows[0].cells.ghost = { value: "x" };
  doc.rows[0].cells.stage.url = "javascript:alert(1)";
  const { ok, errors } = validateBoard(doc);
  assert.equal(ok, false);
  const text = errors.join("\n");
  for (const needle of ["schema must be", "title must be", "extra: unknown key", 'is declared twice', "is not a row id", "kind must be one of", "no such column", "must be an http(s) URL"]) {
    assert.match(text, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `missing: ${needle}`);
  }
});

test("validate refuses a non-object and a missing row list, and accepts an empty one", () => {
  assert.equal(validateBoard(null).ok, false);
  assert.equal(validateBoard([]).ok, false);
  const { rows, ...noRows } = board();
  assert.match(validateBoard(noRows).errors.join("\n"), /rows must be a list/);
  // Zero rows is a true state ("nothing waiting"), not a broken producer.
  assert.deepEqual(validateBoard(board({ rows: [], edges: [] })).errors, []);
});

test("an empty board renders a clear empty state, grouped or not, and writes", () => {
  for (const extra of [{}, { group_by: "stage" }]) {
    const md = renderBoardMarkdown({ ...board({ rows: [], edges: [], ...extra }), __name: "empty" });
    assert.match(md, new RegExp(`^${EMPTY_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.doesNotMatch(md, /```mermaid|^## Table$|<details/m);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    const out = writeBoard(root, "widgets", "empty", board({ rows: [], edges: [] }));
    assert.equal(JSON.parse(fs.readFileSync(out.json, "utf8")).rows.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("generated must be a strict ISO-8601 instant, so it can never steer the history file name", () => {
  for (const bad of ["2026-01-02 (/../../../../evil)", "1/2/2026", "2026-01-02", "2026-01-02T03:04:05", "2026-13-02T03:04:05Z", " 2026-01-02T03:04:05Z"]) {
    assert.match(validateBoard(board({ generated: bad })).errors.join("\n"), /generated must be an ISO-8601 timestamp/, bad);
  }
  for (const good of ["2026-01-02T03:04:05Z", "2026-01-02T03:04:05.123Z", "2026-01-02T05:04:05+02:00"]) {
    assert.deepEqual(validateBoard(board({ generated: good })).errors, [], good);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    assert.throws(() => writeBoard(root, "widgets", "status", board({ generated: "2026-01-02 (/../../../../evil)" })), /is not valid/);
    assert.throws(() => writeBoard(root, "widgets", "status", board({ generated: "1/2/2026" })), /is not valid/);
    assert.equal(fs.existsSync(path.join(root, "projects")), false, "nothing written, inside .history or out of it");
    // The stamp comes from the instant, not the string: an offset is folded to UTC.
    const out = writeBoard(root, "widgets", "status", board({ generated: "2026-01-02T05:04:05.678+02:00" }));
    assert.equal(path.basename(out.history), "20260102-030405Z.json");
    assert.equal(historyStamp("2026-01-02T05:04:05.678+02:00"), "20260102-030405Z");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("statusClass maps free text to the five classes", () => {
  assert.equal(statusClass("Done"), "done");
  assert.equal(statusClass("merged 2026-01-01"), "done");
  assert.equal(statusClass("In Review"), "started");
  assert.equal(statusClass("In Progress"), "started");
  assert.equal(statusClass("Blocked on x"), "blocked");
  assert.equal(statusClass("Todo"), "open");
  assert.equal(statusClass(undefined), "open");
  assert.equal(statusClass("Done", true), "external");
});

test("mermaidText strips what breaks a label", () => {
  assert.equal(mermaidText('say "hi" | now'), "say #quot;hi#quot; / now");
  assert.equal(mermaidText("a [b] {c} <d>"), "a (b) (c) ‹d›");
  assert.equal(mermaidText("x".repeat(100), 10).length, 10);
});

test("layout picks the flowchart direction and rejects anything but LR or TD", () => {
  const doc = { schema: "hud.board/1", title: "t", generated: "2026-01-02T03:04:05Z", sources: [], columns: [], rows: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [{ from: "a", to: "b", kind: "dep" }] };
  assert.ok(renderGraph(doc).startsWith("flowchart LR"));
  assert.ok(renderGraph({ ...doc, layout: "TD" }).startsWith("flowchart TD"));
  assert.equal(validateBoard({ ...doc, layout: "TD" }).ok, true);
  assert.ok(validateBoard({ ...doc, layout: "RL" }).errors.some((m) => m.includes("layout")));
});

test("renderGraph draws dep edges solid, inferred edges dotted with a reason, externals dashed, links as click", () => {
  const g = renderGraph(board());
  assert.match(g, /^flowchart LR/);
  assert.match(g, /n1 --> n0/);
  assert.match(g, /n2 -\.->\|"needs #quot;quotes#quot; \/ and pipes"\| n0/);
  assert.match(g, /n2\["EXT-1<br\/>Outside ticket<br\/>Todo"\]:::external/);
  assert.match(g, /click n1 "https:\/\/example\.invalid\/w2" _blank/);
  assert.match(g, /classDef external/);
  assert.doesNotMatch(g, /classDef blocked/, "unused classes are not emitted");
});

test("a row's shape picks its node brackets; no shape keeps the plain rectangle; an unknown shape is refused", () => {
  const doc = board();
  doc.rows[0].shape = "group";
  doc.rows[1].shape = "gap";
  const g = renderGraph(doc);
  assert.match(g, /n0\(\["w-one<br\/>Widget one<br\/>In Progress"\]\):::started/);
  assert.match(g, /n1\{\{"w-two<br\/>Widget two<br\/>Done"\}\}:::done/);
  assert.match(g, /n2\["EXT-1<br\/>Outside ticket<br\/>Todo"\]:::external/, "no shape, the rectangle as before");
  assert.deepEqual(Object.keys(SHAPES), ["group", "box", "item", "gap"]);
  for (const bad of ["circle", "constructor", 3]) {
    const d = board();
    d.rows[0].shape = bad;
    assert.match(validateBoard(d).errors.join("\n"), /rows\[0\]\.shape must be one of group, box, item, gap/, String(bad));
  }
});

test("the legend samples only the shapes and classes the board uses, in its own block", () => {
  const doc = board();
  doc.rows[0].shape = "item";
  const legend = renderLegend(doc);
  assert.match(legend, /^flowchart LR/);
  assert.match(legend, /s0\("item"\)/);
  assert.ok(!/group|gap/.test(legend), "unused shapes are not sampled");
  for (const c of ["started", "done", "external"]) assert.match(legend, new RegExp(`:::${c}`));
  assert.ok(!/:::(open|blocked)/.test(legend), "unused classes are not sampled");
  assert.match(legend, /^  c0 ~~~ c1 ~~~ c2$/m, "invisible links keep statuses on one line");
  assert.ok(!/s0 ~~~/.test(legend), "a single shape needs no link");
  const md = renderBoardMarkdown(doc);
  assert.equal((md.match(/```mermaid/g) || []).length, 2, "legend and graph are separate blocks");
  assert.ok(md.indexOf(legend) < md.indexOf("flowchart LR\n  n0"), "the legend comes first");
  const plain = board({ rows: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [] });
  assert.equal(renderLegend(plain), "", "one class and no shapes: nothing to explain");
});

test("renderGraph is empty for a single row with no edges", () => {
  assert.equal(renderGraph({ rows: [{ id: "a", label: "A" }], edges: [] }), "");
});

test("renderBoardMarkdown produces frontmatter, graph, table, notes and provenance", () => {
  const md = renderBoardMarkdown({ ...board(), __name: "widgets" });
  // No tags on the board, no tags line: type: board already says what it is.
  assert.match(md, /^---\ntitle: "Widgets vs the bar"\ndate: 2026-01-02\ntype: board\nstatus: active\n---\n/);
  const tagged = renderBoardMarkdown({ ...board(), tags: ["m1"], __name: "widgets" });
  assert.match(tagged, /\nstatus: active\ntags: \["m1"\]\n---\n/, "a board's own topic tags pass through, with no board tag added");
  assert.match(md, /^Generated 2026-01-02 03:04 UTC$/m, "the time is its own line");
  assert.match(md, /^\| Source \| Ref \| As of \|$/m, "the sources are a table");
  assert.match(md, /^\| git \| example\/main@abc1234 \| 2026-01-02 03:00 UTC \|$/m);
  assert.match(md, /^<small>Rendered from `boards\/.+\.json`; edit the producer, not the page\.<\/small>$/m);
  // Only the label links; the status under it stays plain text.
  assert.match(md, /\| \[\*\*Widget two\*\*\]\(https:\/\/example\.invalid\/w2\)<br>`Done` \|/);
  assert.match(md, /boards\/widgets\.json/);
  assert.match(md, /```mermaid\nflowchart LR/);
  assert.match(md, /\| \| Stage \| Prod \|\n\| --- \| --- \| --- \|/);
  assert.match(md, /\| \*\*Widget one\*\*<br>`In Progress` \| `shadow` shadow \| legacy \|/);
  assert.match(md, /\[\*\*Widget two\*\*\]\(https:\/\/example\.invalid\/w2\)<br>`Done` \| \[beta\]\(https:\/\/example\.invalid\/pr\/1\) \|  \|/);
  assert.match(md, /## Risks\n\n- one\n- two/);
  assert.match(md, /## Provenance\n\n- \*\*Widget one\*\* · stage: env\/a\.tf:12/);
});

test("group_by must name a declared column", () => {
  assert.deepEqual(validateBoard(board({ group_by: "stage" })).errors, []);
  for (const bad of ["nope", "", 3]) {
    assert.match(validateBoard(board({ group_by: bad })).errors.join("\n"), /group_by must name a declared column/, JSON.stringify(bad));
  }
});

test("group_by draws an overview of the groups and one section per group, the first open", () => {
  const doc = board({ group_by: "stage" });
  doc.rows[1].cells.stage.value = "shadow";
  doc.rows.push({ id: "w-three", label: "Widget three", cells: { stage: { value: "beta" } } });
  doc.edges.push({ from: "w-three", to: "w-one", kind: "dep" }, { from: "w-three", to: "w-two", kind: "dep" });
  const groups = groupsOf(doc);
  assert.deepEqual(groups.map((g) => [g.value, g.rows.map((r) => r.id)]), [["shadow", ["w-one", "w-two"]], ["(none)", ["EXT-1"]], ["beta", ["w-three"]]]);
  assert.deepEqual(groups.map((g) => g.id), ["group-1-shadow", "group-2-none", "group-3-beta"]);

  const overview = renderOverview(doc, groups);
  assert.match(overview, /g0\(\["shadow<br\/>2 rows · 1 done · 1 started"\]\):::started/);
  assert.match(overview, /g2 -->\|"2"\| g0/, "two edges from beta into shadow fold into one, counted");
  assert.match(overview, /g1 -\.->\|"1"\| g0/, "an inferred-only crossing stays dotted");
  assert.match(overview, /click g0 "#group-1-shadow"/);

  const md = renderBoardMarkdown(doc);
  const sections = [...md.matchAll(/^<details class="board-group" id="([^"]+)"( open)?>$/gm)].map((m) => [m[1], !!m[2]]);
  assert.deepEqual(sections, [["group-1-shadow", true], ["group-2-none", false], ["group-3-beta", false]], "the first section starts open");
  assert.match(md, /^<summary>shadow · 2 rows<\/summary>$/m);
  assert.equal((md.match(/^\| \| Stage \| Prod \|$/gm) || []).length, 3, "each section carries its own table");
  assert.equal(/^## Table$/m.test(md), false, "the sections replace the one table");
  assert.equal(/<details/.test(renderBoardMarkdown(board())), false, "no group_by, the page as before");
});

test("a group's graph stubs the far end of an edge that leaves it, linked to that group", () => {
  const doc = board({ group_by: "stage" });
  doc.rows[1].cells.stage.value = "shadow";
  doc.rows.push({ id: "w-three", label: "Widget three", cells: { stage: { value: "beta" } } });
  doc.edges.push({ from: "w-three", to: "w-one", kind: "dep" });
  const groups = groupsOf(doc);
  const shadow = renderGroupGraph(doc, groups, 0);
  assert.match(shadow, /n1 --> n0/, "the edge inside the group is drawn as before");
  assert.match(shadow, /x\d\["w-three<br\/>in beta"\]:::external/);
  assert.match(shadow, /click x\d "#group-3-beta"/);
  assert.match(shadow, /classDef external/);
  const beta = renderGroupGraph(doc, groups, 2);
  assert.match(beta, /n0\["w-three<br\/>Widget three"\]:::open/, "a one-row group still draws its row");
  assert.match(beta, /n0 --> x0/);
  assert.ok(beta.indexOf("n0[") < beta.indexOf("n0 -->"), "the row is drawn before an edge names it");
});

test("renderBoardMarkdown escapes pipes in cells", () => {
  const doc = board();
  doc.rows[0].cells.prod.value = "a | b";
  assert.match(renderBoardMarkdown(doc), /a \\\| b/);
});

test("writeBoard writes json, page and one snapshot; a rerun with the same content adds no snapshot", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    const first = writeBoard(root, "widgets", "status", board());
    assert.equal(first.json, path.join(root, "projects/widgets/boards/status.json"));
    assert.equal(first.md, path.join(root, "projects/widgets/boards/status.md"));
    assert.match(first.history, /\.history\/status\/20260102-030405Z\.json$/);
    assert.ok(fs.existsSync(first.history));

    const again = writeBoard(root, "widgets", "status", board({ generated: "2026-01-03T00:00:00Z" }));
    assert.equal(again.history, null, "same content, new timestamp: no new snapshot");
    assert.equal(fs.readdirSync(path.dirname(first.history)).length, 1);

    const changed = board({ generated: "2026-01-04T00:00:00Z" });
    changed.rows[0].cells.prod.value = "shadow";
    const third = writeBoard(root, "widgets", "status", changed);
    assert.match(third.history, /20260104-000000Z\.json$/);
    assert.equal(fs.readdirSync(path.dirname(first.history)).length, 2);

    const listed = listBoards(root);
    assert.deepEqual(listed.map((b) => `${b.project}/${b.name}`), ["widgets/status"]);
    assert.equal(listed[0].generated, "2026-01-04T00:00:00Z");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeBoard refuses an invalid document and a bad name without writing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    assert.throws(() => writeBoard(root, "widgets", "Bad Name", board()), /board name must match/);
    assert.throws(() => writeBoard(root, "widgets", "status", board({ rows: "none" })), /is not valid/);
    assert.equal(fs.existsSync(path.join(root, "projects")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("history dedupe ignores sources[].at, which every real producer stamps with now", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    const spec = {
      schema: "hud.board-spec/1",
      title: "Beads",
      blocks: [{ kind: "beads", checkout: "/nowhere", ids: ["x-1", "x-2"] }],
    };
    const run = () => [{ id: "x-1", title: "One", status: "open" }, { id: "x-2", title: "Two", status: "done", dependencies: ["x-1"] }].map((b) => JSON.stringify(b)).join("\n");
    const at = (iso) => async () => (await buildBoard(spec, { specRef: "s", run, now: () => new Date(iso) })).doc;
    const a = await at("2026-01-02T03:04:05Z")();
    const b = await at("2026-01-02T09:00:00Z")();
    assert.notEqual(a.sources[0].at, b.sources[0].at, "the producer really does stamp the source");
    const first = writeBoard(root, "widgets", "beads", a);
    const second = writeBoard(root, "widgets", "beads", b);
    assert.ok(first.history);
    assert.equal(second.history, null, "only the run times differ: one snapshot");
    assert.equal(fs.readdirSync(path.dirname(first.history)).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeBoard replaces each file by rename, never in place, and leaves no temp file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    const first = writeBoard(root, "widgets", "status", board());
    const ino = { json: fs.statSync(first.json).ino, md: fs.statSync(first.md).ino };
    const changed = board({ generated: "2026-01-03T00:00:00Z" });
    changed.rows[0].status = "Blocked";
    writeBoard(root, "widgets", "status", changed);
    assert.notEqual(fs.statSync(first.json).ino, ino.json, "the JSON is a new file renamed over the old one");
    assert.notEqual(fs.statSync(first.md).ino, ino.md, "so is the page");
    const all = fs.readdirSync(path.join(root, "projects/widgets/boards"), { recursive: true });
    assert.deepEqual(all.filter((f) => /\.tmp$/.test(f)), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failing history write leaves the live JSON at the previous generation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    const first = writeBoard(root, "widgets", "status", board());
    const before = fs.readFileSync(first.json, "utf8");
    // A directory where the newest snapshot should be: reading it throws.
    fs.mkdirSync(path.join(path.dirname(first.history), "20270101-000000Z.json"));
    const changed = board({ generated: "2026-01-03T00:00:00Z" });
    changed.rows[0].status = "Blocked";
    assert.throws(() => writeBoard(root, "widgets", "status", changed));
    assert.equal(fs.readFileSync(first.json, "utf8"), before, "the JSON is never ahead of the history");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("two different generations in the same second both keep a snapshot, in order", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    const first = writeBoard(root, "widgets", "status", board());
    const changed = board();
    changed.rows[0].status = "Blocked";
    const second = writeBoard(root, "widgets", "status", changed);
    assert.ok(second.history && second.history !== first.history);
    assert.equal(path.basename(second.history), "20260102-030405Z-1.json");
    assert.equal(JSON.parse(fs.readFileSync(first.history, "utf8")).rows[0].status, "In Progress", "the first is not overwritten");
    // The suffixed one is the newest: re-writing it changes nothing.
    assert.equal(writeBoard(root, "widgets", "status", changed).history, null);
    assert.equal(fs.readdirSync(path.dirname(first.history)).length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a URL is written into the page encoded, so a quote or a paren cannot break the line it sits on", () => {
  const doc = board();
  doc.rows[1].url = 'https://example.invalid/a"b) c|d';
  doc.rows[1].cells.stage.url = "https://example.invalid/x)y";
  assert.equal(validateBoard(doc).ok, true, "the raw string is a valid http URL");
  const href = "https://example.invalid/a%22b%29%20c%7Cd";
  assert.equal(linkHref(doc.rows[1].url), href);
  const g = renderGraph(doc);
  assert.match(g, new RegExp(`^  click n1 "${href.replace(/[.?]/g, "\\$&")}" _blank$`, "m"));
  assert.doesNotMatch(g, /a"b/);
  const md = renderBoardMarkdown(doc);
  assert.ok(md.includes(`[**Widget two**](${href})`), "the row link survives whole");
  assert.ok(md.includes("[beta](https://example.invalid/x%29y)"), "the cell link survives whole");
});

test("writeBoard records an external row's status from the board that owns it, as the page shows it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-boards-"));
  try {
    writeBoard(root, "widgets", "owner", board({ rows: [{ id: "EXT-1", label: "The ticket", status: "Done", url: "https://example.invalid/t" }], edges: [] }));
    const out = writeBoard(root, "widgets", "status", board());
    const row = JSON.parse(fs.readFileSync(out.json, "utf8")).rows.find((r) => r.id === "EXT-1");
    assert.equal(row.status, "Done", "the reference said Todo; the owner says Done");
    assert.equal(row.url, "https://example.invalid/t");
    assert.match(fs.readFileSync(out.md, "utf8"), /EXT-1<br\/>Outside ticket<br\/>Done/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
