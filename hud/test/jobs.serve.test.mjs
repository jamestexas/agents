// `hud start` and `hud stop` when the server is a job and an old,
// backgrounded server still holds the port. The real dispatcher runs; the
// jobs runner it calls is a fake (HUD_JOBS_JS), so nothing reaches systemd.
// The server holding the port is a real `node server.mjs` on a temp tree.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const MACHINERY = fs.realpathSync(path.join(import.meta.dirname, ".."));
const skip = process.platform === "darwin" ? "macOS keeps the server's launchd agent" : spawnSync("sh", ["-c", "command -v lsof"]).status !== 0 ? "no lsof" : false;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const run = (argv, env) =>
  new Promise((resolve) => execFile("bash", [path.join(MACHINERY, "hud"), ...argv], { env: { ...process.env, ...env }, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-serve-"));
  const port = await freePort();
  const log = path.join(root, "jobs-calls.log");
  const fake = path.join(root, "fake-jobs.mjs");
  // The fake refuses a start the way the job layer does with the port held.
  fs.writeFileSync(fake, `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");\nif (process.argv[2] === "start") { process.stderr.write("not starting serve: port held by pid 1\\n"); process.exit(1); }\n`);
  // The old way: a backgrounded server this checkout started.
  const old = spawn(process.execPath, [path.join(MACHINERY, "server.mjs")], { env: { ...process.env, HUD_ROOT: root, HUD_PORT: String(port) }, stdio: "ignore" });
  t.after(() => {
    try {
      old.kill("SIGKILL");
    } catch {
      /* gone */
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const env = { HUD_ROOT: root, HUD_PORT: String(port), HUD_HOST: "127.0.0.1", HUD_JOBS_JS: fake };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  return { old, env, calls };
}

test("hud start goes through the job layer's refusal and never reports serving from the old server", { skip }, async (t) => {
  const { env, calls } = await setup(t);
  const r = await run(["start"], env);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /not starting serve: port held/);
  assert.doesNotMatch(r.stdout, /serving/);
  assert.deepEqual(calls(), ["serves", "start serve"]);
});

test("hud stop stops the serve job and the old backgrounded server too", { skip }, async (t) => {
  const { old, env, calls } = await setup(t);
  const exited = new Promise((r) => old.on("exit", r));
  const r = await run(["stop"], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(calls().includes("stop serve"));
  assert.match(r.stdout, new RegExp(`stopped node server.mjs \\(pid ${old.pid}\\)`));
  await exited;
});
