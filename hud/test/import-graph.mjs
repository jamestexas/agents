// Reads hud's import lines: which module imports which. For the tests that
// hold rules about that (imports.test.mjs) and for the one that checks the
// package stages what its modules import (package.test.mjs).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HUD = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Not the HUD's own modules: its tests, the page, and the add-ons. */
const NOT_MODULES = new Set(["test", "ui", "mod", "skills", "templates", "node_modules"]);

export function modules(dir = HUD) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) return NOT_MODULES.has(e.name) ? [] : modules(abs);
    return e.name.endsWith(".mjs") ? [abs] : [];
  });
}

/** A module's source with its whole-line comments blanked. */
export const codeOf = (source) =>
  source
    .split("\n")
    .map((line) => (/^\s*(\/\/|\/\*|\*)/.test(line) ? "" : line))
    .join("\n");

/** Every module that reads the command line, by path from hud/. */
export const commands = () =>
  modules()
    .filter((abs) => codeOf(fs.readFileSync(abs, "utf8")).includes("process.argv"))
    .map((abs) => path.relative(HUD, abs));

/**
 * The relative specifiers a module imports: `import … from`, `export … from`
 * and `import("…")` with a literal. A whole-line comment is skipped, so an
 * import named in prose is not an edge. `lazy: false` leaves out `import("…")`,
 * which runs when its line does and not when the module loads.
 */
export function specifiers(source, { lazy = true } = {}) {
  const code = codeOf(source);
  const out = [];
  for (const m of code.matchAll(/^\s*(?:import|export)\s+(?:[\w$*{},\s]+?\s+from\s+)?["']([^"']+)["']/gm)) out.push(m[1]);
  if (lazy) for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]);
  return out.filter((s) => s.startsWith("."));
}

/** Every module under hud/, by path from hud/, with the modules it imports. */
export function graph(opts) {
  const g = new Map();
  for (const abs of modules()) {
    const imports = specifiers(fs.readFileSync(abs, "utf8"), opts).map((s) => path.relative(HUD, path.resolve(path.dirname(abs), s)));
    g.set(path.relative(HUD, abs), [...new Set(imports)]);
  }
  return g;
}

/** Everything `from` loads, directly or through what it imports. */
export function reaches(g, from) {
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
