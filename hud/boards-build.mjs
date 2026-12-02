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

import path from "node:path";

import { BOARD_SCHEMA, validateBoard } from "./boards.mjs";

export const SPEC_SCHEMA = "hud.board-spec/1";
const SPEC_KEYS = new Set(["schema", "title", "tags", "layout", "group_by", "parent", "columns", "notes", "blocks"]);
const PASS_THROUGH = ["tags", "layout", "group_by", "parent", "columns", "notes"];

/** Where the spec for a board lives. */
export function specPath(root, project, name) {
  return path.join(root, "projects", project, "specs", `${name}.json`);
}

/**
 * Block kinds. Each takes (block, ctx) and returns {rows, edges, sources};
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
export async function buildBoard(spec, { specRef, now = () => new Date(), blocks = BLOCKS, run } = {}) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("spec is not an object");
  for (const k of Object.keys(spec)) if (!SPEC_KEYS.has(k)) throw new Error(`spec: unknown key "${k}"`);
  if (spec.schema !== SPEC_SCHEMA) throw new Error(`spec: schema must be "${SPEC_SCHEMA}", got ${JSON.stringify(spec.schema)}`);
  if (!Array.isArray(spec.blocks) || !spec.blocks.length) throw new Error("spec: blocks must be a non-empty list");

  const ctx = { hand: `hand-kept in ${specRef}`, now, run };
  const rows = new Map();
  const edges = new Map();
  const sources = new Map();
  for (const [i, block] of spec.blocks.entries()) {
    const fn = blocks[block?.kind];
    if (!fn) throw new Error(`spec: blocks[${i}]: unknown kind ${JSON.stringify(block?.kind)}`);
    const out = await fn(block, ctx);
    for (const r of out.rows ?? []) rows.set(r.id, rows.has(r.id) ? merge(rows.get(r.id), r) : r);
    for (const e of out.edges ?? []) edges.set(`${e.from}\0${e.to}\0${e.kind}`, e);
    for (const s of out.sources ?? []) sources.set(`${s.kind}\0${s.ref}`, s);
  }

  const warnings = [];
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
