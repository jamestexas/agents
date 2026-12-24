// The package's file list, checked without building the package.
//
// melange.yaml stages the HUD's modules by name. A module that a staged one
// imports and the list leaves out makes a package that fails at import. Only
// `melange test` noticed that, and CI does not run it: the list had fallen 23
// modules behind the code. These checks need no melange:
//
//   1. Every staging line is one this test can read.
//   2. Every module a staged module imports is staged too.
//   3. Staged into an empty directory, server.mjs imports, binds and
//      answers, which is what the package's own test is there to show.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { HUD, specifiers } from "./import-graph.mjs";

const MELANGE = path.join(HUD, "melange.yaml");
const DEST = '"${{targets.destdir}}/usr/share/hud/';

/** The shell of one pipeline step, by the step's name. */
function runsOf(yaml, step) {
  const lines = yaml.split("\n");
  const named = lines.findIndex((l) => l.trim() === `- name: ${step}`);
  assert.ok(named !== -1, `melange.yaml has no pipeline step named "${step}"`);
  const at = lines.findIndex((l, i) => i > named && /^\s*runs: \|$/.test(l));
  assert.ok(at !== -1, `the step "${step}" has no runs: | block`);
  const indent = lines[at].search(/\S/);
  const body = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== "" && line.search(/\S/) <= indent) break;
    body.push(line);
  }
  return body.join("\n");
}

/** What a shell glob in hud/ matches: `*` within one path segment, files only, no dotfiles. */
function expand(pattern) {
  if (!pattern.includes("*")) return [pattern];
  const walk = (dir, [head, ...rest]) => {
    const re = new RegExp("^" + head.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
    return fs
      .readdirSync(path.join(HUD, dir), { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && re.test(e.name))
      .flatMap((e) => (rest.length ? (e.isDirectory() ? walk(path.join(dir, e.name), rest) : []) : e.isFile() ? [path.join(dir, e.name)] : []));
  };
  return walk("", pattern.split("/"));
}

/** Lines of a staging step that stage nothing. */
const STAGES_NOTHING = [/^\[ -f "\$f" \] \|\| continue$/, /^test -f "\$\{\{targets\.destdir\}\}\/usr\/share\/hud\/\S+"$/];

/**
 * The files a staging step installs, by path from hud/. Two forms are read:
 *
 *   install -Dm644 <file> "${{targets.destdir}}/usr/share/hud/<file>"
 *   for f in <files and globs>; do … install -Dm644 "$f" "<dest>/$f" … done
 *
 * The UI step's loop installs to `ui/$(basename "$f")`, which for `ui/*` is
 * the same path. Any other line fails the test rather than being skipped,
 * unless it is one of STAGES_NOTHING: a file staged by a command this cannot
 * read would be a file these checks never see.
 */
function staged(script) {
  const lines = script
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const files = [];
  let loop = null;
  for (const line of lines) {
    const start = /^for f in (.+); do$/.exec(line);
    if (start) loop = start[1].split(/\s+/);
    else if (line === "done") loop = null;
    else if (STAGES_NOTHING.some((re) => re.test(line))) continue;
    else {
      const one = /^install -Dm644 (\S+)\s+"\$\{\{targets\.destdir\}\}\/usr\/share\/hud\/(\S+)"$/.exec(line);
      if (!loop && one && one[1] === one[2]) files.push(one[1]);
      else if (loop && line === `install -Dm644 "$f" ${DEST}$f"`) files.push(...loop.flatMap(expand));
      else if (loop && loop.every((p) => /^ui\/[^/]+$/.test(p)) && line === `install -Dm644 "$f" ${DEST}ui/$(basename "$f")"`) files.push(...loop.flatMap(expand));
      else assert.fail(`a staging step in melange.yaml has a line this test cannot read:\n  ${line}\nWrite it as one of the two forms staged() reads, or teach staged() the new one.`);
    }
  }
  return files;
}

function stagedFiles() {
  const yaml = fs.readFileSync(MELANGE, "utf8");
  return [...staged(runsOf(yaml, "Stage the HUD machinery")), ...staged(runsOf(yaml, "Stage the UI"))];
}

test("the staging list is read whole: forms, globs and continuation lines", () => {
  const script = [
    "# a comment",
    `install -Dm644 server.mjs   ${DEST}server.mjs"`,
    "install -Dm644 container-entry.mjs \\",
    `  ${DEST}container-entry.mjs"`,
    "for f in tree.mjs \\",
    "         remote/*.mjs; do",
    '  [ -f "$f" ] || continue',
    `  install -Dm644 "$f" ${DEST}$f"`,
    "done",
  ].join("\n");
  const got = staged(script);
  assert.deepEqual(got.slice(0, 3), ["server.mjs", "container-entry.mjs", "tree.mjs"]);
  assert.ok(got.includes("remote/config.mjs") && got.every((f) => !f.includes("*")), `the glob was not expanded: ${got.join(" ")}`);
  assert.throws(() => staged(`install -Dm644 a.mjs ${DEST}b.mjs"`), /cannot read/, "a file staged under another name is not skipped");
  assert.throws(() => staged('cp -r cards "$dest"'), /cannot read/, "a file staged by another command is not skipped");
});

test("every module a staged module imports is staged", () => {
  const files = stagedFiles();
  const have = new Set(files);
  assert.equal(have.size, files.length, `melange.yaml stages a file twice: ${files.filter((f, i) => files.indexOf(f) !== i).join(", ")}`);
  for (const entry of ["server.mjs", "container-entry.mjs", "tree.mjs", "ui/index.html"]) assert.ok(have.has(entry), `${entry} is not staged; the list was not read`);
  for (const f of files) assert.ok(fs.existsSync(path.join(HUD, f)), `melange.yaml stages ${f}, which is not a file under hud/`);

  // Followed through the modules that are missing too, so one run names them all.
  const missing = new Map();
  const queue = files.filter((f) => f.endsWith(".mjs") && !f.startsWith("ui/"));
  const seen = new Set(queue);
  while (queue.length) {
    const from = queue.pop();
    for (const spec of specifiers(fs.readFileSync(path.join(HUD, from), "utf8"))) {
      const to = path.relative(HUD, path.resolve(path.dirname(path.join(HUD, from)), spec));
      if (!have.has(to) && !missing.has(to)) missing.set(to, from);
      if (!seen.has(to) && fs.existsSync(path.join(HUD, to))) {
        seen.add(to);
        queue.push(to);
      }
    }
  }
  const names = [...missing.keys()].sort();
  assert.deepEqual(
    names,
    [],
    `melange.yaml does not stage ${names.map((to) => `${to} (imported by ${missing.get(to)})`).join(", ")}. The package would fail when that import runs. ` +
      'Add each to the "Stage the HUD machinery" step, or stop a staged module from importing it.',
  );
});

test("staged as the package stages it, the server imports, binds and answers", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hud-package-"));
  try {
    const share = path.join(tmp, "usr/share/hud");
    for (const f of stagedFiles()) {
      fs.mkdirSync(path.dirname(path.join(share, f)), { recursive: true });
      fs.copyFileSync(path.join(HUD, f), path.join(share, f));
    }
    const root = path.join(tmp, "tree");
    fs.mkdirSync(path.join(root, "projects/alpha"), { recursive: true });
    // An empty [cards] table: a tree with no panels, so nothing is read outside it.
    fs.writeFileSync(path.join(root, "hud.toml"), "[cards]\n");
    fs.writeFileSync(path.join(root, "projects/alpha/CONTEXT.md"), "# Alpha\n");
    // The package's own test imports server.mjs and looks for createServer.
    // This goes on to ask the routes that reach the other staged modules.
    // The two paths go by the environment: a command's "am I the script that
    // was run" check reads the first argument as a path.
    const script = `
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      const { STAGED: share, HUD_ROOT: root } = process.env;
      const { createServer } = await import(pathToFileURL(path.join(share, "server.mjs")).href);
      if (typeof createServer !== "function") throw new Error("server.mjs does not export createServer");
      const server = createServer({ root });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = "http://127.0.0.1:" + server.address().port;
      const out = {};
      for (const p of ["/", "/ui/mermaid.min.js", "/api/config", "/api/tree", "/api/cards", "/api/job", "/api/projects", "/api/project?name=alpha"]) {
        const r = await fetch(base + p);
        out[p] = r.status;
        await r.arrayBuffer();
      }
      console.log(JSON.stringify(out));
      server.close();
      process.exit(0);
    `;
    const home = path.join(tmp, "home");
    fs.mkdirSync(home);
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 60000,
      cwd: tmp,
      env: { PATH: process.env.PATH, HOME: home, HUD_ROOT: root, STAGED: share, TZ: "UTC" },
    });
    assert.equal(r.status, 0, `the staged server did not come up:\n${r.stderr}`);
    const got = JSON.parse(r.stdout.trim().split("\n").pop());
    for (const [route, status] of Object.entries(got)) assert.equal(status, 200, `${route} answered ${status} from the staged copy`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
