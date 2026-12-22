// A long-lived job loads its code once, so an update to the checkout is not
// live until the job restarts. code-change.mjs lets a supervised job notice
// that between cycles and exit, so systemd or launchd starts it again on the
// new code.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { codeStamp, codeWatcher, supervised } from "../code-change.mjs";

const HUD = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function tree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hud-code-"));
  fs.mkdirSync(path.join(dir, "remote"));
  fs.mkdirSync(path.join(dir, "test"));
  fs.writeFileSync(path.join(dir, "a.mjs"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "remote", "b.mjs"), "export const b = 1;\n");
  fs.writeFileSync(path.join(dir, "test", "t.test.mjs"), "\n");
  return dir;
}

// Each bump lands a distinct second later: two writes of the same length in
// one millisecond would otherwise carry the same stamp.
let bumps = 0;
function bump(file, text) {
  fs.writeFileSync(file, text);
  const later = new Date(Date.now() + 5000 + 1000 * ++bumps);
  fs.utimesSync(file, later, later);
}

test("supervised: systemd's INVOCATION_ID or a hud launchd label, and an explicit override", () => {
  assert.equal(supervised({}), false);
  assert.equal(supervised({ INVOCATION_ID: "abc" }), true);
  assert.equal(supervised({ XPC_SERVICE_NAME: "local.hud.job.remote" }), true);
  // A terminal on macOS carries XPC_SERVICE_NAME=0 or the terminal's own id.
  assert.equal(supervised({ XPC_SERVICE_NAME: "0" }), false);
  assert.equal(supervised({ XPC_SERVICE_NAME: "application.com.example.Terminal.123" }), false);
  assert.equal(supervised({ INVOCATION_ID: "abc", HUD_RESTART_ON_CODE_CHANGE: "0" }), false);
  assert.equal(supervised({ HUD_RESTART_ON_CODE_CHANGE: "1" }), true);
});

test("codeStamp changes when a module changes, appears or goes, and ignores tests", () => {
  const dir = tree();
  const s0 = codeStamp(dir);
  assert.equal(codeStamp(dir), s0, "stable when nothing changed");

  bump(path.join(dir, "test", "t.test.mjs"), "// edited\n");
  assert.equal(codeStamp(dir), s0, "a test file is not the job's code");

  bump(path.join(dir, "remote", "b.mjs"), "export const b = 2;\n");
  const s1 = codeStamp(dir);
  assert.notEqual(s1, s0, "an edited module");

  fs.writeFileSync(path.join(dir, "c.mjs"), "\n");
  const s2 = codeStamp(dir);
  assert.notEqual(s2, s1, "a new module");

  fs.rmSync(path.join(dir, "c.mjs"));
  assert.notEqual(codeStamp(dir), s2, "a removed module");
});

test("codeWatcher reports a change only when supervised", () => {
  const dir = tree();
  const off = codeWatcher({ dir, env: {} });
  bump(path.join(dir, "a.mjs"), "export const a = 2;\n");
  assert.equal(off(), null, "unsupervised: nobody would start it again, so never exit");

  const on = codeWatcher({ dir, env: { INVOCATION_ID: "x" } });
  assert.equal(on(), null, "nothing changed since it started");
  bump(path.join(dir, "a.mjs"), "export const a = 3;\n");
  const why = on();
  assert.match(why, /code changed/);
  assert.match(why, /restart/);
});

test("hud remote run exits 0 after a cycle once its code changed, when supervised", async () => {
  const code = tree();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-root-"));
  const bucket = fs.mkdtempSync(path.join(os.tmpdir(), "hud-bucket-"));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "hud-cache-"));
  fs.mkdirSync(path.join(root, "inbox"));
  fs.writeFileSync(path.join(root, "inbox", "n.md"), "# n\n");
  fs.writeFileSync(path.join(root, "hud.local.toml"), `[remote]\nurl = "file://${bucket}"\nhost = "laptop"\n`);
  const env = { ...process.env, HUD_REMOTE_CACHE: cache, HUD_ROOT: root, HUD_CODE_DIR: code, INVOCATION_ID: "test" };
  delete env.HUD_RESTART_ON_CODE_CHANGE;
  // Change the watched code while the first cycle's sleep is under way.
  const child = spawn(process.execPath, [path.join(HUD, "remote", "cli.mjs"), "run", "--interval", "5"], { env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  setTimeout(() => bump(path.join(code, "a.mjs"), "export const a = 9;\n"), 1500);
  const killer = setTimeout(() => child.kill("SIGKILL"), 20000);
  const status = await new Promise((r) => child.on("exit", (c) => r(c)));
  clearTimeout(killer);
  assert.equal(status, 0, out);
  assert.match(out, /code changed/);
});

test("the stamp of the real machinery is cheap and stable", () => {
  const a = codeStamp(HUD);
  const b = codeStamp(HUD);
  assert.equal(a, b);
});
