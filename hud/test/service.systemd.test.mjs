// The systemd user units under service/systemd/: the Linux counterpart of the
// launchd agent, for a host (a workstation) where nobody types `hud sync`.
// `remote run` never commits, and the archive bundles commits, so without the
// sync timer a host's daily archive never grows past its first commit.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url)).replace(/\/test$/, "");
const UNITS = path.join(MACHINERY, "service", "systemd");
const HUD_CLI = fs.readFileSync(path.join(MACHINERY, "hud"), "utf8");

/** A unit file as { section: { key: [values] } }. */
function unit(name) {
  const out = {};
  let section = null;
  for (const raw of fs.readFileSync(path.join(UNITS, name), "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const head = line.match(/^\[(.+)\]$/);
    if (head) {
      section = head[1];
      out[section] ??= {};
      continue;
    }
    const eq = line.indexOf("=");
    assert.ok(section && eq > 0, `${name}: unparseable line ${JSON.stringify(raw)}`);
    (out[section][line.slice(0, eq)] ??= []).push(line.slice(eq + 1));
  }
  return out;
}

/** The hud verb an ExecStart runs, checked against the dispatcher's own case arms. */
function verb(execStart) {
  const argv = execStart.split(/\s+/);
  assert.equal(argv[0], "%h/.local/bin/hud", "units run the command `hud link` installs");
  const top = argv[1];
  assert.match(HUD_CLI, new RegExp(`^\\s+${top}\\)`, "m"), `hud has no '${top}' verb`);
  return argv.slice(1).join(" ");
}

test("hud-sync.service commits the tree once per activation", () => {
  const u = unit("hud-sync.service");
  assert.deepEqual(u.Service.Type, ["oneshot"]);
  assert.equal(verb(u.Service.ExecStart[0]), "sync");
  assert.ok(u.Service.Environment.includes("HUD_ROOT=%h/hud"));
  assert.equal(u.Install, undefined, "the timer starts it, not the login");
});

test("hud-sync.timer fires hourly and catches up after the host was stopped", () => {
  const u = unit("hud-sync.timer");
  assert.deepEqual(u.Timer.OnCalendar, ["hourly"]);
  assert.deepEqual(u.Timer.Persistent, ["true"]);
  assert.deepEqual(u.Timer.Unit, ["hud-sync.service"]);
  assert.deepEqual(u.Install.WantedBy, ["timers.target"]);
});

test("hud-remote.service keeps the remote loop running", () => {
  const u = unit("hud-remote.service");
  assert.equal(verb(u.Service.ExecStart[0]), "remote run");
  assert.deepEqual(u.Service.Restart, ["always"]);
  assert.ok(u.Service.Environment.includes("HUD_ROOT=%h/hud"));
  assert.deepEqual(u.Install.WantedBy, ["default.target"]);
});

test("hud-loop@.service keeps one loop running, named by its instance", () => {
  const u = unit("hud-loop@.service");
  assert.equal(verb(u.Service.ExecStart[0]), "loop run %i");
  assert.deepEqual(u.Service.Restart, ["always"]);
  assert.deepEqual(u.Service.KillMode, ["process"], "a restart must not kill the acts in flight");
  assert.ok(u.Service.Environment.includes("HUD_ROOT=%h/hud"));
  assert.deepEqual(u.Install.WantedBy, ["default.target"]);
});

test("hud-job@.service runs one job by name, carries none of its settings, and never kills an act", () => {
  const u = unit("hud-job@.service");
  assert.equal(verb(u.Service.ExecStart[0]), "job run %i");
  assert.deepEqual(u.Service.Restart, ["always"]);
  assert.deepEqual(u.Service.KillMode, ["process"], "a restart must not kill the acts in flight");
  assert.equal(u.Service.Environment, undefined, "HUD_ROOT and PATH come from the drop-in hud job start writes");
  assert.deepEqual(u.Install.WantedBy, ["default.target"]);
});
