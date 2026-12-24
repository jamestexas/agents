#!/usr/bin/env node
// hud project [<project>] [--json] — everything one project holds, in one
// place, and the loose ends in it.
//
// The page arranges the tree by kind (a card per kind, the notes tree on the
// left), and a project's work is spread across all of them. This puts it back
// together: the project's CONTEXT.md, its rows from every card the config
// declares, its notes and specs, and its PR folders. The page at /p/<project>
// and this command read the same function, so what a reader sees and what an
// agent is told cannot disagree.
//
// Cards are read through the cards' own path (collectRows) and filtered by
// the row's `project`, so a card added to hud.toml shows up here with no
// change. Only cards whose kind reads the tree (`fs`) are read: the view
// never shells out or waits on the network, the same rule the peers panel
// keeps. Whether a PR is merged is the one fact that needs GitHub: `hud
// project <p> --check` asks, by the rule and query `hud tidy` uses, and keeps
// the answer in .generated/pr-state.json for the page and later runs.
//
// Loose ends are facts, each naming the file it is about. Nothing here moves
// or deletes anything: `hud tidy --apply` moves finished work, and deciding
// that a page is cruft is the reader's call.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectRows } from "./cards/serve.mjs";
import { loadCards } from "./cards/registry.mjs";
import { ghLookup, repoOf } from "./pr-lookup.mjs";
import { CONFIG_TOML, defaultRoot, loadConfig, parseFrontmatter, readSnapshot, writeSnapshot } from "./tree.mjs";

export const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PR_DIR = /^PR-(\d+)$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a generated board or page may go unregenerated in an active project. */
export const STALE_DAYS = 30;
/** How far CONTEXT.md may lag the newest note before it reads as out of date. */
export const CONTEXT_LAG_DAYS = 30;
/** How many notes the text report and the page show before folding the rest. */
export const RECENT_NOTES = 8;

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};
const mtimeOf = (p) => {
  try {
    return fs.statSync(p).mtime.toISOString();
  } catch {
    return null;
  }
};
const ms = (iso) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

/** Every project directory under projects/, sorted. */
export function listProjects(root) {
  try {
    return fs
      .readdirSync(path.join(root, "projects"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && PROJECT_NAME.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** A markdown file's title: frontmatter `title`, else its first `# ` heading, else its file name. */
function mdTitle(text, file) {
  const { data, body } = parseFrontmatter(text);
  if (typeof data.title === "string" && data.title.trim()) return data.title.trim();
  const h = /^#\s+(.+)$/m.exec(body ?? text);
  return h ? h[1].trim() : path.basename(file, ".md");
}

/** Markdown under `dir` (relative to root), skipping dot paths, newest first. */
function markdownUnder(root, rel) {
  const out = [];
  const walk = (r) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, r), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (d.name.startsWith(".")) continue;
      const child = `${r}/${d.name}`;
      if (d.isDirectory()) walk(child);
      else if (d.isFile() && d.name.endsWith(".md")) {
        const abs = path.join(root, child);
        let text = "";
        try {
          text = fs.readFileSync(abs, "utf8");
        } catch {
          /* unreadable: listed by name */
        }
        const { data } = parseFrontmatter(text);
        const updated = mtimeOf(abs);
        // The day the note is about: its own `date`, else its file name's
        // date prefix, else when it was last written. Listed and sorted by it.
        const named = /^(\d{4}-\d{2}-\d{2})-/.exec(d.name);
        const date = typeof data.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(data.date) ? data.date.slice(0, 10) : named ? named[1] : updated ? updated.slice(0, 10) : null;
        out.push({ path: child, title: mdTitle(text, child), date, updated });
      }
    }
  };
  walk(rel);
  return out.sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")) || (ms(b.updated) ?? 0) - (ms(a.updated) ?? 0) || a.path.localeCompare(b.path));
}

/** Files of any kind under `rel`, skipping dot paths: a spec may be markdown or a board's JSON source. */
function filesUnder(root, rel) {
  const out = [];
  const walk = (r) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, r), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (d.name.startsWith(".")) continue;
      const child = `${r}/${d.name}`;
      if (d.isDirectory()) walk(child);
      else if (d.isFile()) out.push(child);
    }
  };
  walk(rel);
  return out.sort();
}

/**
 * Every `fs` card's rows, each card's as the card itself would list them. Read
 * once and filtered per project, so listing every project costs one read.
 */
export function allCardRows(root, now = Date.now()) {
  const { cards } = loadCards(loadConfig(root), { hudRoot: root, configFile: CONFIG_TOML });
  const out = [];
  for (const [name, card] of cards) {
    if (!card || card.error || card.kind !== "fs") continue;
    try {
      const items = collectRows(card, { hudRoot: root, configFile: CONFIG_TOML, now }, { scope: card.scope }).items;
      out.push({ card: name, shape: card.shape, title: card.title ?? name, items });
    } catch {
      /* a card that cannot be read here is the card's own panel's to report */
    }
  }
  return out;
}

function cardRows(all, project) {
  return all
    .map((c) => ({ ...c, items: c.items.filter((i) => i && !i.unreadable && i.project === project) }))
    .filter((c) => c.items.length);
}

function prDirs(root, project) {
  try {
    return fs.readdirSync(path.join(root, "projects", project, "prs"), { withFileTypes: true }).filter((d) => d.isDirectory() && PR_DIR.test(d.name)).map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * The project's PR folders, each with the state the last `--check` recorded:
 * open, finished (merged or closed), unknown (no repository to ask about, or
 * GitHub did not say), or unchecked when no check has covered it.
 */
function prFolders(root, project, states) {
  return prDirs(root, project)
    .map((name) => {
      const rel = `projects/${project}/prs/${name}`;
      const st = states[rel];
      const state = !st ? "unchecked" : st.state === "OPEN" ? "open" : st.state === "MERGED" || st.state === "CLOSED" ? "finished" : "unknown";
      const why = st && st.ref ? (st.state ? `${st.ref} is ${String(st.state).toLowerCase()}` : st.ref) : null;
      return { path: rel, number: Number(name.slice(3)), state, why };
    })
    .sort((a, b) => b.number - a.number);
}

/**
 * Ask GitHub about one project's PR folders and keep the answer, merged into
 * what other projects' checks recorded. The repository comes from the rule
 * tidy uses (pr-lookup.mjs); a folder with none is recorded as such rather
 * than guessed at. `lookup` is the batched GraphQL query tidy uses,
 * injectable for tests.
 */
export async function checkPrs(root, project, { lookup = ghLookup, now = Date.now() } = {}) {
  const wanted = [];
  const states = {};
  for (const name of prDirs(root, project)) {
    const rel = `projects/${project}/prs/${name}`;
    const number = Number(name.slice(3));
    const repo = repoOf(path.join(root, rel), number);
    if (repo) wanted.push({ rel, repo, number });
    else states[rel] = { ref: "no repository recorded", state: null };
  }
  const got = wanted.length ? await lookup(wanted.map(({ repo, number }) => ({ repo, number }))) : new Map();
  for (const w of wanted) states[w.rel] = { ref: `${w.repo}#${w.number}`, state: got.get(`${w.repo}#${w.number}`) ?? null };
  const prev = readSnapshot(root, "pr-state");
  const kept = Object.fromEntries(Object.entries(prev?.data?.states ?? {}).filter(([rel]) => !rel.startsWith(`projects/${project}/prs/`)));
  writeSnapshot(root, "pr-state", { states: { ...kept, ...states }, checked: { ...(prev?.data?.checked ?? {}), [project]: new Date(now).toISOString() } });
  return states;
}

/**
 * One project's inventory and loose ends. Throws on a name that is not a
 * project directory, so a caller can answer 404 rather than an empty view.
 *
 * @param {string} root HUD_ROOT
 * @param {string} project a directory under projects/
 * @param {{now?: number, cards?: object[]}} [opts] `cards` is allCardRows', when already read
 */
export function projectInventory(root, project, opts = {}) {
  const now = opts.now ?? Date.now();
  if (!PROJECT_NAME.test(String(project)) || !listProjects(root).includes(project)) {
    const err = new Error(`no project ${project} under projects/`);
    err.code = "ENOPROJECT";
    throw err;
  }
  const base = `projects/${project}`;
  const contextAbs = path.join(root, base, "CONTEXT.md");
  let context = null;
  if (isFile(contextAbs)) {
    const text = fs.readFileSync(contextAbs, "utf8");
    const { data } = parseFrontmatter(text);
    context = {
      path: `${base}/CONTEXT.md`,
      title: mdTitle(text, "CONTEXT.md"),
      status: typeof data.status === "string" ? data.status : null,
      updated: mtimeOf(contextAbs),
    };
  }
  const status = context?.status ?? null;
  const notes = markdownUnder(root, `${base}/notes`);
  const specs = filesUnder(root, `${base}/specs`).map((rel) => {
    if (!rel.endsWith(".md")) return { path: rel, title: path.basename(rel), updated: mtimeOf(path.join(root, rel)) };
    let text = "";
    try {
      text = fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      /* unreadable: listed by name */
    }
    return { path: rel, title: mdTitle(text, rel), updated: mtimeOf(path.join(root, rel)) };
  });
  const cards = cardRows(opts.cards ?? allCardRows(root, now), project);
  const snap = readSnapshot(root, "pr-state");
  const prs = prFolders(root, project, snap?.data?.states ?? {});
  const checkedAt = snap?.data?.checked?.[project] ?? null;

  const loose = [];
  for (const p of prs) {
    if (p.state === "finished") loose.push({ kind: "finished-pr", path: p.path, why: `${p.why}; hud tidy --apply moves it to archive/` });
  }
  if (status !== "done") {
    for (const c of cards) {
      if (c.shape !== "boards" && c.shape !== "pages") continue;
      for (const i of c.items) {
        const t = ms(i.updated);
        if (t !== null && now - t > STALE_DAYS * DAY_MS) {
          loose.push({ kind: "stale", path: i.path, why: `not regenerated for ${Math.floor((now - t) / DAY_MS)} days while the project is active` });
        }
      }
    }
  }
  const boards = cards.filter((c) => c.shape === "boards").flatMap((c) => c.items);
  const pages = cards.filter((c) => c.shape === "pages").flatMap((c) => c.items);
  if (boards.length && pages.length) {
    for (const p of pages) {
      loose.push({ kind: "page-beside-boards", path: p.path, why: `a generated page beside ${boards.length} board(s); if the boards replaced it, it can go` });
    }
  }
  const newest = notes.length ? ms(notes[0].date) ?? ms(notes[0].updated) : null;
  const ctxAt = context ? ms(context.updated) : null;
  if (!context && notes.length) {
    loose.push({ kind: "no-context", path: `${base}/CONTEXT.md`, why: `${notes.length} note(s) and no brief; hud new context --project ${project}` });
  } else if (newest !== null && ctxAt !== null && newest - ctxAt > CONTEXT_LAG_DAYS * DAY_MS) {
    loose.push({ kind: "context-behind", path: context.path, why: `${Math.floor((newest - ctxAt) / DAY_MS)} days older than the newest note, ${notes[0].path}` });
  }

  // When the project last moved: the day its newest note is about. Not a
  // file's mtime: a remote pull, a checkout or hud tidy rewrites every file,
  // and the nav would then read every project as touched today. The note's
  // own date (frontmatter, else its file name) survives all three.
  const activeAt = newest;

  return {
    project,
    status,
    active_at: activeAt === null ? null : new Date(activeAt).toISOString().slice(0, 10),
    quiet: (status !== null && status !== "active") || activeAt === null || now - activeAt > STALE_DAYS * DAY_MS,
    context,
    cards,
    notes,
    notes_total: notes.length,
    specs,
    prs,
    pr_state_as_of: checkedAt,
    loose_ends: loose,
  };
}

/** Every project with its status and how many loose ends it has; the bare command's list. */
export function projectSummaries(root, opts = {}) {
  const now = opts.now ?? Date.now();
  const cards = allCardRows(root, now);
  return listProjects(root).map((p) => {
    const inv = projectInventory(root, p, { now, cards });
    const newest = inv.notes[0]?.date ?? null;
    return { project: p, status: inv.status, title: inv.context?.title ?? null, notes: inv.notes_total, newest, active_at: inv.active_at, quiet: inv.quiet, loose_ends: inv.loose_ends.length };
  });
}

function textReport(inv) {
  const out = [`# ${inv.project}${inv.status ? ` (${inv.status})` : ""}`, ""];
  out.push(inv.context ? `Context: ${inv.context.path} — ${inv.context.title}` : "Context: none");
  for (const c of inv.cards) {
    out.push("", `## ${c.title} (${c.items.length})`, "");
    for (const i of c.items) out.push(`- ${i.title ?? i.pr_url ?? i.path}  ${i.path ?? ""}${i.updated ? `  (${i.updated.slice(0, 10)})` : ""}`);
  }
  if (inv.specs.length) {
    out.push("", `## Specs (${inv.specs.length})`, "");
    for (const s of inv.specs) out.push(`- ${s.title}  ${s.path}`);
  }
  const recent = inv.notes.slice(0, RECENT_NOTES);
  out.push("", `## Notes (${inv.notes_total}${inv.notes_total > recent.length ? `, newest ${recent.length}` : ""})`, "");
  for (const n of recent) out.push(`- ${n.title}  ${n.path}`);
  if (inv.prs.length) {
    const as = inv.pr_state_as_of ? `state as of the --check at ${inv.pr_state_as_of}` : `state unchecked: hud project ${inv.project} --check`;
    out.push("", `## PR folders (${inv.prs.length}; ${as})`, "");
    for (const p of inv.prs) out.push(`- PR-${p.number}  ${p.state}${p.why ? `  (${p.why})` : ""}`);
  }
  out.push("", `## Loose ends (${inv.loose_ends.length})`, "");
  if (!inv.loose_ends.length) out.push("none");
  for (const l of inv.loose_ends) out.push(`- [${l.kind}] ${l.path} — ${l.why}`);
  out.push("", "Nothing has been moved or deleted. Each loose end is for the reader to decide.");
  return out.join("\n");
}

async function main(argv) {
  const json = argv.includes("--json");
  const check = argv.includes("--check");
  const rest = argv.filter((a) => a !== "--json" && a !== "--check");
  if (rest.some((a) => a.startsWith("-")) || rest.length > 1 || (check && !rest.length)) {
    process.stderr.write("usage: hud project [<project> [--check]] [--json]\n");
    return 2;
  }
  const root = process.env.HUD_ROOT || defaultRoot();
  if (!rest.length) {
    const all = projectSummaries(root);
    if (json) process.stdout.write(JSON.stringify(all, null, 2) + "\n");
    else for (const s of all) process.stdout.write(`${s.project.padEnd(28)} ${(s.status ?? "-").padEnd(8)} ${String(s.notes).padStart(4)} notes  ${s.loose_ends} loose end(s)\n`);
    return 0;
  }
  let inv;
  try {
    projectInventory(root, rest[0]);
    if (check) {
      try {
        await checkPrs(root, rest[0]);
      } catch (err) {
        process.stderr.write(`hud project: --check could not ask GitHub: ${err.message}\n`);
        return 1;
      }
    }
    inv = projectInventory(root, rest[0]);
  } catch (err) {
    if (err.code !== "ENOPROJECT") throw err;
    process.stderr.write(`hud project: ${err.message}; hud project lists them\n`);
    return 1;
  }
  process.stdout.write((json ? JSON.stringify(inv, null, 2) : textReport(inv)) + "\n");
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
