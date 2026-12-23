import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SHIM_DIR, commandFor, withGhToken } from "../gh-token.mjs";
import { childEnv } from "../loop/tick.mjs";

// A fake "real" gh that reports the token it was given, and token commands
// that count how often they run. Tokens here are made up.
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-token-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\nif [ "$1 $2" = "auth token" ]; then echo stored-login-token; exit 0; fi\necho "token=${GH_TOKEN:-none} use=${HUD_GH_TOKEN_USE:-} args=$*"\n', { mode: 0o755 });
  const cmd = (name, token) => {
    const f = path.join(dir, `${name}.count`);
    return `echo x >> '${f}'; echo ${token}`;
  };
  const count = (name) => {
    try {
      return fs.readFileSync(path.join(dir, `${name}.count`), "utf8").split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  const run = (env, args = ["api", "user"]) => {
    const r = spawnSync(path.join(SHIM_DIR, "gh"), args, {
      encoding: "utf8",
      env: { PATH: [SHIM_DIR, bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter), XDG_RUNTIME_DIR: path.join(dir, "run"), ...env },
    });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  return { dir, cmd, count, run };
}

test("with no token command configured, nothing changes", () => {
  const env = { PATH: "/usr/bin" };
  assert.equal(withGhToken(env), env);
  assert.deepEqual(commandFor("read", {}), { cmd: null });
  assert.deepEqual(commandFor("post", {}), { cmd: null });
});

test("a configured command puts the shim first on a loop child's PATH, once", () => {
  const env = withGhToken({ PATH: `/usr/bin${path.delimiter}${SHIM_DIR}`, HUD_GH_TOKEN_COMMAND: "mint" });
  assert.equal(env.PATH, `${SHIM_DIR}${path.delimiter}/usr/bin`);
  const had = process.env.HUD_GH_TOKEN_COMMAND;
  process.env.HUD_GH_TOKEN_COMMAND = "mint";
  try {
    assert.ok(childEnv("/tmp/root").PATH.startsWith(SHIM_DIR + path.delimiter), "discover, acts and triage all get it");
  } finally {
    if (had === undefined) delete process.env.HUD_GH_TOKEN_COMMAND;
    else process.env.HUD_GH_TOKEN_COMMAND = had;
  }
});

test("a read mints once and reuses the token while fresh; past its TTL it mints again", (t) => {
  const { cmd, count, run } = setup(t);
  const env = { HUD_GH_TOKEN_COMMAND: cmd("read", "tok-read") };
  assert.deepEqual(run(env), { code: 0, out: "token=tok-read use= args=api user", err: "" });
  assert.equal(run(env).out, "token=tok-read use= args=api user");
  assert.equal(count("read"), 1, "the second call used the cached token");
  run({ ...env, HUD_GH_TOKEN_TTL: "0" });
  assert.equal(count("read"), 2, "a TTL of 0 mints every time");
});

test("the posting token goes only to a post, and a read never runs the post command", (t) => {
  const { cmd, count, run } = setup(t);
  const env = { HUD_GH_TOKEN_COMMAND: cmd("read", "tok-read"), HUD_GH_POST_TOKEN_COMMAND: cmd("post", "tok-post") };
  assert.equal(run(env).out, "token=tok-read use= args=api user");
  assert.equal(run({ ...env, HUD_GH_TOKEN_USE: "discovery" }).out, "token=tok-read use=discovery args=api user", "discovery falls back to the read command, never the post one");
  assert.equal(count("post"), 0);
  assert.equal(run({ ...env, HUD_GH_TOKEN_USE: "post" }).out, "token=tok-post use=post args=api user");
  assert.equal(count("post"), 1);
});

test("discovery uses its own command when one is set", (t) => {
  const { cmd, count, run } = setup(t);
  const env = { HUD_GH_TOKEN_COMMAND: cmd("read", "tok-read"), HUD_GH_DISCOVERY_TOKEN_COMMAND: cmd("disc", "tok-disc") };
  assert.equal(run({ ...env, HUD_GH_TOKEN_USE: "discovery" }).out, "token=tok-disc use=discovery args=api user");
  assert.equal(run(env).out, "token=tok-read use= args=api user");
  assert.equal(count("disc"), 1);
});

test("it fails closed: a failed mint, a post with no post command, or an unknown use runs no gh", (t) => {
  const { run } = setup(t);
  const failed = run({ HUD_GH_TOKEN_COMMAND: "echo secret-ish >&2; exit 3" });
  assert.equal(failed.code, 1);
  assert.equal(failed.out, "", "the real gh did not run, so no stored login was used");
  assert.match(failed.err, /HUD_GH_TOKEN_COMMAND failed \(exit 3\).*not running gh with a stored login/);

  const empty = run({ HUD_GH_TOKEN_COMMAND: "true" });
  assert.equal(empty.code, 1);
  assert.match(empty.err, /printed nothing/);

  const post = run({ HUD_GH_TOKEN_COMMAND: "echo tok-read", HUD_GH_TOKEN_USE: "post" });
  assert.equal(post.code, 1);
  assert.equal(post.out, "");
  assert.match(post.err, /posting needs HUD_GH_POST_TOKEN_COMMAND/);

  const odd = run({ HUD_GH_TOKEN_COMMAND: "echo tok-read", HUD_GH_TOKEN_USE: "admin" });
  assert.equal(odd.code, 1);
  assert.match(odd.err, /not one of read, discovery, post/);
});

test("the shim never prints the token, and its cache is private", (t) => {
  const { dir, run } = setup(t);
  const r = run({ HUD_GH_TOKEN_COMMAND: "echo tok-hidden; echo 'minting' >&2" });
  assert.doesNotMatch(r.err, /tok-hidden/);
  const cache = fs.readdirSync(path.join(dir, "run")).find((d) => d.startsWith("hud-gh-"));
  const st = fs.statSync(path.join(dir, "run", cache));
  assert.equal(st.mode & 0o077, 0, "the cache directory is the user's alone");
  for (const f of fs.readdirSync(path.join(dir, "run", cache))) assert.equal(fs.statSync(path.join(dir, "run", cache, f)).mode & 0o077, 0, f);
});

test("a token command that runs gh reaches the real gh, so `gh auth token` keeps a use on the stored login", (t) => {
  const { cmd, run } = setup(t);
  const env = { HUD_GH_TOKEN_COMMAND: cmd("read", "tok-read"), HUD_GH_DISCOVERY_TOKEN_COMMAND: "gh auth token" };
  const r = run({ ...env, HUD_GH_TOKEN_USE: "discovery" });
  assert.deepEqual(r, { code: 0, out: "token=stored-login-token use=discovery args=api user", err: "" });
});

test("a token command that names the shim by its path is refused, not run forever", (t) => {
  const { run } = setup(t);
  const r = run({ HUD_GH_TOKEN_COMMAND: `'${path.join(SHIM_DIR, "gh")}' auth token` });
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.match(r.err, /HUD_GH_TOKEN_COMMAND failed .*ran the gh-token shim/);
});
