import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_LOCAL_TOML } from "../server.mjs";
import { jobsEnvOf, loadJobs, runJob } from "../jobs.mjs";
import { SHIM_DIR } from "../gh-token.mjs";

function tree(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-jobs-env-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), body);
  return root;
}

const PRINT = 'cmd = [' + JSON.stringify(process.execPath) + ', "-e", "console.log([process.env.HUD_OPERATOR, process.env.HUD_GH_TOKEN_COMMAND, process.env.PATH.split(require(\'path\').delimiter)[0]].join(\'|\'))"]';

test("[jobs.env] reaches a job's environment, with the gh-token shim first on PATH when it names a token command", async (t) => {
  const root = tree(t, {
    [CONFIG_LOCAL_TOML]: `[jobs]\nrun = ["show"]\n[jobs.env]\nHUD_OPERATOR = "octo-cat"\nHUD_GH_TOKEN_COMMAND = "/opt/mint-read-token --aud example"\n[jobs.show]\nkind = "command"\nevery = "5m"\n${PRINT}\n`,
  });
  const { jobs, env, errors } = loadJobs(root);
  assert.deepEqual(errors, []);
  assert.deepEqual(env, { HUD_OPERATOR: "octo-cat", HUD_GH_TOKEN_COMMAND: "/opt/mint-read-token --aud example" });
  const out = [];
  assert.equal(await runJob(root, jobs.get("show"), { once: true, stdout: (s) => out.push(s), env: { PATH: "/usr/bin:/bin", HOME: os.homedir() } }), 0);
  assert.equal(out.join("").trim(), `octo-cat|/opt/mint-read-token --aud example|${SHIM_DIR}`);
});

test("without [jobs.env] a job's environment is what it was", async (t) => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: `[jobs]\nrun = ["show"]\n[jobs.show]\nkind = "command"\nevery = "5m"\n${PRINT}\n` });
  const out = [];
  await runJob(root, loadJobs(root).jobs.get("show"), { once: true, stdout: (s) => out.push(s), env: { PATH: "/usr/bin:/bin" } });
  assert.equal(out.join("").trim(), "||/usr/bin");
});

test("a value shaped like a token is refused, and the job does not run on the rest", async (t) => {
  const tokens = [`ghp_${"a".repeat(36)}`, `echo github_pat_${"B".repeat(30)}`, "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0x.c2lnbmF0dXJlc2ln", "A".repeat(48)];
  for (const v of tokens) assert.match(jobsEnvOf({ X: v }).errors.join(), /looks like a token/, v);
  for (const v of ["gh auth token", "/path/to/mint-read-token --aud example --org acme", "octo-cat"]) assert.deepEqual(jobsEnvOf({ X: v }).errors, [], v);

  const root = tree(t, { [CONFIG_LOCAL_TOML]: `[jobs]\nrun = ["show"]\n[jobs.env]\nHUD_OPERATOR = "octo-cat"\nGH_TOKEN = "ghp_${"a".repeat(36)}"\n[jobs.show]\nkind = "command"\nevery = "5m"\n${PRINT}\n` });
  assert.match(loadJobs(root).errors.join(), /jobs\.env\.GH_TOKEN: looks like a token/);
  let err = "";
  const out = [];
  assert.equal(await runJob(root, loadJobs(root).jobs.get("show"), { once: true, stdout: (s) => out.push(s), stderr: (s) => (err += s), env: { PATH: "/usr/bin:/bin" } }), 2);
  assert.deepEqual(out, []);
  assert.match(err, /not running show until \[jobs\.env\]/);
});

test("[jobs.env] names and values are checked", () => {
  assert.match(jobsEnvOf({ "lower-case": "x" }).errors.join(), /upper-case letters/);
  assert.match(jobsEnvOf({ HUD_ROOT: "/x" }).errors.join(), /set by the runner/);
  assert.match(jobsEnvOf({ N: 3 }).errors.join(), /must be a string/);
  assert.match(jobsEnvOf("x").errors.join(), /not a table/);
  assert.deepEqual(jobsEnvOf(undefined), { env: {}, errors: [] });
});
