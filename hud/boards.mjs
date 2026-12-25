#!/usr/bin/env node
// hud board — the command line for boards.
//
//   node boards.mjs validate <file.json>
//   node boards.mjs render <project>/<name> [--from <file.json>] [--root <HUD_ROOT>]
//   node boards.mjs list [--root <HUD_ROOT>]
//
// What a board is, and how one is checked, drawn and written, is in
// boards-format.mjs. This file reads the command line and calls it.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkBoards, hudRoot, listBoards, validateBoard, writeBoard } from "./boards-format.mjs";

// The format stays exported from here, for the tests that take it from
// boards.mjs.
export {
  BOARD_SCHEMA,
  EDGE_KINDS,
  EMPTY_TEXT,
  ISO_TIME_RE,
  LAYOUTS,
  SHAPES,
  boardContext,
  checkBoards,
  checkProject,
  groupsOf,
  historyStamp,
  hudRoot,
  isIsoTime,
  linkHref,
  listBoards,
  mermaidText,
  readProjectBoards,
  renderBoardMarkdown,
  renderGraph,
  renderGroupGraph,
  renderLegend,
  renderOverview,
  resolveExternals,
  statusClass,
  validateBoard,
  writeBoard,
} from "./boards-format.mjs";

// --------------------------------------------------------------------- cli

function usage(code) {
  const text = `usage:
  hud board validate <file.json>
  hud board render <project>/<name> [--from <file.json>] [--root <HUD_ROOT>]
  hud board build <project>/<name> [--dry-run] [--root <HUD_ROOT>]
  hud board list [--root <HUD_ROOT>]
  hud board check [--root <HUD_ROOT>]

A board is a hud.board/1 JSON document (see docs/BOARDS.md). render writes
projects/<project>/boards/<name>.json, .md and a .history snapshot. build
makes the board from its spec, projects/<project>/specs/<name>.json, then
writes it as render does; --dry-run prints the board instead. check
reports, per project, rows owned by more than one board and parents that do
not resolve; it exits 1 when there are any.
`;
  (code ? process.stderr : process.stdout).write(text);
  process.exit(code);
}

function flag(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined) usage(1);
  args.splice(i, 2);
  return v;
}

function main(argv) {
  const args = [...argv];
  const verb = args.shift();
  if (!verb || verb === "-h" || verb === "--help") usage(verb ? 0 : 1);
  const root = hudRoot(flag(args, "--root"));
  if (verb === "validate") {
    const file = args[0] || usage(1);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    const { ok, errors } = validateBoard(doc);
    if (ok) { process.stdout.write(`ok: ${file}\n`); return; }
    process.stderr.write(`${file}:\n  ${errors.join("\n  ")}\n`);
    process.exit(1);
  }
  if (verb === "render") {
    const from = flag(args, "--from");
    const target = args[0] || usage(1);
    const m = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/.exec(target);
    if (!m) usage(1);
    const [, project, name] = m;
    const src = from || path.join(root, "projects", project, "boards", `${name}.json`);
    const doc = JSON.parse(fs.readFileSync(src, "utf8"));
    const out = writeBoard(root, project, name, doc);
    process.stdout.write(`wrote ${path.relative(root, out.md)} and ${path.relative(root, out.json)}${out.history ? ` (+ ${path.relative(root, out.history)})` : " (unchanged, no new snapshot)"}\n`);
    return;
  }
  if (verb === "build") return build(root, args);
  if (verb === "check") {
    const r = checkBoards(root);
    if (r.problems.length) {
      for (const p of r.problems) for (const e of p.errors) process.stderr.write(`${p.project}: ${e}\n`);
      process.exit(1);
    }
    process.stdout.write(`ok: ${r.boards} board${r.boards === 1 ? "" : "s"} in ${r.projects} project${r.projects === 1 ? "" : "s"}\n`);
    return;
  }
  if (verb === "list") {
    for (const b of listBoards(root)) process.stdout.write(`${b.project}/${b.name}\t${b.generated ?? "?"}\t${b.title ?? ""}\n`);
    return;
  }
  usage(1);
}

// The builder is loaded only when a board is built.
async function build(root, args) {
  const dryRun = args.includes("--dry-run");
  const target = args.find((a) => !a.startsWith("--")) || usage(1);
  const m = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/.exec(target);
  if (!m) usage(1);
  const [, project, name] = m;
  const { buildBoard, specPath } = await import("./boards-build.mjs");
  const file = specPath(root, project, name);
  const spec = JSON.parse(fs.readFileSync(file, "utf8"));
  const { doc, warnings } = await buildBoard(spec, { specRef: path.relative(root, file) });
  for (const w of warnings) process.stderr.write(`hud board build: ${w}\n`);
  if (dryRun) {
    process.stdout.write(JSON.stringify(doc, null, 1) + "\n");
    return;
  }
  const out = writeBoard(root, project, name, doc);
  process.stdout.write(`wrote ${path.relative(root, out.md)} and ${path.relative(root, out.json)}${out.history ? ` (+ ${path.relative(root, out.history)})` : " (unchanged, no new snapshot)"}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve()
    .then(() => main(process.argv.slice(2)))
    .catch((err) => {
      process.stderr.write(`hud board: ${err.message}\n`);
      process.exit(1);
    });
}
