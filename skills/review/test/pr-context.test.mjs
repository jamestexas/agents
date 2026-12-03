// scripts/pr-context.sh, run end to end against a fake `gh` on PATH
// (fixtures/fake-gh/gh) serving the canned PRs in fixtures/context/fake-pr.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { largePr, typicalPr } from "./fixtures/context/fake-pr.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const PR_CONTEXT = path.join(ROOT, "scripts", "pr-context.sh");
const FAKE_GH = path.join(HERE, "fixtures", "fake-gh", "gh");
const GOLDEN = path.join(HERE, "fixtures", "context", "pr-context.golden.json");
const HAND_FIXTURE = path.join(HERE, "fixtures", "context", "pr-context.json");

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-context-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Run pr-context against `data`, with `gh` resolving to the fake. */
function run(t, data, { env = {}, args = ["--pr", "acme/repo#100", "--similar", "3"] } = {}) {
  const dir = tmp(t);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.copyFileSync(FAKE_GH, path.join(bin, "gh"));
  fs.chmodSync(path.join(bin, "gh"), 0o755);
  const dataFile = path.join(dir, "data.json");
  fs.writeFileSync(dataFile, JSON.stringify(data));
  const log = path.join(dir, "gh.log");
  const r = spawnSync("bash", [PR_CONTEXT, ...args], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_GH_DATA: dataFile, FAKE_GH_LOG: log, ...env },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { ...r, calls };
}

/** The document minus its timestamp, re-serialised so key order counts. */
function canon(stdout) {
  const doc = JSON.parse(stdout);
  delete doc.generated_at;
  return JSON.stringify(doc, null, 2);
}

test("a PR whose threads are megabytes of JSON still produces a full document", (t) => {
  const r = run(t, largePr());
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.threads.status, "ok");
  assert.equal(doc.threads.count, 100);
  assert.equal(doc.threads.items[99].comments.length, 50);
  assert.equal(doc.bot_findings.status, "ok");
  assert.ok(r.stdout.length > 2 * 1024 * 1024, `expected a multi-MiB document, got ${r.stdout.length} bytes`);
});

test("no payload rides on gh's argv; large requests go on stdin", (t) => {
  const r = run(t, largePr());
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  assert.ok(r.calls.length > 0);
  for (const argv of r.calls) {
    for (const a of argv) assert.ok(Buffer.byteLength(a) < 4096, `argv element of ${Buffer.byteLength(a)} bytes: ${a.slice(0, 80)}`);
  }
});

test("a typical PR matches the golden document, key order included", (t) => {
  const r = run(t, typicalPr());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(canon(r.stdout), fs.readFileSync(GOLDEN, "utf8").trimEnd());
});

test("gh's advisory lines on stderr never leak into a section", (t) => {
  const r = run(t, typicalPr(), { env: { FAKE_GH_HINTS: "1" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(canon(r.stdout), fs.readFileSync(GOLDEN, "utf8").trimEnd());
});

test("a failing thread query degrades only that section", (t) => {
  const r = run(t, typicalPr(), { env: { FAKE_GH_FAIL: "threads" } });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual(
    { status: doc.threads.status, count: doc.threads.count, items: doc.threads.items },
    { status: "unavailable", count: 0, items: [] },
  );
  assert.match(doc.threads.reason, /^review-thread query failed: HTTP 502/);
  assert.equal(doc.reviews.status, "ok");
  assert.equal(doc.claims.status, "ok");
  assert.deepEqual(doc.bot_findings.items.map((x) => x.source), ["review", "review"], "bot findings fall back to reviews alone");
});

test("a failing similar-PR probe is reported on that probe, not the section", (t) => {
  const r = run(t, typicalPr(), { env: { FAKE_GH_FAIL: "pr_list,history,search:blob,search:token,search:signing" } });
  assert.equal(r.status, 0, r.stderr);
  const sim = JSON.parse(r.stdout).similar_prs;
  assert.equal(sim.status, "unavailable");
  assert.equal(sim.probes.same_author.status, "unavailable");
  assert.match(sim.probes.same_author.reason, /^gh pr list failed: HTTP 502/);
  assert.match(sim.probes.same_files.reason, /^commit-history query failed: /);
  assert.match(sim.probes.title_keywords.reason, /^gh search prs failed: /);
});

test("an unreadable PR is fatal, with gh's reason", (t) => {
  const r = run(t, typicalPr(), { env: { FAKE_GH_FAIL: "pr_view" } });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /pr-context: cannot read acme\/repo#100: GraphQL: Could not resolve/);
});

test("--similar 0 skips the section and its probes", (t) => {
  const r = run(t, typicalPr(), { args: ["--pr", "100", "--repo", "acme/repo", "--similar", "0"] });
  assert.equal(r.status, 0, r.stderr);
  const sim = JSON.parse(r.stdout).similar_prs;
  assert.deepEqual(sim, { status: "skipped", reason: "similar-PR discovery disabled (--similar 0)", count: 0, probes: {}, items: [] });
  assert.ok(!r.calls.some((c) => c[0] === "search" || (c[0] === "pr" && c[1] === "list")));
});

test("bad arguments are refused before gh is called", (t) => {
  for (const [args, msg] of [
    [[], /--pr is required/],
    [["--pr", "acme/repo#x"], /could not parse PR number/],
    [["--pr", "1", "--repo", "acme"], /--repo must be owner\/repo/],
    [["--pr", "acme/repo#1", "--similar", "two"], /--similar must be a number/],
  ]) {
    const r = run(t, typicalPr(), { args });
    assert.equal(r.status, 1, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, msg);
    assert.deepEqual(r.calls, []);
  }
});

test("every key the hand-written consumer fixture uses is still emitted", (t) => {
  const doc = JSON.parse(run(t, typicalPr()).stdout);
  const hand = JSON.parse(fs.readFileSync(HAND_FIXTURE, "utf8"));
  for (const [section, value] of Object.entries(hand)) {
    assert.ok(section in doc, `missing section ${section}`);
    if (value && typeof value === "object") {
      for (const k of Object.keys(value)) assert.ok(k in doc[section], `missing ${section}.${k}`);
    }
  }
  const keys = (o) => Object.keys(o).sort();
  assert.deepEqual(keys(doc.threads.items[0]), keys(hand.threads.items[0]));
  assert.deepEqual(keys(doc.threads.items[0].comments[0]), keys(hand.threads.items[0].comments[0]));
  assert.deepEqual(keys(doc.reviews.items[0]), keys(hand.reviews.items[0]));
});

test("run through a symlink on PATH, as install.sh links it, --help prints the header", (t) => {
  const dir = tmp(t);
  fs.symlinkSync(PR_CONTEXT, path.join(dir, "pr-context.sh"));
  const r = spawnSync("bash", [path.join(dir, "pr-context.sh"), "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^pr-context — gather the raw material/);
  assert.match(r.stdout, /--similar {5}how many similar PRs/);
});

test("with fewer than three files, the spare history slots credit the first path", (t) => {
  const pr = typicalPr();
  pr.meta.files = pr.meta.files.slice(0, 1);
  const r = run(t, pr);
  assert.equal(r.status, 0, r.stderr);
  const sim = JSON.parse(r.stdout).similar_prs;
  assert.deepEqual(sim.probes.same_files.paths, ["registry/blob.go"]);
  const pr80 = sim.items.find((x) => x.number === 80);
  assert.equal(pr80.relevance, "touches registry/blob.go", "no detail may read a bare `touches `");
});
