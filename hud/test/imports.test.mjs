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
//   3. No other command is imported by anything.
//   4. The server loads nothing that runs a job or a loop.
//   5. No module imports another in a circle.
//   6. Reading the tree loads the remote's config, and none of the rest of it.
//   7. `hud job` loads what runs a job when a job is run, and not before.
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
 * What runs a job or a loop, or asks the service manager to. The server only
 * reads: it reports on jobs and loops from their files and starts nothing.
 */
const RUNNERS = ["jobs.mjs", "jobs-run.mjs", "loop.mjs", "loop/cli.mjs", "loop/tick.mjs", "service/manager.mjs"];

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

// A command is a module that reads the command line: `hud <verb>`, a unit or
// a loop runs it. What a command and another module both need is in a module
// of its own, beside the command: the board format in boards-format.mjs for
// `hud board`, a project's inventory in project-inventory.mjs for `hud project`.
test("nothing imports a command, but for what starts the server", () => {
  const g = graph();
  const cmds = commands();
  for (const known of ["server.mjs", "mail.mjs", "chat.mjs", "loop.mjs", "jobs.mjs", "mcp.mjs", "remote/cli.mjs", "boards.mjs", "project.mjs"]) {
    assert.ok(cmds.includes(known), `${known} reads the command line, and the scan did not find that`);
  }
  // server.mjs has its own rule, above.
  const extra = [];
  for (const [file, imports] of g) for (const to of imports) if (to !== "server.mjs" && cmds.includes(to)) extra.push(`${file} imports ${to}`);
  assert.deepEqual(
    extra.sort(),
    [],
    `${extra.join("; ")}. ${extra.length === 1 ? "That is a command" : "Those are commands"}: \`hud\` runs a command, and a module that imports one loads all of it to get a helper. ` +
      "Move what both need into a module of its own and import that, as tree.mjs, claude-code.mjs, jobs-config.mjs, boards-format.mjs and project-inventory.mjs are. " +
      "The command can go on exporting the name for its tests.",
  );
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
  // An import("…") counts too: a module loaded when its line runs is still
  // one its importer depends on.
  const g = graph();
  assert.ok(g.size > 50, `the scan found ${g.size} modules`);
  const circles = [...g.keys()].filter((file) => reaches(g, file).has(file)).sort();
  assert.deepEqual(
    circles,
    [],
    `${circles.join(", ")}: each of these loads itself through its imports. One of them takes a name from another that ` +
      "imports it back. Move that name into a module that imports neither, as cards/refresh.mjs and jobs-config.mjs were.",
  );
});

test("reading the tree loads the remote's config, and none of the rest of it", () => {
  const g = graph();
  assert.ok(g.has("remote/config.mjs") && g.has("remote/sync.mjs"), "the scan did not find the remote modules");
  const remote = [...reaches(g, "tree.mjs")].filter((f) => f.startsWith("remote/")).sort();
  const extra = remote.filter((f) => f !== "remote/config.mjs");
  assert.deepEqual(
    extra,
    [],
    `tree.mjs loads ${extra.join(", ")} through its imports. It is below every tool, and of the remote it needs only what [remote] and ` +
      "[read.<name>] say, which remote/config.mjs reads. What config.mjs and the modules that push, pull and sign in both need is " +
      "defined in config.mjs: they import it from there, and config.mjs imports none of them.",
  );
  assert.deepEqual(remote, ["remote/config.mjs"], "tree.mjs no longer loads remote/config.mjs; the scan is not reading it");
});

test("the job command loads what runs a job when a job is run, and not before", () => {
  const atStart = reaches(graph({ lazy: false }), "jobs.mjs");
  assert.ok(atStart.has("jobs-status.mjs") && atStart.has("service/manager.mjs"), "jobs.mjs no longer loads the status summary or the service manager; the scan is not reading it");
  const early = ["jobs-run.mjs", "loop/tick.mjs"].filter((f) => atStart.has(f));
  assert.deepEqual(
    early,
    [],
    `jobs.mjs loads ${early.join(" and ")} at start. \`hud job status\`, list, start and stop read files and ask the service manager, ` +
      "and need none of what runs a job. jobs.mjs loads jobs-run.mjs with import(), where a job is run: keep what only a run needs in jobs-run.mjs.",
  );
  assert.ok(reaches(graph(), "jobs.mjs").has("jobs-run.mjs"), "jobs.mjs no longer loads jobs-run.mjs at all, so `hud job run` has nothing to run a job with");
});
