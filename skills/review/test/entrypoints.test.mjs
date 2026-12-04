// The skill is installed as a symlink (~/.claude/skills/review -> the repo),
// so every script is run through one. A script that decides "am I being run
// directly?" by comparing paths without resolving symlinks never runs its
// main() that way: it prints nothing and exits 0, which reads as success.
// Each script with that check must behave the same through a symlinked skill
// folder as from its real path.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SKILL = path.resolve(import.meta.dirname, "..");
const SCRIPTS = path.join(SKILL, "scripts");

const entrypoints = fs
  .readdirSync(SCRIPTS)
  .filter((f) => f.endsWith(".mjs"))
  .filter((f) => /process\.argv\[1\][^\n]*import\.meta\.url|import\.meta\.url[^\n]*process\.argv\[1\]/.test(fs.readFileSync(path.join(SCRIPTS, f), "utf8")));

const run = (file) => {
  const r = spawnSync(process.execPath, [file], { encoding: "utf8", input: "", timeout: 20000, cwd: os.tmpdir() });
  return { status: r.status, out: (r.stdout + r.stderr).replaceAll(SKILL, "<skill>") };
};

test("the scripts with a run-directly check are found", () => {
  assert.ok(entrypoints.includes("postable.mjs"), entrypoints.join(", "));
  assert.ok(entrypoints.length >= 5, entrypoints.join(", "));
});

for (const name of entrypoints) {
  test(`${name} run through a symlinked skill folder behaves as from its real path`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-link-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const link = path.join(dir, "review");
    fs.symlinkSync(SKILL, link);

    const real = run(path.join(SCRIPTS, name));
    const linked = run(path.join(link, "scripts", name));
    assert.ok(real.status !== 0 || real.out.trim() !== "", `${name} from its real path says something with no arguments`);
    assert.equal(linked.status, real.status, `${name}: exit status differs through the symlink`);
    assert.equal(linked.out.replaceAll(link, "<skill>"), real.out, `${name}: output differs through the symlink`);
  });
}
