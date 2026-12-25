// A loop's acts never wait on mail. The user's Claude hooks are user-level,
// so they run in a loop's headless acts too; the mail SessionStart hook
// would tell an act to run `hud mail watch` in the foreground, and the act
// would wait on mail nobody sends, never print its result line, and hold its
// slot until act.timeout. The loop sets HUD_MAIL=off on everything it starts,
// which silences the hooks and the watch. These tests read the environment
// each child actually got, and run the watch for real inside a fake act.
// Temp trees only; no model, no GitHub, no real settings or caches.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readActs, tick } from "../loop.mjs";
import { hasText } from "./wait.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url)).replace(/\/test$/, "");
const HUD_CLI = path.join(MACHINERY, "hud");

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-act-hang-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

function loopTree(t, def) {
  const root = tmp(t, "root");
  fs.mkdirSync(path.join(root, "loops"));
  fs.writeFileSync(path.join(root, "loops/example.json"), JSON.stringify({ schema: "hud.loop/1", title: "example", every: "20m", caps: { per_day: 20, concurrent: 5, attempts: 2 }, ...def }));
  return root;
}

const readState = (root) => JSON.parse(fs.readFileSync(path.join(root, "loops/example/state.json"), "utf8"));

/**
 * Runs with the suite's own HUD_MAIL set to something other than off, so a
 * child sees off only if the loop put it there (the suite may itself run
 * inside a loop's act, which has it off).
 */
function mailOn(t) {
  const was = process.env.HUD_MAIL;
  process.env.HUD_MAIL = "on";
  t.after(() => {
    if (was === undefined) delete process.env.HUD_MAIL;
    else process.env.HUD_MAIL = was;
  });
}

/** One real tick (its own discover) that waits for every act it started to settle. */
async function tickAndSettle(root, opts = {}) {
  let left;
  let done;
  const settled = new Promise((r) => (done = r));
  const p = await tick(root, "example", {
    onSettled: () => {
      if (--left === 0) done();
    },
    ...opts,
  });
  left = p.dispatch.length;
  if (left) await settled;
  return p;
}

/** Waits for `file` to have its text, which lands a moment after the file itself. */
async function waitForFile(file, ms = 5000) {
  for (let i = 0; i < ms / 20 && !hasText(file); i++) await new Promise((r) => setTimeout(r, 20));
}

/** A `node -e` script that writes the HUD_MAIL it was given to out/<name>.txt, then runs `tail`. */
const writesEnv = (name, tail = "") => [
  "node",
  "-e",
  `const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/${name}.txt',String(process.env.HUD_MAIL));${tail}`,
];

test("every child the loop starts (discover, triage, act, on_dispatch, notify) runs with HUD_MAIL=off", async (t) => {
  mailOn(t);
  const root = loopTree(t, {
    discover: writesEnv("discover", "console.log(JSON.stringify([{id:'o/r#1',generation:'g1',number:1}]))"),
    // The act leaves no done mark, so it fails and the failed outcome reaches notify.
    act: { cmd: writesEnv("act"), timeout: "1m", triage: { cmd: writesEnv("triage", "console.log(JSON.stringify({mode:'full',why:'test'}))") }, on_dispatch: writesEnv("on_dispatch") },
    done: { file: "marks/{number}.json", equals: { gen: "{generation}" } },
    notify: { cmd: writesEnv("notify"), outcomes: ["failed"] },
  });
  const p = await tickAndSettle(root);
  assert.equal(p.dispatch.length, 1, "the discovered item was dispatched");
  const got = {};
  for (const name of ["discover", "triage", "act", "on_dispatch", "notify"]) {
    const file = path.join(root, "out", `${name}.txt`);
    await waitForFile(file); // on_dispatch and notify are fire and forget
    got[name] = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "(never ran)";
  }
  assert.deepEqual(got, { discover: "off", triage: "off", act: "off", on_dispatch: "off", notify: "off" });
});

test("an act that runs the SessionStart hook's `hud mail watch` for real still finishes and reports its cost", async (t) => {
  mailOn(t);
  // If the watch did arm (the bug), it outlives the act the timeout kills;
  // stop it. Registered before the tree is, so it runs before the tree is
  // removed (after hooks run in order).
  let root;
  t.after(() => {
    try {
      process.kill(Number.parseInt(fs.readFileSync(path.join(root, ".generated/mail/watch/loop-review-1.pid"), "utf8"), 10), "SIGTERM");
    } catch {
      // never armed
    }
  });
  root = loopTree(t, {
    discover: ["true"],
    act: {
      // What the start hook tells a session to run, run in the foreground as
      // a headless act would, then the act's final result line. The watch's
      // own environment says interactive (cli), so only the loop's HUD_MAIL
      // stands between it and a wait with no end.
      cmd: [
        "node",
        "-e",
        [
          "const {spawnSync}=require('child_process');const fs=require('fs');",
          "spawnSync('bash',[process.env.HUD_CLI_UNDER_TEST,'mail','watch','--session','loop-review-1','--interval','0.2'],{stdio:['ignore','inherit','inherit'],env:{...process.env,CLAUDE_CODE_ENTRYPOINT:'cli'}});",
          "fs.mkdirSync('marks',{recursive:true});fs.writeFileSync('marks/'+process.argv[1]+'.json',JSON.stringify({gen:process.argv[2]}));",
          "console.log(JSON.stringify({type:'result',total_cost_usd:0.25}));",
        ].join(""),
        "{number}",
        "{generation}",
      ],
      timeout: "20s",
      cost_field: "total_cost_usd",
      env: { HUD_CLI_UNDER_TEST: HUD_CLI, HUD_REMOTE_CACHE: tmp(t, "cache"), CLAUDE_CONFIG_DIR: tmp(t, "claude"), HUD_PORT: "1" },
    },
    done: { file: "marks/{number}.json", equals: { gen: "{generation}" } },
  });
  // A tree with a mail address and a peer, so a watch that armed would wait
  // for mail to loop-review-1 that nobody sends.
  fs.writeFileSync(path.join(root, "hud.toml"), `[read.a]\nremote = "a"\n`);
  fs.writeFileSync(path.join(root, "hud.local.toml"), `[remote]\nurl = "file://${tmp(t, "bucket")}"\nhost = "b"\n`);

  const began = Date.now();
  await tickAndSettle(root, { discover: async () => [{ id: "o/r#1", generation: "g1", number: 1 }] });
  const took = Date.now() - began;
  const [act] = readActs(root, "example");
  assert.ok(took < 10_000, `the act finished in ${took}ms, well under its 20s timeout`);
  assert.equal(act.signal, null, "not killed");
  assert.equal(act.outcome, "done");
  assert.equal(act.cost_usd, 0.25, "the loop read the act's cost line");
  const log = fs.readFileSync(path.join(root, readState(root).items["o/r#1"].log), "utf8");
  assert.match(log, /mail watch is off in this session/);
});
