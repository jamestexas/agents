#!/usr/bin/env node
// hud tidy [--json] [--apply] — what would leave the live tree for archive/.
// Bare, it moves nothing: every line is a proposal, the same posture as
// `hud lint`. --apply makes exactly the moves that report lists.
//
// The tree only grows unless finished work leaves it, and nothing moved it
// before: archive/ existed but was filled by hand. Two rules, both decided by
// a fact rather than by age, so nothing live is proposed just for being old:
//
//   PR folders  projects/<p>/prs/PR-N whose pull request is merged or closed
//               moves to archive/projects/<p>/prs/PR-N. The repository comes
//               from the review run's raw/state.json, else from the first
//               `owner/repo#N` in the folder's markdown; the state from one
//               GitHub GraphQL query per repository, through `gh`.
//   projects    projects/<p> whose CONTEXT.md says `status: done` moves whole
//               to archive/projects/<p>, its PR folders with it.
//   empty       projects/<p>/prs/PR-N with no files in it at all is removed;
//               there is nothing to archive and nothing to lose.
//
// The archive mirrors the live tree's paths, so a move never invents a level.
// A folder whose repository cannot be told, or whose state did not come
// back, is reported as unknown and left where it is: unknown is not finished.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { defaultRoot, parseFrontmatter } from "./server.mjs";

const PR_DIR = /^PR-(\d+)$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BATCH = 50;

const exists = (p) => fs.existsSync(p);
const hasFiles = (p) => fs.readdirSync(p, { withFileTypes: true }).some((d) => d.isFile() || (d.isDirectory() && hasFiles(path.join(p, d.name))));
const dirs = (p) => (exists(p) ? fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() : []);

function projectStatus(root, project) {
  try {
    const text = fs.readFileSync(path.join(root, "projects", project, "CONTEXT.md"), "utf8");
    const s = parseFrontmatter(text).data.status;
    return typeof s === "string" ? s : null;
  } catch {
    return null;
  }
}

/** The PR folder's repository: the run's state.json, else the folder's own `owner/repo#N`. */
export function repoOf(dir, number) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, "raw", "state.json"), "utf8"));
    if (typeof st.repo === "string" && REPO.test(st.repo)) return st.repo;
  } catch {
    /* no run state; fall through to the markdown */
  }
  const ref = new RegExp(`\\b([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#${number}\\b`);
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const m = fs.readFileSync(path.join(dir, f), "utf8").match(ref);
    if (m) return m[1];
  }
  return null;
}

export function graphqlQuery(repo, numbers) {
  if (!REPO.test(repo)) throw new Error(`${repo} is not an owner/name`);
  const [owner, name] = repo.split("/");
  const fields = numbers.map((n) => `pr${Number(n)}: pullRequest(number: ${Number(n)}) { state }`).join(" ");
  return `query { repository(owner: "${owner}", name: "${name}") { ${fields} } }`;
}

function gh(args) {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { maxBuffer: 16 << 20, timeout: 60_000 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const e = new Error((stderr || err.message).trim().split("\n")[0]);
      e.stdout = stdout;
      reject(e);
    });
  });
}

/**
 * The default lookup: `repo#N` → "OPEN" | "MERGED" | "CLOSED", by GraphQL,
 * batched per repository. A PR GitHub does not know is simply absent.
 */
export async function ghLookup(prs, { run = gh } = {}) {
  const byRepo = new Map();
  for (const { repo, number } of prs) byRepo.set(repo, [...(byRepo.get(repo) || []), number]);
  const out = new Map();
  for (const [repo, numbers] of byRepo) {
    for (let i = 0; i < numbers.length; i += BATCH) {
      const chunk = numbers.slice(i, i + BATCH);
      let body;
      try {
        body = JSON.parse(await run(["api", "graphql", "-f", `query=${graphqlQuery(repo, chunk)}`]));
      } catch (err) {
        // One PR GitHub cannot find fails the query, but gh still prints the
        // data it got; keep it, so the rest of the batch is not lost.
        try {
          body = JSON.parse(err.stdout || "");
        } catch {
          throw err;
        }
        if (!body || !body.data) throw err;
      }
      const r = (body && body.data && body.data.repository) || {};
      for (const n of chunk) if (r[`pr${n}`] && r[`pr${n}`].state) out.set(`${repo}#${n}`, r[`pr${n}`].state);
    }
  }
  return out;
}

/** @returns {{moves, conflicts, unknown, empty, open}} — paths relative to root. */
export async function plan(root, { lookup = ghLookup } = {}) {
  const moves = [];
  const conflicts = [];
  const unknown = [];
  const empty = [];
  const wanted = [];
  let open = 0;

  const propose = (from, to, why) => {
    (exists(path.join(root, to)) ? conflicts : moves).push({ from, to, why });
  };

  for (const project of dirs(path.join(root, "projects"))) {
    if (projectStatus(root, project) === "done") {
      propose(`projects/${project}`, `archive/projects/${project}`, "CONTEXT.md says status: done");
      continue;
    }
    for (const name of dirs(path.join(root, "projects", project, "prs"))) {
      const m = name.match(PR_DIR);
      if (!m) continue;
      const rel = `projects/${project}/prs/${name}`;
      // A folder skeleton with no files has nothing to archive; saying "no
      // repository recorded" would send the reader looking for one.
      if (!hasFiles(path.join(root, rel))) {
        empty.push(rel);
        continue;
      }
      const repo = repoOf(path.join(root, rel), m[1]);
      if (!repo) unknown.push({ path: rel, reason: "no repository recorded" });
      else wanted.push({ rel, repo, number: Number(m[1]) });
    }
  }

  let states = new Map();
  let failed = null;
  if (wanted.length) {
    try {
      states = await lookup(wanted.map(({ repo, number }) => ({ repo, number })));
    } catch (err) {
      failed = err.message;
    }
  }
  for (const w of wanted) {
    const ref = `${w.repo}#${w.number}`;
    const state = failed ? null : states.get(ref);
    if (failed) unknown.push({ path: w.rel, reason: `${ref}: lookup failed: ${failed}` });
    else if (!state) unknown.push({ path: w.rel, reason: `${ref}: state not found` });
    else if (state === "OPEN") open++;
    else propose(w.rel, `archive/${w.rel}`, `${ref} is ${state.toLowerCase()}`);
  }
  return { moves, conflicts, unknown, empty, open };
}

export function markdown(r) {
  const out = ["# hud tidy — what would move to archive/", "", "Nothing has been moved. Each line is a proposal.", ""];
  out.push(`## Moves (${r.moves.length})`, "");
  for (const m of r.moves) out.push(`- \`${m.from}\` → \`${m.to}\` — ${m.why}`);
  if (r.conflicts.length) {
    out.push("", `## Conflicts (${r.conflicts.length}): the destination already exists`, "");
    for (const c of r.conflicts) out.push(`- \`${c.from}\` → \`${c.to}\` — ${c.why}`);
  }
  if (r.unknown.length) {
    out.push("", `## Left alone, state unknown (${r.unknown.length})`, "");
    for (const u of r.unknown) out.push(`- \`${u.path}\` — ${u.reason}`);
  }
  if (r.empty.length) {
    out.push("", `## Empty PR folders to remove (${r.empty.length}): no files in them`, "");
    const per = new Map();
    for (const e of r.empty) per.set(e.split("/")[1], (per.get(e.split("/")[1]) || 0) + 1);
    for (const [p, n] of [...per].sort()) out.push(`- ${p}: ${n}`);
  }
  out.push("", `${r.open} PR folder(s) stay: their pull requests are open.`);
  return out.join("\n") + "\n";
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Make the plan's moves, and only those. Each folder is renamed whole, so a
 * review run's untracked raw/ goes with it. A destination that appeared
 * since the plan fails that move rather than overwriting anything. Then the
 * bookkeeping every write owes: one log.md line per move, and index.md links
 * under a moved folder repointed. In a git tree the move is staged so git
 * records a rename; nothing is committed — `hud sync` does that.
 *
 * @returns {{moved: object[], failed: {from, to, error}[]}}
 */
export async function apply(root, planned, { today: day = today() } = {}) {
  const moved = [];
  const failed = [];
  for (const m of planned.moves) {
    const from = path.join(root, m.from);
    const to = path.join(root, m.to);
    if (exists(to)) {
      failed.push({ from: m.from, to: m.to, error: "destination exists" });
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
      moved.push(m);
    } catch (err) {
      failed.push({ from: m.from, to: m.to, error: err.message });
    }
  }
  // Empty PR folders: re-checked here, so a review that started writing
  // into one since the plan keeps it. rmSync only ever meets directories,
  // because a folder with any file in it is skipped. A prs/ the removals
  // leave empty goes too; the project folder never does.
  const removed = [];
  for (const rel of planned.empty || []) {
    const dir = path.join(root, rel);
    if (!exists(dir) || hasFiles(dir)) continue;
    fs.rmSync(dir, { recursive: true });
    removed.push(rel);
    const prs = path.dirname(dir);
    if (exists(prs) && !fs.readdirSync(prs).length) fs.rmdirSync(prs);
  }
  if (!moved.length && !removed.length) return { moved, failed, removed };

  const logPath = path.join(root, "log.md");
  const lines =
    moved.map((m) => `- ${day}: archived ${m.from} to ${m.to} (${m.why})\n`).join("") +
    removed.map((rel) => `- ${day}: removed empty ${rel}\n`).join("");
  const log = exists(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  fs.writeFileSync(logPath, log + (log && !log.endsWith("\n") ? "\n" : "") + lines);

  const indexPath = path.join(root, "index.md");
  if (exists(indexPath)) {
    let index = fs.readFileSync(indexPath, "utf8");
    // A link to the folder itself, or to anything under it; PR-1 must not
    // catch PR-10, so the path ends at `/` or the closing paren.
    for (const m of moved) index = index.replace(new RegExp(`\\]\\(${escapeRe(m.from)}(?=[/)])`, "g"), `](${m.to}`);
    fs.writeFileSync(indexPath, index);
  }

  const inGit = spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).stdout.trim() === "true";
  if (inGit) {
    const paths = moved.flatMap((m) => [m.from, m.to]).concat(["log.md", "index.md"].filter((f) => exists(path.join(root, f))));
    spawnSync("git", ["-C", root, "add", "-A", "--", ...paths], { encoding: "utf8" });
  }
  return { moved, failed, removed };
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(new URL(import.meta.url).pathname)) {
  const args = process.argv.slice(2);
  const bad = args.find((a) => a !== "--json" && a !== "--apply");
  if (bad) {
    console.error(`hud tidy: unknown argument ${bad} — use --json, --apply, or nothing`);
    process.exit(2);
  }
  const root = process.env.HUD_ROOT || defaultRoot();
  const report = await plan(root);
  if (!args.includes("--apply")) {
    process.stdout.write(args.includes("--json") ? `${JSON.stringify(report, null, 2)}\n` : markdown(report));
  } else {
    const r = await apply(root, report);
    if (args.includes("--json")) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    else {
      for (const m of r.moved) process.stdout.write(`archived ${m.from} → ${m.to}\n`);
      for (const f of r.failed) process.stdout.write(`failed ${f.from} → ${f.to}: ${f.error}\n`);
      if (r.removed.length) process.stdout.write(`removed ${r.removed.length} empty PR folder(s)\n`);
      const left = report.unknown.length + report.conflicts.length;
      process.stdout.write(`${r.moved.length} moved, ${r.failed.length} failed${left ? `, ${left} left alone (run hud tidy to see why)` : ""}\n`);
    }
    process.exitCode = r.failed.length ? 1 : 0;
  }
}
