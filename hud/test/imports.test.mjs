// Who may import the server, and what the tree's reader may import.
//
// server.mjs is the page's HTTP server. It used to be where every tool also
// found the tree and read its config, so a mail hook or a loop pass loaded the
// whole server, and the server sat in an import cycle with the jobs and loops
// it reports on. That code is in tree.mjs now. Two rules keep it there:
//
//   1. Only what starts the server imports server.mjs.
//   2. Nothing tree.mjs loads leads back to tree.mjs, or to the server.
//
// Read from the import lines themselves, so a new module is covered the day
// it is written. Tests are exempt: they reach the moved names through
// server.mjs, which still exports them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HUD = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** What starts the server, and so may import it. */
const STARTS_THE_SERVER = ["container-entry.mjs"];

/** Not the HUD's own modules: its tests, the page, and the add-ons. */
const NOT_MODULES = new Set(["test", "ui", "mod", "skills", "templates", "node_modules"]);

function modules(dir = HUD) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) return NOT_MODULES.has(e.name) ? [] : modules(abs);
    return e.name.endsWith(".mjs") ? [abs] : [];
  });
}

/**
 * The relative specifiers a module imports: `import … from`, `export … from`
 * and `import("…")` with a literal. A whole-line comment is skipped, so an
 * import named in prose is not an edge.
 */
function specifiers(source) {
  const code = source
    .split("\n")
    .map((line) => (/^\s*(\/\/|\/\*|\*)/.test(line) ? "" : line))
    .join("\n");
  const out = [];
  for (const m of code.matchAll(/^\s*(?:import|export)\s+(?:[\w$*{},\s]+?\s+from\s+)?["']([^"']+)["']/gm)) out.push(m[1]);
  for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]);
  return out.filter((s) => s.startsWith("."));
}

/** Every module under hud/, by path from hud/, with the modules it imports. */
function graph() {
  const g = new Map();
  for (const abs of modules()) {
    const imports = specifiers(fs.readFileSync(abs, "utf8")).map((s) => path.relative(HUD, path.resolve(path.dirname(abs), s)));
    g.set(path.relative(HUD, abs), [...new Set(imports)]);
  }
  return g;
}

/** Everything `from` loads, directly or through what it imports. */
function reaches(g, from) {
  const seen = new Set();
  const queue = [...(g.get(from) ?? [])];
  while (queue.length) {
    const next = queue.pop();
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(g.get(next) ?? []));
  }
  return seen;
}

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
