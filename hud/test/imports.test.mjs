// What may import what.
//
// server.mjs is the page's HTTP server. It used to be where every tool also
// found the tree and read its config, so a mail hook or a loop pass loaded the
// whole server, and the server sat in an import cycle with the jobs and loops
// it reports on. That code is in tree.mjs now. The same thing had happened
// wherever a tool was the first to need a helper: the helper lived in the
// tool, and the next tool imported the first. These rules keep it undone:
//
//   1. Only what starts the server imports server.mjs.
//   2. Nothing tree.mjs loads leads back to tree.mjs, or to the server.
//   3. A command is imported by nothing, but for the few listed below.
//   4. The server loads nothing that runs a job or a loop.
//   5. No module imports another in a circle.
//
// Read from the import lines themselves, so a new module is covered the day
// it is written. Tests are exempt: they reach the moved names through the
// modules that used to define them, which still export them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { commands, graph, reaches, specifiers } from "./import-graph.mjs";

/** What starts the server, and so may import it. */
const STARTS_THE_SERVER = ["container-entry.mjs"];

/**
 * The commands that are imported, and by what. A command is a module that
 * reads the command line: `hud <verb>`, a unit or a loop runs it. Each of
 * these is one file for a thing and for its command, so what reads the thing
 * imports the file. Every other command is imported by nothing.
 */
const IMPORTED_COMMANDS = {
  "server.mjs": STARTS_THE_SERVER,
  // The board format, its reader and `hud board`.
  "boards.mjs": ["boards-build.mjs", "cards/normalize/boards.mjs", "hud-lint.mjs", "jobs.mjs", "tree.mjs"],
  // The project inventory and `hud project`; the page shows the inventory.
  "project.mjs": ["server.mjs"],
};

/**
 * What runs a job or a loop, or asks the service manager to. The server only
 * reads: it reports on jobs and loops from their files and starts nothing.
 */
const RUNNERS = ["jobs.mjs", "loop.mjs", "loop/cli.mjs", "loop/tick.mjs", "service/manager.mjs"];

test("the import scan reads static, re-exporting and lazy imports, and skips prose", () => {
  const source = [
    '// import { a } from "./prose.mjs";',
    "/**",
    ' * import { b } from "./doc.mjs";',
    " */",
    'import fs from "node:fs";',
    'import { c } from "./static.mjs";',
    "import {",
    "  d,",
    '} from "../up/multi.mjs";',
    'export { e } from "./reexport.mjs";',
    'import "./side-effect.mjs";',
    "async function f() {",
    '  const { g } = await import("./lazy.mjs");',
    "}",
  ].join("\n");
  assert.deepEqual(specifiers(source), ["./static.mjs", "../up/multi.mjs", "./reexport.mjs", "./side-effect.mjs", "./lazy.mjs"]);
  assert.deepEqual(specifiers(source, { lazy: false }), ["./static.mjs", "../up/multi.mjs", "./reexport.mjs", "./side-effect.mjs"]);
});

test("only what starts the server imports server.mjs", () => {
  const g = graph();
  assert.ok(g.size > 50 && g.has("server.mjs") && g.has("tree.mjs"), `the scan found ${g.size} modules`);
  const importers = [...g].filter(([, imports]) => imports.includes("server.mjs")).map(([file]) => file);
  const extra = importers.filter((f) => !STARTS_THE_SERVER.includes(f)).sort();
  assert.deepEqual(
    extra,
    [],
    `${extra.join(", ")} import${extra.length === 1 ? "s" : ""} server.mjs. Import what you need from the module that defines it: ` +
      "the tree, its config and its stores are in tree.mjs, and the cards are under cards/. If it is still defined in " +
      "server.mjs and something else needs it, move it out first; server.mjs can go on exporting the name, as it does for the rest.",
  );
  for (const f of STARTS_THE_SERVER) assert.ok(importers.includes(f), `${f} is listed as starting the server but no longer imports it`);
});

test("nothing tree.mjs loads leads back to it, or to the server", () => {
  const g = graph();
  const below = reaches(g, "tree.mjs");
  assert.ok(below.size >= 5, `tree.mjs loads only ${below.size} modules; the scan is not reading it`);
  for (const file of below) assert.ok(g.has(file), `tree.mjs reaches ${file}, which is not a module under hud/`);
  const back = ["tree.mjs", "server.mjs"].filter((f) => below.has(f));
  assert.deepEqual(
    back,
    [],
    `tree.mjs reaches ${back.join(" and ")} through its imports. It is below every tool: a tool may import tree.mjs, ` +
      "and tree.mjs may import none that imports it back, and never the server.",
  );
});

test("a command is imported only where the list says", () => {
  const g = graph();
  const cmds = commands();
  for (const known of ["server.mjs", "mail.mjs", "chat.mjs", "loop.mjs", "jobs.mjs", "mcp.mjs", "remote/cli.mjs"]) {
    assert.ok(cmds.includes(known), `${known} reads the command line, and the scan did not find that`);
  }
  const found = {};
  for (const [file, imports] of g) for (const to of imports) if (cmds.includes(to)) (found[to] ??= []).push(file);
  const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, [...o[k]].sort()]));
  const extra = Object.entries(found).flatMap(([to, files]) => files.filter((f) => !(IMPORTED_COMMANDS[to] ?? []).includes(f)).map((f) => `${f} imports ${to}`));
  assert.deepEqual(
    extra.sort(),
    [],
    `${extra.join("; ")}. ${extra.length === 1 ? "That is a command" : "Those are commands"}: \`hud\` runs a command, and a module that imports one loads all of it to get a helper. ` +
      "Move what both need into a module of its own and import that, as tree.mjs, claude-code.mjs, jobs-config.mjs and loop/ are. " +
      "The command can go on exporting the name for its tests.",
  );
  assert.deepEqual(sorted(found), sorted(IMPORTED_COMMANDS), "IMPORTED_COMMANDS lists an import that is gone; take it off the list");
});

test("the server loads nothing that runs a job or a loop", () => {
  const g = graph();
  for (const f of RUNNERS) assert.ok(g.has(f), `${f} is listed as a runner and is not a module under hud/`);
  const loaded = reaches(g, "server.mjs");
  assert.ok(loaded.has("jobs-status.mjs") && loaded.has("jobs-config.mjs"), "the server no longer loads the job summary; the scan is not reading it");
  const runs = RUNNERS.filter((f) => loaded.has(f));
  assert.deepEqual(
    runs,
    [],
    `server.mjs loads ${runs.join(" and ")} through its imports. The server reports on jobs and loops from their files and starts nothing: ` +
      "what a job is and its heartbeat are in jobs-config.mjs, a loop's definition in loop/config.mjs and its state in loop/state.mjs. Import those.",
  );
});

test("no module imports another in a circle", () => {
  // At load only: boards.mjs calls import("./boards-build.mjs") when a board
  // is built, and by then both modules have long finished loading.
  const g = graph({ lazy: false });
  assert.ok(g.size > 50, `the scan found ${g.size} modules`);
  const circles = [...g.keys()].filter((file) => reaches(g, file).has(file)).sort();
  assert.deepEqual(
    circles,
    [],
    `${circles.join(", ")}: each of these loads itself through its imports. One of them takes a name from another that ` +
      "imports it back. Move that name into a module that imports neither, as cards/refresh.mjs and jobs-config.mjs were.",
  );
});
