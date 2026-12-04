// hud tidy: the report of what would leave the live tree for archive/. It
// moves nothing; every line is a proposal. Two rules:
//   - a PR folder whose pull request is merged or closed,
//   - a project whose CONTEXT.md says `status: done` (its PR folders go with it).
// A PR folder whose repository cannot be told, or whose state the lookup
// could not get, is reported and left alone: unknown is never "finished".

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { plan, markdown, graphqlQuery } from "../hud-tidy.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url)).replace(/\/test$/, "");

function tree(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hud-tidy-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  return { root, write };
}

/** A PR folder as /review leaves it: review.md, and the run's state.json naming the repo. */
function prFolder(write, project, n, repo) {
  write(`projects/${project}/prs/PR-${n}/review.md`, `# PR ${n}\n`);
  if (repo) write(`projects/${project}/prs/PR-${n}/raw/state.json`, JSON.stringify({ repo, pr: n }));
}

const lookupFrom = (states) => async (prs) => {
  const out = new Map();
  for (const { repo, number } of prs) {
    const s = states[`${repo}#${number}`];
    if (s) out.set(`${repo}#${number}`, s);
  }
  return out;
};

test("a merged or closed PR's folder moves to the same place under archive/; an open one stays", async (t) => {
  const { root, write } = tree(t);
  prFolder(write, "sso", 1, "acme/mono");
  prFolder(write, "sso", 2, "acme/mono");
  prFolder(write, "sso", 3, "acme/mono");
  const r = await plan(root, { lookup: lookupFrom({ "acme/mono#1": "MERGED", "acme/mono#2": "CLOSED", "acme/mono#3": "OPEN" }) });
  assert.deepEqual(
    r.moves.map((m) => [m.from, m.to, m.why]),
    [
      ["projects/sso/prs/PR-1", "archive/projects/sso/prs/PR-1", "acme/mono#1 is merged"],
      ["projects/sso/prs/PR-2", "archive/projects/sso/prs/PR-2", "acme/mono#2 is closed"],
    ],
  );
  assert.deepEqual(r.unknown, []);
  assert.equal(r.open, 1);
});

test("with no state.json, the repo comes from the review's own owner/repo#N", async (t) => {
  const { root, write } = tree(t);
  write("projects/inbox/prs/PR-6070/review.md", "**TL;DR** acme/infra#6070 adds a zone; see also acme/mono#12.\n");
  const r = await plan(root, { lookup: lookupFrom({ "acme/infra#6070": "MERGED" }) });
  assert.deepEqual(r.moves.map((m) => m.why), ["acme/infra#6070 is merged"]);
});

test("a folder whose repo cannot be told, or whose state did not come back, is reported and not moved", async (t) => {
  const { root, write } = tree(t);
  write("projects/inbox/prs/PR-5/review.md", "# a review that names no repository\n");
  prFolder(write, "inbox", 6, "acme/mono");
  const r = await plan(root, { lookup: lookupFrom({}) });
  assert.deepEqual(r.moves, []);
  assert.deepEqual(
    r.unknown.map((u) => [u.path, u.reason]),
    [
      ["projects/inbox/prs/PR-5", "no repository recorded"],
      ["projects/inbox/prs/PR-6", "acme/mono#6: state not found"],
    ],
  );
});

test("a project whose CONTEXT.md says done moves whole, and its PR folders are not listed again", async (t) => {
  const { root, write } = tree(t);
  write("projects/old/CONTEXT.md", "---\ntitle: Old\nstatus: done\n---\n# Old\n");
  prFolder(write, "old", 9, "acme/mono");
  write("projects/live/CONTEXT.md", "---\nstatus: active\n---\n");
  write("projects/parked/CONTEXT.md", "---\nstatus: parked\n---\n");
  let asked = [];
  const r = await plan(root, {
    lookup: async (prs) => {
      asked = prs;
      return new Map();
    },
  });
  assert.deepEqual(r.moves.map((m) => [m.from, m.to, m.why]), [["projects/old", "archive/projects/old", "CONTEXT.md says status: done"]]);
  assert.deepEqual(asked, [], "a project that moves whole needs no PR lookups");
});

test("a move whose destination already exists is reported as a conflict, not planned", async (t) => {
  const { root, write } = tree(t);
  prFolder(write, "sso", 1, "acme/mono");
  write("archive/projects/sso/prs/PR-1/review.md", "# an earlier archive\n");
  const r = await plan(root, { lookup: lookupFrom({ "acme/mono#1": "MERGED" }) });
  assert.deepEqual(r.moves, []);
  assert.deepEqual(r.conflicts.map((c) => [c.from, c.to]), [["projects/sso/prs/PR-1", "archive/projects/sso/prs/PR-1"]]);
});

test("a failed lookup leaves every PR folder unknown, and nothing is moved", async (t) => {
  const { root, write } = tree(t);
  prFolder(write, "sso", 1, "acme/mono");
  const r = await plan(root, {
    lookup: async () => {
      throw new Error("gh: not logged in");
    },
  });
  assert.deepEqual(r.moves, []);
  assert.deepEqual(r.unknown.map((u) => u.reason), ["acme/mono#1: lookup failed: gh: not logged in"]);
});

test("the report says it changed nothing and lists each move with its reason", async (t) => {
  const { root, write } = tree(t);
  prFolder(write, "sso", 1, "acme/mono");
  const text = markdown(await plan(root, { lookup: lookupFrom({ "acme/mono#1": "MERGED" }) }));
  assert.match(text, /Nothing has been moved/);
  assert.match(text, /`projects\/sso\/prs\/PR-1` → `archive\/projects\/sso\/prs\/PR-1` — acme\/mono#1 is merged/);
});

test("one GraphQL query per repository asks for every PR's state by alias", () => {
  const q = graphqlQuery("acme/mono", [12, 345]);
  assert.match(q, /repository\(owner: "acme", name: "mono"\)/);
  assert.match(q, /pr12: pullRequest\(number: 12\) \{ state \}/);
  assert.match(q, /pr345: pullRequest\(number: 345\) \{ state \}/);
  assert.throws(() => graphqlQuery("acme/mono\" evil", [1]), /not an owner\/name/);
});

test("hud tidy writes nothing and refuses an unknown flag", (t) => {
  const { root, write } = tree(t);
  write("projects/old/CONTEXT.md", "---\nstatus: done\n---\n");
  const before = fs.readdirSync(root, { recursive: true }).sort();
  const r = spawnSync("bash", [path.join(MACHINERY, "hud"), "tidy"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /`projects\/old` → `archive\/projects\/old`/);
  assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before);

  const bad = spawnSync("bash", [path.join(MACHINERY, "hud"), "tidy", "--apply"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown argument --apply/);
});

test("an empty PR folder is reported as empty, grouped by project, not as a missing repository", async (t) => {
  const { root, write } = tree(t);
  fs.mkdirSync(path.join(root, "projects/ces/prs/PR-7/raw/work"), { recursive: true });
  fs.mkdirSync(path.join(root, "projects/ces/prs/PR-8"), { recursive: true });
  fs.mkdirSync(path.join(root, "projects/api/prs/PR-9"), { recursive: true });
  prFolder(write, "ces", 10, "acme/mono");
  const r = await plan(root, { lookup: lookupFrom({ "acme/mono#10": "OPEN" }) });
  assert.deepEqual(r.unknown, []);
  assert.deepEqual(r.empty, ["projects/api/prs/PR-9", "projects/ces/prs/PR-7", "projects/ces/prs/PR-8"]);
  assert.match(markdown(r), /## Empty PR folders \(3\): no files, nothing to archive\n\n- api: 1\n- ces: 2/);
});

test("one PR GitHub cannot find does not lose the others in its batch", async () => {
  const { ghLookup } = await import("../hud-tidy.mjs");
  const partial = JSON.stringify({ data: { repository: { pr1: { state: "MERGED" }, pr2: null } }, errors: [{ type: "NOT_FOUND" }] });
  const run = async () => {
    const err = new Error("gh: Could not resolve to a PullRequest with the number of 2.");
    err.stdout = partial;
    throw err;
  };
  const got = await ghLookup([{ repo: "acme/mono", number: 1 }, { repo: "acme/mono", number: 2 }], { run });
  assert.deepEqual([...got], [["acme/mono#1", "MERGED"]]);
});
