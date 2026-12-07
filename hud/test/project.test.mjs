// One project put back together: `projectInventory`, the `/api/project` route
// and the `/p/<project>` deep link. Every fixture is synthetic; nothing reads
// a real tree.
//
// What matters most: the rows are the cards' own rows filtered by project, so
// the page and the cards cannot disagree; each loose end rests on a fact
// named in it; and reading a project changes nothing on disk.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { spawnSync } from "node:child_process";

import { CONTEXT_LAG_DAYS, STALE_DAYS, checkPrs, listProjects, projectInventory, projectSummaries } from "../project.mjs";
import { resolveRoute } from "../server.mjs";
import { census, fixture, serve } from "./review-fixtures.mjs";

const TOML = `
[cards.boards]
kind  = "fs"
glob  = "projects/*/boards/*.json"
shape = "boards"
title = "Trackers"

[cards.pages]
kind   = "fs"
glob   = "projects/*/tracker.html"
format = "text"
shape  = "pages"
title  = "Pages"
`;

const MACHINERY = path.join(import.meta.dirname, "..");
const NOW = Date.parse("2026-06-30T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const board = (title, generated) => JSON.stringify({ schema: "hud.board/1", title, generated, rows: [{ id: "a", label: "A" }] });

function tree(t, extra = {}) {
  const root = fixture(t, "hud-project-", {
    "hud.toml": TOML,
    "projects/alpha/CONTEXT.md": "---\ntitle: Alpha brief\nstatus: active\n---\n\n## Goal\n",
    "projects/alpha/notes/2026-06-20-newest.md": "---\ntitle: Newest note\ndate: 2026-06-20\ntype: note\n---\nbody\n",
    "projects/alpha/notes/2026-05-01-older.md": "# Older note\n",
    "projects/alpha/notes/.hidden.md": "# never listed\n",
    "projects/alpha/specs/widget.json": "{}",
    "projects/alpha/boards/fresh.json": board("Fresh board", "2026-06-25T00:00:00Z"),
    "projects/alpha/boards/old.json": board("Old board", new Date(NOW - (STALE_DAYS + 5) * DAY).toISOString()),
    "projects/alpha/tracker.html": "<html><head><title>Alpha tracker</title></head></html>",
    "projects/alpha/prs/PR-7/review.md": "chainguard-example/repo#7\n",
    "projects/alpha/prs/PR-9/review.md": "chainguard-example/repo#9\n",
    "projects/beta/notes/2026-06-01-a.md": "# A beta note\n",
    "projects/beta/boards/b.json": board("Beta board", "2026-06-01T00:00:00Z"),
    ...extra,
  });
  // The page's `updated` is its mtime; keep it recent so only the board is stale.
  fs.utimesSync(path.join(root, "projects/alpha/tracker.html"), new Date(NOW - DAY), new Date(NOW - DAY));
  return root;
}

test("a project's rows are each card's rows filtered by project, and nothing from another project", (t) => {
  const inv = projectInventory(tree(t), "alpha", { now: NOW });
  assert.equal(inv.project, "alpha");
  assert.equal(inv.status, "active");
  assert.equal(inv.context.title, "Alpha brief");
  const byCard = Object.fromEntries(inv.cards.map((c) => [c.card, c.items.map((i) => i.title)]));
  assert.deepEqual(byCard, { boards: ["Fresh board", "Old board"], pages: ["Alpha tracker"] });
  assert.ok(!JSON.stringify(inv.cards).includes("Beta board"));
  assert.deepEqual(inv.specs.map((s) => s.path), ["projects/alpha/specs/widget.json"], "a spec of any file type");
});

test("notes are listed newest first by the day they are about, dot files skipped", (t) => {
  const root = tree(t);
  // Written in the opposite order to their dates: the date wins, not the mtime.
  fs.utimesSync(path.join(root, "projects/alpha/notes/2026-06-20-newest.md"), new Date(NOW - 9 * DAY), new Date(NOW - 9 * DAY));
  const inv = projectInventory(root, "alpha", { now: NOW });
  assert.deepEqual(inv.notes.map((n) => [n.title, n.date]), [["Newest note", "2026-06-20"], ["Older note", "2026-05-01"]]);
  assert.equal(inv.notes_total, 2);
});

test("loose ends: a stale board, a page beside boards, each naming its file", (t) => {
  const inv = projectInventory(tree(t), "alpha", { now: NOW });
  const kinds = inv.loose_ends.map((l) => `${l.kind} ${l.path}`).sort();
  assert.deepEqual(kinds, ["page-beside-boards projects/alpha/tracker.html", "stale projects/alpha/boards/old.json"]);
  for (const l of inv.loose_ends) assert.ok(l.why.length > 0, `${l.kind} says why`);
});

test("PR state comes only from a --check: unchecked without one, then each folder from its own repository", async (t) => {
  const root = tree(t, { "projects/alpha/prs/PR-11/notes.md": "no reference here\n" });
  assert.deepEqual(projectInventory(root, "alpha", { now: NOW }).prs.map((p) => p.state), ["unchecked", "unchecked", "unchecked"]);
  const asked = [];
  const lookup = async (prs) => {
    asked.push(...prs.map((p) => `${p.repo}#${p.number}`));
    return new Map([["chainguard-example/repo#7", "MERGED"], ["chainguard-example/repo#9", "OPEN"]]);
  };
  await checkPrs(root, "alpha", { lookup, now: NOW });
  assert.deepEqual(asked.sort(), ["chainguard-example/repo#7", "chainguard-example/repo#9"], "only folders with a repository are asked about");
  const inv = projectInventory(root, "alpha", { now: NOW });
  assert.deepEqual(inv.prs.map((p) => [p.number, p.state]), [[11, "unknown"], [9, "open"], [7, "finished"]]);
  assert.equal(inv.pr_state_as_of, new Date(NOW).toISOString());
  const fin = inv.loose_ends.find((l) => l.kind === "finished-pr");
  assert.equal(fin.path, "projects/alpha/prs/PR-7");
  assert.match(fin.why, /chainguard-example\/repo#7 is merged; hud tidy --apply moves it/);
});

test("a --check of one project keeps what another project's check recorded", async (t) => {
  const root = tree(t, { "projects/beta/prs/PR-3/review.md": "chainguard-example/other#3\n" });
  await checkPrs(root, "beta", { lookup: async () => new Map([["chainguard-example/other#3", "CLOSED"]]), now: NOW });
  await checkPrs(root, "alpha", { lookup: async () => new Map(), now: NOW });
  assert.deepEqual(projectInventory(root, "beta", { now: NOW }).prs.map((p) => p.state), ["finished"]);
  assert.deepEqual(projectInventory(root, "alpha", { now: NOW }).prs.map((p) => p.state), ["unknown", "unknown"], "asked and GitHub said nothing");
});

test("hud project reads only; hud tidy's report still writes nothing", (t) => {
  const root = tree(t);
  const before = census(root);
  for (const args of [["project"], ["project", "alpha"], ["project", "alpha", "--json"]]) {
    const r = spawnSync("bash", [path.join(MACHINERY, "hud"), ...args], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.deepEqual(census(root), before);
  const bad = spawnSync("bash", [path.join(MACHINERY, "hud"), "project", "--check"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
  assert.equal(bad.status, 2, "--check needs a project");
  const missing = spawnSync("bash", [path.join(MACHINERY, "hud"), "project", "gamma"], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no project gamma/);
});

test("a done project is not nagged about staleness; a project with notes and no brief is", (t) => {
  const done = tree(t, { "projects/alpha/CONTEXT.md": "---\ntitle: Alpha\nstatus: done\n---\n" });
  assert.ok(!projectInventory(done, "alpha", { now: NOW }).loose_ends.some((l) => l.kind === "stale"));
  const beta = projectInventory(tree(t), "beta", { now: NOW });
  assert.deepEqual(beta.loose_ends.map((l) => l.kind), ["no-context"]);
});

test("a brief far older than the newest note is flagged", (t) => {
  const root = tree(t);
  const ctx = path.join(root, "projects/alpha/CONTEXT.md");
  const old = new Date(Date.parse("2026-06-20T00:00:00Z") - (CONTEXT_LAG_DAYS + 3) * DAY);
  fs.utimesSync(ctx, old, old);
  const l = projectInventory(root, "alpha", { now: NOW }).loose_ends.find((x) => x.kind === "context-behind");
  assert.ok(l, "context-behind is reported");
  assert.match(l.why, /newest note, projects\/alpha\/notes\/2026-06-20-newest\.md/);
});

test("only a project directory is a project", (t) => {
  const root = tree(t);
  assert.deepEqual(listProjects(root), ["alpha", "beta"]);
  for (const bad of ["gamma", "../alpha", "alpha/notes", ".hidden", ""]) {
    assert.throws(() => projectInventory(root, bad), (e) => e.code === "ENOPROJECT", bad);
  }
  assert.deepEqual(projectSummaries(root, { now: NOW }).map((s) => [s.project, s.loose_ends]), [["alpha", 2], ["beta", 1]]);
});

test("/api/project serves the same document, 404s a non-project, and writes nothing", async (t) => {
  const root = tree(t);
  const before = census(root);
  const { get, verb } = await serve(t, root);
  const ok = await get("/api/project?name=alpha");
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.project, "alpha");
  assert.deepEqual(body.cards.map((c) => c.card), ["boards", "pages"]);
  assert.equal((await get("/api/project?name=gamma")).status, 404);
  assert.equal((await get("/api/project?name=..%2Falpha")).status, 404);
  assert.equal((await verb("POST", "/api/project?name=alpha")).status, 405);
  assert.deepEqual(census(root), before, "reading a project changed nothing on disk");
});

test("every note is listed, not just the newest few", (t) => {
  const extra = {};
  for (let d = 1; d <= 12; d++) extra[`projects/beta/notes/2026-04-${String(d).padStart(2, "0")}-n.md`] = `# Note ${d}\n`;
  const inv = projectInventory(tree(t, extra), "beta", { now: NOW });
  assert.equal(inv.notes.length, 13);
  assert.equal(inv.notes_total, 13);
});

test("a summary carries what the home table and the nav show", (t) => {
  const [alpha] = projectSummaries(tree(t), { now: NOW });
  assert.deepEqual(Object.keys(alpha).sort(), ["active_at", "loose_ends", "newest", "notes", "project", "quiet", "status", "title"]);
  assert.equal(alpha.notes, 2);
  assert.equal(alpha.newest, "2026-06-20");
});

test("a project is quiet when it is done or parked, or nothing in it moved for STALE_DAYS", (t) => {
  const root = tree(t, {
    "projects/gamma/notes/2026-01-02-old.md": "# Last word, months ago\n",
    "projects/delta/CONTEXT.md": "---\nstatus: parked\n---\n",
    "projects/delta/notes/2026-06-29-yesterday.md": "# Fresh, but parked\n",
  });
  // Every file was just written, as after a pull or a checkout: the mtimes say
  // "today" for all of them, and the notes' own dates must win.
  const by = Object.fromEntries(projectSummaries(root, { now: NOW }).map((s) => [s.project, s]));
  assert.equal(by.alpha.quiet, false, "a note ten days old keeps it live");
  assert.equal(by.beta.quiet, false, "29 days is still inside the window");
  assert.equal(by.gamma.quiet, true, "nothing since January, though the file was written today");
  assert.equal(by.gamma.active_at, "2026-01-02");
  assert.equal(by.delta.quiet, true, "parked folds whatever its notes say");
});

test("/api/projects serves the summaries and writes nothing", async (t) => {
  const root = tree(t);
  const before = census(root);
  const { get, verb } = await serve(t, root);
  const res = await get("/api/projects");
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).projects.map((p) => p.project), ["alpha", "beta"]);
  assert.equal((await verb("POST", "/api/projects")).status, 405);
  assert.deepEqual(census(root), before);
});

test("/p/<project> is a deep link to the app shell; anything deeper is refused", async (t) => {
  assert.deepEqual(resolveRoute("/p/alpha"), { kind: "project", project: "alpha" });
  assert.equal(resolveRoute("/p/alpha/notes").kind, "invalid");
  assert.equal(resolveRoute("/p/..").kind, "invalid");
  const { get } = await serve(t, tree(t));
  const shell = await get("/p/alpha");
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), /<main>/);
});
