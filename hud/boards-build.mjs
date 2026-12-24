// Board specs: build a hud.board/1 document from a spec instead of a script.
//
// A spec lives at `projects/<project>/specs/<name>.json` and names the board's
// shape (title, columns, layout, grouping, parent) and an ordered list of
// blocks. Each block contributes rows, edges and the sources it read. A later
// block that names a row an earlier one produced adds to that row, so a status
// block can sit on top of rows another block listed.
//
// Specs are kept out of `boards/` because every JSON file there is a board.
//
//   hud board build <project>/<name> [--dry-run] [--root <HUD_ROOT>]
//
// Stdlib only, like the rest of the machinery.

import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { BOARD_SCHEMA, validateBoard } from "./boards-format.mjs";

/** The default runner source blocks use: a command's stdout, or a throw. */
export function runCommand(cmd, args, { cwd } = {}) {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

const expandHome = (p) => (p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);

const BEAD_STATUS = { open: "Open", ready: "Ready", blocked: "Blocked", in_progress: "In Progress", done: "Done", closed: "Done" };
const BEADS_KEYS = new Set(["kind", "checkout", "ids", "epic", "cells"]);

/**
 * A `beads` block: the named beads from the rsry store of one checkout, as
 * rows, with the dependencies between them as edges. `export --jsonl` is the
 * listing that carries dependency ids; `bead list --json` has only counts.
 * A dependency on a bead the block does not list is left off rather than
 * drawn to a node that is not there.
 */
function beadsBlock(block, ctx, i) {
  for (const k of Object.keys(block)) if (!BEADS_KEYS.has(k)) throw new Error(`spec: blocks[${i}] (beads): unknown key "${k}"`);
  if (typeof block.checkout !== "string" || !block.checkout) throw new Error(`spec: blocks[${i}] (beads): checkout must name the checkout whose store to read`);
  if (!Array.isArray(block.ids) || !block.ids.length) throw new Error(`spec: blocks[${i}] (beads): ids must be a non-empty list of bead ids`);
  const cells = block.cells ?? {};
  const ref = `rsry bead export --jsonl --status all in ${block.checkout}`;
  const source = { kind: "beads", ref, at: ctx.now().toISOString().replace(/\.\d+Z$/, "Z") };

  let store;
  try {
    const out = ctx.run("rsry", ["bead", "export", "--jsonl", "--status", "all"], { cwd: expandHome(block.checkout) });
    store = new Map(out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).map((b) => [b.id, b]));
  } catch (err) {
    const why = String(err?.message ?? err).split("\n")[0];
    return {
      rows: block.ids.map((id) => unknownRow(id, "Unknown: rsry unavailable", cells, `${ref} failed: ${why}`)),
      edges: [],
      sources: [source],
      warnings: [`beads block ${i}: rsry unavailable (${why}); ${block.ids.length} rows marked Unknown`],
    };
  }

  const warnings = [];
  const wanted = new Set(block.ids);
  const rows = block.ids.map((id) => {
    const b = store.get(id);
    if (!b) {
      warnings.push(`beads block ${i}: ${id} is not in the store of ${block.checkout}`);
      return unknownRow(id, "Unknown: not in the bead store", cells, ref);
    }
    const status = BEAD_STATUS[b.status] ?? b.status;
    const row = { id, label: b.title, status };
    if (block.epic) row.sub = id === block.epic ? "epic" : `part of ${block.epic}`;
    const rowCells = {};
    for (const [col, field] of Object.entries(cells)) {
      if (field === "status") rowCells[col] = { value: status, chip: b.status, source: ref };
      else rowCells[col] = { value: b[field] ?? null, source: ref };
    }
    if (Object.keys(rowCells).length) row.cells = rowCells;
    return row;
  });
  const edges = rows.flatMap((r) => (store.get(r.id)?.dependencies ?? []).filter((d) => wanted.has(d)).map((d) => ({ from: d, to: r.id, kind: "dep" })));
  return { rows, edges, sources: [source], warnings };
}

function unknownRow(id, status, cells, source) {
  const row = { id, label: id, status };
  const rowCells = Object.fromEntries(Object.entries(cells).filter(([, f]) => f === "status").map(([col]) => [col, { value: status, source }]));
  if (Object.keys(rowCells).length) row.cells = rowCells;
  return row;
}

export const SPEC_SCHEMA = "hud.board-spec/1";
const SPEC_KEYS = new Set(["schema", "title", "tags", "layout", "group_by", "parent", "columns", "notes", "blocks"]);
const PASS_THROUGH = ["tags", "layout", "group_by", "parent", "columns", "notes"];

/** Where the spec for a board lives. */
export function specPath(root, project, name) {
  return path.join(root, "projects", project, "specs", `${name}.json`);
}

/**
 * Block kinds. Each takes (block, ctx, index) and returns {rows, edges,
 * sources, warnings?};
 * ctx carries `hand` (the source label for hand-kept values) and the
 * injectable `run` and `now` that source blocks use.
 */
export const BLOCKS = {
  rows: (block, ctx) => ({
    rows: (block.rows ?? []).map((r) => ({ ...r, ...(r.cells ? { cells: stamp(r.cells, ctx.hand) } : {}) })),
    edges: [],
    sources: [{ kind: "config", ref: ctx.hand }],
  }),
  edges: (block, ctx) => ({
    rows: [],
    edges: (block.edges ?? []).map(({ from, to, why, kind }) => ({ from, to, kind: kind ?? (why ? "inferred" : "dep"), ...(why ? { why } : {}) })),
    sources: [{ kind: "config", ref: ctx.hand }],
  }),
  beads: beadsBlock,
};

/** A cell with no source of its own is hand-kept in the spec. */
function stamp(cells, source) {
  return Object.fromEntries(Object.entries(cells).map(([k, c]) => [k, c && typeof c === "object" && !c.source ? { ...c, source } : c]));
}

function merge(prev, next) {
  return { ...prev, ...next, ...(prev.cells || next.cells ? { cells: { ...prev.cells, ...next.cells } } : {}) };
}

/**
 * Build a board from a spec.
 * @param {object} spec a hud.board-spec/1 document
 * @param {{specRef: string, now?: () => Date, blocks?: object, run?: Function}} opts
 *   specRef names the spec in hand-kept sources (e.g. its path in the tree).
 * @returns {Promise<{doc: object, warnings: string[]}>}
 */
export async function buildBoard(spec, { specRef, now = () => new Date(), blocks = BLOCKS, run = runCommand } = {}) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("spec is not an object");
  for (const k of Object.keys(spec)) if (!SPEC_KEYS.has(k)) throw new Error(`spec: unknown key "${k}"`);
  if (spec.schema !== SPEC_SCHEMA) throw new Error(`spec: schema must be "${SPEC_SCHEMA}", got ${JSON.stringify(spec.schema)}`);
  if (!Array.isArray(spec.blocks) || !spec.blocks.length) throw new Error("spec: blocks must be a non-empty list");

  const ctx = { hand: `hand-kept in ${specRef}`, now, run };
  const rows = new Map();
  const edges = new Map();
  const sources = new Map();
  const warnings = [];
  for (const [i, block] of spec.blocks.entries()) {
    const fn = blocks[block?.kind];
    if (!fn) throw new Error(`spec: blocks[${i}]: unknown kind ${JSON.stringify(block?.kind)}`);
    const out = await fn(block, ctx, i);
    for (const r of out.rows ?? []) rows.set(r.id, rows.has(r.id) ? merge(rows.get(r.id), r) : r);
    for (const e of out.edges ?? []) edges.set(`${e.from}\0${e.to}\0${e.kind}`, e);
    for (const s of out.sources ?? []) sources.set(`${s.kind}\0${s.ref}`, s);
    warnings.push(...(out.warnings ?? []));
  }

  const kept = [...edges.values()].filter((e) => {
    const missing = [e.from, e.to].find((id) => !rows.has(id));
    if (missing !== undefined) warnings.push(`edge ${e.from} -> ${e.to} dropped: no row ${JSON.stringify(missing)}`);
    return missing === undefined;
  });

  const doc = {
    schema: BOARD_SCHEMA,
    title: spec.title,
    generated: now().toISOString().replace(/\.\d+Z$/, "Z"),
    sources: [...sources.values()],
    rows: [...rows.values()],
    edges: kept,
  };
  for (const k of PASS_THROUGH) if (spec[k] !== undefined) doc[k] = spec[k];

  const { ok, errors } = validateBoard(doc);
  if (!ok) throw new Error(`spec ${specRef} builds a board that is not valid:\n  ${errors.join("\n  ")}`);
  return { doc, warnings };
}
