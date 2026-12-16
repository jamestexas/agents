#!/usr/bin/env node
// HUD server: serve ui/, project the HUD_ROOT tree as JSON, and project
// the dynamic sources (work-board, digest CLI, peer PRs) as JSON.
//
// Node stdlib only, forever. No npm packages, no build step, no node_modules.
// The one third-party artifact in this tree is ui/marked.min.js, vendored and
// never fetched at runtime.
//
// Three API groups:
//   static   — /api/tree, /api/md, /api/config
//                                          (walk HUD_ROOT, read files)
//   dynamic  — /api/dyn/{digest,peers}, POST /api/refresh/peers
//   sessions — /api/sessions               (read `~/.claude`, graft via lectio)
//   loadout  — /api/loadout                (what skills/agents are installed,
//                                           where from, and where that drifts)
//   cards    — /api/cards                  (every card the config declares,
//                                           and the panel order)
//              /api/card/<name>[?scope=…]  (any card the registry under
//                                           cards/ holds: today `reviews`,
//                                           each review run's state.json read
//                                           out of the content tree, and
//                                           `board`, the work-board over HTTP
//                                           with each row's latest run joined
//                                           on as `reviews`)
//              /api/events                 (Server-Sent Events: the name of
//                                           each fs card a tree change
//                                           belongs to, for the page to
//                                           refetch; GET only)
//              /api/reviews[?scope=open]   (the reviews card under its old
//              /api/dyn/board               envelope; the board card under
//                                           its — aliases for one release)
//
// Plus the shell routes: /, /ui/*, and the deep links /n/<path> and
// /s/<group>/<id>, which all serve ui/index.html so a bookmarked view loads
// from cold. See the deep-links section for the path-as-slug rule.
//
// The dynamic group is a projection and nothing more: it holds no logic that
// belongs to the upstream service, and every route degrades in one direction —
// live data, else the last snapshot in `$HUD_ROOT/.generated/` marked `stale:true`,
// else a 503 with a JSON body. A source that is down must never produce an
// unhandled rejection, a raw stack, or a dead server.
//
// Endpoints and commands come from `$HUD_ROOT/hud.toml` only. No URL, handle,
// or project name is hardcoded here — a source absent from the config is a
// source (and a panel) that does not exist.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

import { lectioGraft, listSessions } from "./sessions.mjs";
import { errText } from "./errtext.mjs";
import { DEFAULT_REVIEWS_GLOB, expandHome, getCard, loadCards } from "./cards/registry.mjs";
import { SKIP_NAMES, covers as fsCovers, matchGlob, parseGlob as parseReviewsGlob } from "./cards/kinds/fs.mjs";
import {
  LIMITS as HTTP_LIMITS,
  legacySnapshotFile,
  readSnapshotFile,
  writeSnapshotFile,
} from "./cards/kinds/http.mjs";
import { forJoin } from "./cards/normalize/review-state.mjs";
import { rowKey as boardRowKey } from "./cards/normalize/work-board.mjs";
import { collectRows, joinPayload, serveCard } from "./cards/serve.mjs";
import { tokenizeCommand } from "./cmdline.mjs";
import { remoteCacheDir, remoteConfig, remoteStoreRows } from "./remote/config.mjs";

// Re-exported for the `hud` script's config probe, which imports only this module.
export { remoteConfig, remoteStoreRows };
export { mailStatusRow } from "./remote/mail.mjs";
import { boardContext, readProjectBoards, renderBoardMarkdown, validateBoard } from "./boards.mjs";
import { projectInventory, projectSummaries } from "./project.mjs";
import { jobDetail, summarize as jobSummary } from "./jobs-status.mjs";

export { tokenizeCommand };

// The reviews layer's pieces now live under cards/; the names stay exported
// from here so the tests and the CLI that import them keep working.
export { DEFAULT_REVIEWS_GLOB, errText, expandHome, parseReviewsGlob };

// ---------------------------------------------------------------- config

export const DEFAULT_PORT = 4870;

export function defaultRoot() {
  return process.env.HUD_ROOT || path.join(os.homedir(), "hud");
}

/**
 * Left-column order. Any other top-level directory is appended alphabetically.
 *
 * Declared in hud-contract.mjs and re-exported here rather than defined twice.
 * The section vocabulary is half of what an entry MEANS, and the write path
 * and the doc generator need the same list — the same reason hud-index.mjs
 * takes `buildTree` from this file instead of re-parsing: one contract, so the
 * halves cannot disagree. The name stays `KNOWN_SECTIONS` because every
 * existing importer knows it by that name.
 */
export { SECTIONS as KNOWN_SECTIONS, SECTION_ABOUT } from "./hud-contract.mjs";
import { SECTIONS as KNOWN_SECTIONS, SECTION_ABOUT } from "./hud-contract.mjs";

/**
 * The sentence for a section, including one the map has never seen.
 *
 * The fallback is the OPEN half of the vocabulary and is why it lives in code
 * rather than in the declaration: a section is any top-level directory, so the
 * declared list is an ordering and a set of descriptions, never the whole set.
 * A reader who saw only a table would reasonably conclude otherwise.
 */
export function aboutSection(name) {
  return (
    SECTION_ABOUT[name] ||
    `A directory in your content tree. Sections are top-level directories, so "${name}" became one by existing.`
  );
}

/**
 * The name carried by entries from the one store this machine writes to.
 *
 * Writing is 1:1 and reading is 1:many: `HUD_ROOT` is the writable store and
 * the config file deliberately cannot name it, so there is one source for that
 * fact. The name is reserved — a `[read.<name>]` claiming it is refused rather
 * than silently shadowing the root.
 */
export const WRITABLE_STORE = "local";

/** Dynamic-source budgets. Every outward call is bounded in time and size. */
export const LIMITS = {
  httpTimeoutMs: HTTP_LIMITS.timeoutMs,
  cmdTimeoutMs: 8000,
  maxUpstreamBytes: HTTP_LIMITS.maxBytes,
  maxCmdBytes: 4 * 1024 * 1024,
  maxPeers: 32,
  maxPrsPerPeer: 20,
  // Rows one sessions response may carry. Bounds the payload; the per-file
  // read is already bounded inside sessions.mjs.
  maxSessions: 200,
  // A cached tree older than this is rebuilt even if the watcher saw nothing:
  // a backstop for a missed event, not the freshness mechanism.
  treeMaxAgeMs: 60 * 1000,
  // A command source (the digest) older than this is refreshed in the
  // background while its snapshot is served. 0 turns that off: every request
  // runs the command and waits for it.
  sourceRefreshMs: 60 * 1000,
};

/**
 * The rolling window `~/.claude` keeps by default. Reported to the client so
 * the panel can say what it is: an operational window, not an archive.
 */
export const SESSIONS_WINDOW_DAYS = 30;

/** Never walked: machinery and vcs. Dot-prefixed names are skipped separately. */

// ------------------------------------------------------- frontmatter parse

const MALFORMED = Symbol("malformed");

/**
 * Lenient YAML-subset frontmatter parser. Deliberately not a YAML
 * implementation: the schema is a handful of optional flat keys (see HUD.md),
 * and a real parser would be a dependency.
 *
 * Supported: `key: value`, quoted strings, `[a, b]` flow arrays, `- item`
 * block arrays, trailing ` # comment`. Values stay strings; dates are not
 * coerced.
 *
 * Anything outside that subset sets `warn` rather than throwing — a note with
 * bad frontmatter must still be listed, never hidden and never fatal.
 *
 * @returns {{data: Record<string, string|string[]>, body: string, warn: boolean}}
 */
export function parseFrontmatter(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!/^---[ \t]*(\r?\n|$)/.test(src)) return { data: {}, body: src, warn: false };

  const lines = src.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(---|\.\.\.)[ \t]*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  // Unterminated block: treat the whole file as body so a `# heading` default
  // is still reachable.
  if (end === -1) return { data: {}, body: src, warn: true };

  const body = lines.slice(end + 1).join("\n");
  const data = {};
  let warn = false;
  let listKey = null;

  for (const raw of lines.slice(1, end)) {
    const line = raw.replace(/\s+$/, "");
    if (line === "" || /^\s*#/.test(line)) continue;

    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item) {
      if (!listKey) {
        warn = true;
        continue;
      }
      const v = scalar(stripComment(item[1]));
      if (v === MALFORMED) warn = true;
      else data[listKey].push(v);
      continue;
    }

    const kv = /^([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*:(.*)$/.exec(line);
    if (!kv) {
      warn = true;
      continue;
    }
    const key = kv[1];
    const rest = kv[2].trim();
    if (rest === "") {
      // Either an empty value or the head of a `- item` block; an array is the
      // useful reading of both.
      listKey = key;
      data[key] = [];
      continue;
    }
    listKey = null;
    const v = parseValue(stripComment(rest));
    if (v === MALFORMED) warn = true;
    else data[key] = v;
  }

  // A partially-parsed map is worse than none: it renders a half-truth. Fall
  // all the way back to filesystem defaults and flag the entry for lint.
  if (warn) return { data: {}, body, warn: true };
  return { data, body, warn: false };
}

function parseValue(v) {
  if (v.startsWith("{")) return MALFORMED; // flow maps are outside the subset
  if (v.startsWith("[")) {
    if (!v.endsWith("]")) return MALFORMED;
    const inner = v.slice(1, -1).trim();
    if (inner === "") return [];
    const parts = inner
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .map(scalar);
    return parts.some((p) => p === MALFORMED) ? MALFORMED : parts;
  }
  return scalar(v);
}

function scalar(v) {
  const q = v[0];
  if (q === '"' || q === "'") {
    if (v.length > 1 && v.endsWith(q)) return v.slice(1, -1);
    return MALFORMED; // unbalanced quote
  }
  return v;
}

/** Strip a trailing ` # comment`, ignoring `#` inside quotes or brackets. */
function stripComment(s) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "[") depth++;
    else if (c === "]") depth--;
    else if (c === "#" && depth === 0 && i > 0 && /\s/.test(s[i - 1])) return s.slice(0, i).trimEnd();
  }
  return s;
}

// ------------------------------------------------------------- config parse

/** Canonical config, and the pre-migration file still read when it is absent. */
export const CONFIG_TOML = "hud.toml";
export const CONFIG_JSON = "hud.config.json";
/**
 * The machine-local overlay: same syntax, read after the main config, never
 * committed. It exists for values that are true of one machine and private to
 * it — a backup bucket, say — which is exactly what `hud.toml` promises never
 * to hold. `hud sync` refuses to run while the tree's .gitignore lets it in.
 */
export const CONFIG_LOCAL_TOML = "hud.local.toml";

const STRING_ESCAPES = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };

/**
 * Lenient TOML-subset parser, and the sibling of `parseFrontmatter` above:
 * node ships no TOML, the config is a handful of tables of flat scalars, and a
 * real parser would be a dependency. Same bargain, same forgiving posture.
 *
 * Supported: `[table]` and `[dotted.table]` headers, `key = "string"`,
 * `key = 123`, `key = true`/`false`, `key = ["a", "b"]` (one line, those
 * three scalars, no nesting — a card's `columns`), whole-line `#` comments, a
 * trailing `# comment` after a value or a header, blank lines, and whitespace
 * anywhere it is insignificant.
 *
 * Outside the subset — a dotted bare key, a nested or multi-line array, an
 * inline table, a float, a date, an unterminated string — the line is skipped and described in
 * `warns`. Never throws. This is the file the user hand-edits, so one bad line
 * must leave every good line around it readable; the alternative is a typo in
 * `ticket_url_template` silently emptying the panel switchboard.
 *
 * @returns {{data: Record<string, unknown>, warns: string[]}}
 */
export function parseToml(text) {
  const src = String(text);
  const lines = (src.charCodeAt(0) === 0xfeff ? src.slice(1) : src).split(/\r?\n/);
  const data = {};
  const warns = [];
  // The table subsequent keys land in. An unusable header parks what follows
  // in a throwaway object rather than leaking it into the preceding table.
  let table = data;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const where = `line ${i + 1}`;
    if (line === "" || line.startsWith("#")) continue;

    const header = /^\[([^[\]]*)\](.*)$/.exec(line);
    if (header) {
      const opened = trailingIsComment(header[2]) ? openTable(data, header[1].trim()) : null;
      if (opened === null) {
        warns.push(`${where}: unusable table header ${line}`);
        table = {};
        continue;
      }
      table = opened;
      continue;
    }

    // Bare keys only, which is also what rejects a dotted `a.b = 1`.
    const kv = /^([A-Za-z0-9_-]+)[ \t]*=(.*)$/.exec(line);
    if (!kv) {
      warns.push(`${where}: not a [table] header or a key = value line`);
      continue;
    }
    const value = tomlValue(kv[2]);
    if (value === MALFORMED) {
      warns.push(`${where}: value of ${kv[1]} is outside the supported subset`);
      continue;
    }
    table[kv[1]] = value;
  }

  return { data, warns };
}

/**
 * Walk, creating as needed, the table an `[a.b.c]` header names.
 *
 * @returns {Record<string, unknown>|null} null when the path is unusable: an
 *   empty or non-bare segment, or a segment already holding a non-table.
 */
function openTable(root, name) {
  if (name === "") return null;
  let cur = root;
  for (const part of name.split(".")) {
    const key = part.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) return null;
    if (cur[key] === undefined) cur[key] = {};
    else if (!cur[key] || typeof cur[key] !== "object" || Array.isArray(cur[key])) return null;
    cur = cur[key];
  }
  return cur;
}

function tomlValue(raw) {
  const v = raw.trim();
  if (v === "") return MALFORMED;
  const q = v[0];
  if (q === '"' || q === "'") {
    const str = readTomlString(v, q);
    if (str === null) return MALFORMED;
    return trailingIsComment(str.rest) ? str.value : MALFORMED;
  }
  if (q === "[") {
    const arr = readTomlArray(v);
    if (arr === null) return MALFORMED;
    return trailingIsComment(arr.rest) ? arr.value : MALFORMED;
  }
  // Unquoted, so the value is a bare scalar and the first `#` can only open a
  // comment — no quoted `#` to step around, unlike the frontmatter case.
  const hash = v.indexOf("#");
  return bareScalar((hash === -1 ? v : v.slice(0, hash)).trim());
}

function bareScalar(bare) {
  if (bare === "true") return true;
  if (bare === "false") return false;
  if (/^[+-]?[0-9]+$/.test(bare)) return Number(bare);
  return MALFORMED;
}

/**
 * Read the single-line array starting at `v[0]`: strings, integers and
 * booleans, comma-separated, a trailing comma tolerated. A nested array or an
 * inline table is a bare element that is not a scalar, so it fails the same
 * way a float does — the whole line is refused, never half an array.
 *
 * @returns {{value: unknown[], rest: string}|null} null when unterminated or
 *   holding an element outside the subset.
 */
function readTomlArray(v) {
  const value = [];
  let i = 1;
  const skipSpace = () => {
    while (i < v.length && (v[i] === " " || v[i] === "\t")) i++;
  };
  for (;;) {
    skipSpace();
    if (i >= v.length) return null;
    if (v[i] === "]") return { value, rest: v.slice(i + 1) };
    const c = v[i];
    if (c === '"' || c === "'") {
      const str = readTomlString(v.slice(i), c);
      if (str === null) return null;
      value.push(str.value);
      i = v.length - str.rest.length;
    } else {
      let end = i;
      while (end < v.length && v[end] !== "," && v[end] !== "]") end++;
      const scalar = bareScalar(v.slice(i, end).trim());
      if (scalar === MALFORMED) return null;
      value.push(scalar);
      i = end;
    }
    skipSpace();
    if (i >= v.length) return null;
    if (v[i] === ",") {
      i++;
      continue;
    }
    if (v[i] !== "]") return null;
  }
}

/**
 * Read the single-line string starting at `v[0]`. `"` honours the escapes this
 * config can need; `'` is literal, as TOML specifies.
 *
 * @returns {{value: string, rest: string}|null} null when unterminated.
 */
function readTomlString(v, q) {
  let value = "";
  for (let i = 1; i < v.length; i++) {
    const c = v[i];
    if (q === '"' && c === "\\") {
      const esc = v[i + 1];
      if (esc === undefined) return null;
      value += STRING_ESCAPES[esc] ?? esc;
      i++;
      continue;
    }
    if (c === q) return { value, rest: v.slice(i + 1) };
    value += c;
  }
  return null;
}

function trailingIsComment(rest) {
  const tail = rest.trim();
  return tail === "" || tail.startsWith("#");
}

// -------------------------------------------------------------- tree walk

/** `projects/<p>/CONTEXT.md` → context, `playbooks/` → playbook, `peers/` → peer, else note. */
export function inferType(rel) {
  const parts = rel.split("/");
  if (parts[0] === "projects" && parts.length === 3 && parts[2] === "CONTEXT.md") return "context";
  if (parts[0] === "playbooks") return "playbook";
  if (parts[0] === "peers") return "peer";
  return "note";
}

function firstHeading(body) {
  const m = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(body);
  return m ? m[1] : null;
}

/**
 * The calendar day `ms` falls on where the HUD runs, as YYYY-MM-DD. Not
 * toISOString: that is the UTC day, so anything written in the evening west
 * of Greenwich was filed under tomorrow.
 */
export function localDay(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function isoDay(ms) {
  return localDay(ms);
}

function asArray(v) {
  if (v === undefined) return undefined;
  const a = Array.isArray(v) ? v : [v];
  return a.length ? a : undefined;
}

/** Walk a directory collecting relative file paths, skipping machinery and dotfiles. */
function walkFiles(root, rel, out) {
  let dirents;
  try {
    dirents = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out; // unreadable dir is not fatal
  }
  for (const d of dirents) {
    if (d.name.startsWith(".") || SKIP_NAMES.has(d.name)) continue;
    const childRel = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) walkFiles(root, childRel, out);
    // Symlinks are neither followed nor listed: cheapest way to keep the walk
    // acyclic and inside the root.
    else if (d.isFile()) out.push(childRel);
  }
  return out;
}

/**
 * Build one entry for a file. Files under any `raw/` directory (Karpathy's
 * immutable layer) and non-markdown files are *listed* — name, path, size —
 * and never opened.
 */
// ---------------------------------------------------------------- boards
//
// A board is its JSON: `projects/<p>/boards/<name>.json` (hud.board/1) is what
// agents read and write, and the page a person reads at
// `projects/<p>/boards/<name>.md` is rendered from it whenever it is opened,
// so dropping a valid file in the folder is enough to see it. A stored .md
// (what `hud board render` writes) is ignored while the JSON is there; a JSON
// that does not validate is shown as its errors, not as a stale page.

const BOARD_PAGE_RE = /^(projects\/[^/]+\/boards\/[^/.][^/]*)\.(md|json)$/;

/** The page and source paths of a board, given either one; null for anything else. */
export function boardPaths(rel) {
  const m = BOARD_PAGE_RE.exec(String(rel ?? ""));
  return m ? { md: `${m[1]}.md`, json: `${m[1]}.json` } : null;
}

/** The page for a board's JSON file: rendered, or the reason it cannot be. */
export function boardPage(jsonAbs) {
  const name = path.basename(jsonAbs, ".json");
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(jsonAbs, "utf8"));
  } catch (err) {
    return `# ${name}\n\nThis board's JSON (\`${name}.json\`) could not be read: ${errText(err)}\n`;
  }
  const { ok, errors } = validateBoard(doc);
  if (ok) {
    // Siblings are read from the same folder, so a board and the boards it
    // links to come from one store.
    const dir = path.dirname(jsonAbs);
    const project = path.basename(path.dirname(dir));
    return renderBoardMarkdown({ ...doc, __name: name }, boardContext(project, name, readProjectBoards(dir)));
  }
  const title = typeof doc?.title === "string" && doc.title.trim() ? doc.title : name;
  return [
    `# ${title}`,
    "",
    `This board's JSON (\`${name}.json\`) is not valid hud.board/1, so it is not drawn. Fix the producer; see docs/BOARDS.md.`,
    "",
    ...errors.map((e) => `- ${e}`),
    "",
  ].join("\n");
}

function isFile(abs) {
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

function buildEntry(root, rel) {
  // A board's JSON stands for its page: one entry, at the page's path, read
  // from the JSON. The .md, when there is one, is that same entry.
  let boardText = null;
  const board = boardPaths(rel);
  if (board && isFile(path.join(root, board.json))) {
    if (rel === board.json && isFile(path.join(root, board.md))) return null;
    boardText = boardPage(path.join(root, board.json));
    rel = board.md;
  }
  const abs = path.join(root, boardText === null ? rel : board.json);
  const parts = rel.split("/");
  const name = parts[parts.length - 1];
  const inRaw = parts.slice(0, -1).includes("raw");
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return null;
  }

  if (inRaw || !name.toLowerCase().endsWith(".md")) {
    const listed = { name, path: rel, size: stat.size, listed: true };
    if (inRaw) listed.raw = true;
    return listed;
  }

  let text = boardText ?? "";
  try {
    if (boardText === null) text = fs.readFileSync(abs, "utf8");
  } catch {
    // Unreadable markdown still gets an entry; lint can chase it.
    return {
      title: name.replace(/\.md$/i, ""),
      path: rel,
      date: isoDay(stat.mtimeMs),
      type: inferType(rel),
      status: "active",
      warn: true,
    };
  }

  const { data, body, warn } = parseFrontmatter(text);
  const datePrefix = /^(\d{4}-\d{2}-\d{2})/.exec(name);

  const entry = {
    title: single(data.title) || firstHeading(body) || name.replace(/\.md$/i, ""),
    path: rel,
    date: single(data.date) || (datePrefix ? datePrefix[1] : isoDay(stat.mtimeMs)),
    type: single(data.type) || inferType(rel),
    status: single(data.status) || "active",
  };
  if (warn) entry.warn = true;
  const tags = asArray(data.tags);
  const repos = asArray(data.repos);
  const tickets = asArray(data.tickets);
  const gh = single(data.gh);
  if (tags) entry.tags = tags;
  if (repos) entry.repos = repos;
  if (tickets) entry.tickets = tickets;
  if (gh) entry.gh = gh; // seam: the peers panel keys off this
  return entry;
}

function single(v) {
  if (v === undefined) return undefined;
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" && s !== "" ? s : undefined;
}

function compareEntries(rankOf) {
  return (a, b) => {
    const ra = rankOf(a.group);
    const rb = rankOf(b.group);
    if (ra !== rb) return ra - rb;
    // A project's CONTEXT.md is its brief; it leads the group.
    const ca = a.type === "context" ? 0 : 1;
    const cb = b.type === "context" ? 0 : 1;
    if (ca !== cb) return ca - cb;
    // Listed-only files (raw drops, html) sort after parsed notes.
    const la = a.listed ? 1 : 0;
    const lb = b.listed ? 1 : 0;
    if (la !== lb) return la - lb;
    if (a.date && b.date && a.date !== b.date) return a.date < b.date ? 1 : -1; // newest first
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  };
}

/** One section's entries from one store, each tagged with where it came from. */
function sectionEntries(root, name, store) {
  const entries = [];
  for (const rel of walkFiles(root, name, [])) {
    const entry = buildEntry(root, rel);
    if (!entry) continue;
    const parts = rel.split("/");
    // Within projects, the subdirectory *is* the group label (eve.dev's
    // names-derive-from-paths). Zero config: a new dir is a new group.
    if (name === "projects" && parts.length >= 3) entry.group = parts[1];
    entry.store = store;
    entries.push(entry);
  }
  return entries;
}

/**
 * Group, order and seal a section once every store has contributed to it.
 *
 * Split from the walk so grouping runs on the *merged* entry list. Computing
 * it per store would give each store its own group list and its own ordering,
 * which is the difference between one combined section and several that merely
 * share a name.
 */
function finishSection(name, entries) {
  const section = { name, about: aboutSection(name), entries };

  if (name === "projects") {
    const statuses = new Map();
    const newest = new Map();
    for (const e of entries) {
      if (!e.group) continue;
      if (!statuses.has(e.group)) statuses.set(e.group, "active");
      if (e.type === "context") statuses.set(e.group, e.status || "active");
      // Warmth: the newest date anything in the group carries. ISO-8601 days
      // compare lexically, so no parsing.
      if (e.date && (!newest.has(e.group) || e.date > newest.get(e.group))) {
        newest.set(e.group, e.date);
      }
    }
    // Ranked by warmth inside the active tier, not alphabetically. Two sorts
    // ran on one screen before this: groups A→Z while entries went
    // newest-first, so the outer order — the one the eye reaches first — was
    // the uninformative one, and the group touched today could render last.
    // `date` rides along on the group so the UI can show what it sorted on;
    // an order the reader cannot see explains nothing. Matches the sessions
    // panel, which already groups newest-first.
    const groups = [...statuses.entries()]
      .map(([gname, status]) => ({ name: gname, status, date: newest.get(gname) || "" }))
      .sort((a, b) => {
        const ra = a.status === "active" ? 0 : 1;
        const rb = b.status === "active" ? 0 : 1;
        if (ra !== rb) return ra - rb;
        // A group with no dated entry sorts last rather than first: "" is less
        // than any ISO day, and this is descending.
        if (a.date !== b.date) return a.date < b.date ? 1 : -1;
        // Name last, so equal warmth is still deterministic.
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
    section.groups = groups;
    const rank = new Map(groups.map((g, i) => [g.name, i]));
    entries.sort(compareEntries((g) => (g === undefined ? -1 : (rank.get(g) ?? groups.length))));
  } else {
    entries.sort(compareEntries(() => 0));
  }

  return section;
}

/**
 * Read-only stores, from `[read.<name>] path = "…"`.
 *
 * Every rejection is reported rather than skipped. A mounted store that is
 * absent, unreadable or misconfigured is a mistake worth seeing: quietly
 * omitting it renders a tree that looks complete and is not.
 *
 * @returns {{stores: {name: string, path: string}[], warns: string[]}}
 */
export function readStores(root) {
  const cfg = loadConfig(root);
  const table = cfg && typeof cfg.read === "object" && cfg.read ? cfg.read : {};
  const stores = [];
  const warns = [];

  const remote = remoteConfig(cfg || {});
  warns.push(...remote.warns.filter((w) => w.startsWith("read store ")));
  const remoteHosts = new Map(remote.stores.map((s) => [s.name, s.host]));

  for (const name of Object.keys(table)) {
    const entry = table[name];
    let raw = entry && typeof entry === "object" ? entry.path : undefined;
    const isRemote = entry && typeof entry === "object" && "remote" in entry;

    if (name === WRITABLE_STORE) {
      warns.push(`read store '${name}' uses the reserved writable-store name; ignored`);
      continue;
    }
    if (isRemote) {
      if (raw !== undefined) {
        warns.push(`read store '${name}' names both path and remote; ignored`);
        continue;
      }
      if (!remoteHosts.has(name)) continue; // already warned by remoteConfig
      // A remote store is read from its pulled cache, which exists only once
      // `hud pull` has run; until then it is absent, said with the fix.
      raw = path.join(remoteCacheDir(name), "current");
      if (!fs.existsSync(raw)) {
        warns.push(`read store '${name}' has not been pulled yet; run 'hud pull'`);
        continue;
      }
    }
    if (typeof raw !== "string" || raw === "") {
      warns.push(`read store '${name}' has no path; ignored`);
      continue;
    }

    const abs = expandHome(raw);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      warns.push(`read store '${name}' is absent or unreadable: ${abs}`);
      continue;
    }
    if (!stat.isDirectory()) {
      warns.push(`read store '${name}' is not a directory: ${abs}`);
      continue;
    }
    if (realpathOr(abs) === realpathOr(root)) {
      warns.push(`read store '${name}' points at the writable root; ignored`);
      continue;
    }

    stores.push(isRemote ? { name, path: abs, remote: remoteHosts.get(name) } : { name, path: abs });
  }

  return { stores, warns };
}

/** Top-level directories of one store, minus dotfiles and machinery. */
function topDirs(root) {
  let dirents = [];
  try {
    dirents = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    dirents = [];
  }
  return dirents
    .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !SKIP_NAMES.has(d.name))
    .map((d) => d.name);
}

/**
 * Every store this machine reads, writable first.
 *
 * Writable-first is the whole collision policy: the first store to claim a
 * relative path keeps it, so no precedence table is needed and the answer
 * cannot depend on directory iteration order.
 */
export function storeChain(root, opts = {}) {
  const read = opts.stores || readStores(root).stores;
  return [{ name: WRITABLE_STORE, path: root }, ...read];
}

/**
 * Project the configured stores as
 * `{generated, sections:[{name, entries, groups?}], shadowed:[…]}`.
 *
 * Sections are the union of top-level directories across stores — known ones
 * in KNOWN_SECTIONS order, then anything else alphabetically — so a section
 * that exists only in a mounted store still appears in its usual place.
 *
 * `shadowed` is always an array. A path present in more than one store is
 * served from the writable store and the losing copy is listed here rather
 * than dropped: silently resolving a collision makes a note that stopped
 * being reachable indistinguishable from one that never existed.
 */
export function buildTree(root, opts = {}) {
  const stores = storeChain(root, opts);

  const seen = new Set();
  for (const store of stores) for (const n of topDirs(store.path)) seen.add(n);
  const ordered = [
    ...KNOWN_SECTIONS.filter((n) => seen.has(n)),
    ...[...seen].filter((n) => !KNOWN_SECTIONS.includes(n)).sort(),
  ];

  const shadowed = [];
  const sections = ordered.map((name) => {
    const byPath = new Map();
    for (const store of stores) {
      for (const entry of sectionEntries(store.path, name, store.name)) {
        const held = byPath.get(entry.path);
        if (!held) {
          byPath.set(entry.path, entry);
          continue;
        }
        shadowed.push({ path: entry.path, store: entry.store, shadowed_by: held.store });
      }
    }
    return finishSection(name, [...byPath.values()]);
  });

  return { generated: new Date().toISOString(), sections, shadowed };
}

// ------------------------------------------------------------ path safety

/**
 * Resolve `rel` under `base`, or null if it escapes. Lexical check first, then
 * a realpath check when the target exists so a symlink can't tunnel out.
 * Both sides are realpath'd, so a symlinked base (macOS /var → /private/var)
 * is not itself an escape.
 */
export function resolveWithin(base, rel) {
  const baseAbs = path.resolve(base);
  const target = path.resolve(baseAbs, rel);
  if (!contains(baseAbs, target)) return null;

  let baseReal = baseAbs;
  try {
    baseReal = fs.realpathSync(baseAbs);
  } catch {
    /* base may not exist yet; lexical check stands */
  }
  let targetReal = target;
  try {
    targetReal = fs.realpathSync(target);
  } catch {
    return target; // missing target: caller turns this into a 404
  }
  return contains(baseReal, targetReal) ? target : null;
}

/**
 * True if `target` is `base` or below it. Compares whole path segments: a
 * directory legitimately named `...` must not read as an escape, which a
 * `startsWith("..")` test gets wrong.
 */
function contains(base, target) {
  const rel = path.relative(base, target);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return !rel.split(path.sep).includes("..");
}

// ----------------------------------------------------------- dynamic layer

/**
 * Read the config, with the file that was actually used and the lines the
 * parser could not read.
 *
 * `hud.toml` is canonical. `hud.config.json` is read only when no readable
 * `hud.toml` exists, so a tree copied before the migration keeps working
 * without a second config format to maintain — present-and-empty TOML still
 * wins, because "I emptied the config" is an answer, not an absence.
 *
 * `hud.local.toml`, when present, is laid over whichever of those was read:
 * tables merge key by key at every depth, and anything that is not a table (a
 * scalar, an array) replaces what the main file said. Its warnings are
 * prefixed with its filename, because a startup line that blamed `hud.toml`
 * for a typo in the other file would send you to the wrong file. `localFile`
 * is present only when the overlay is, so a tree without one reads exactly as
 * it did before the overlay existed.
 *
 * A missing or malformed config is an empty config, i.e. no sources, i.e. no
 * panels: the HUD's static layer must not depend on it being present or valid.
 *
 * @returns {{data: Record<string, unknown>, warns: string[], file: string|null, localFile?: string}}
 */
export function loadConfigDetail(root) {
  const base = loadBaseConfig(root);
  const local = loadLocalLayers(root);
  if (local === null) return base;
  return {
    data: mergeConfig(base.data, local.data),
    warns: [...base.warns, ...local.warns],
    file: base.file,
    localFile: CONFIG_LOCAL_TOML,
  };
}

/**
 * `hud.local.toml` with its `include` files laid under it: each file named in
 * its `include` list, in order, then the local file itself, so a private
 * fragment (a repo's `[jobs.*]` and `[cards.*]`) is opted into with one line
 * and the machine still has the last word. Same parser, same posture: a file
 * that is missing or has a bad line is a warning, and everything else loads.
 * An include does not include: one level, so the order is always readable
 * from one file. Paths are relative to the tree, `~/` is home.
 *
 * Every warning is prefixed with `hud.local.toml`, and an include's also with
 * its own path, so a startup line names the file to fix.
 *
 * @returns {{data: Record<string, unknown>, warns: string[]}|null} null when
 *   there is no hud.local.toml.
 */
export function loadLocalLayers(root) {
  const text = readIfPresent(path.join(root, CONFIG_LOCAL_TOML));
  if (text === null) return null;
  const local = parseToml(text);
  const warns = [];
  let data = {};
  const list = local.data.include;
  if (list !== undefined && !(Array.isArray(list) && list.every((f) => typeof f === "string" && f !== ""))) {
    warns.push("include must list file paths, like include = [\"private/hud.toml\"]; non-paths skipped");
  }
  for (const rel of Array.isArray(list) ? list : []) {
    if (typeof rel !== "string" || rel === "") continue;
    const abs = path.resolve(root, expandHome(rel));
    const body = readIfPresent(abs);
    if (body === null) {
      warns.push(`include ${rel} is absent or unreadable: ${abs}`);
      continue;
    }
    const part = parseToml(body);
    warns.push(...part.warns.map((w) => `include ${rel}: ${w}`));
    if ("include" in part.data) {
      warns.push(`include ${rel}: include is read only from ${CONFIG_LOCAL_TOML}; ignored here`);
      delete part.data.include;
    }
    data = mergeConfig(data, part.data);
  }
  return {
    data: mergeConfig(data, local.data),
    warns: [...warns, ...local.warns].map((w) => `${CONFIG_LOCAL_TOML}: ${w}`),
  };
}

/**
 * One config warning as a startup line names it: with the file it came from.
 * Overlay warnings already carry their filename (see loadConfigDetail).
 */
export function configWarnLine(detail, warn) {
  if (warn.startsWith(`${CONFIG_LOCAL_TOML}: `)) return warn;
  return `${detail.file}: ${warn}`;
}

function loadBaseConfig(root) {
  const toml = readIfPresent(path.join(root, CONFIG_TOML));
  if (toml !== null) {
    const { data, warns } = parseToml(toml);
    return { data, warns, file: CONFIG_TOML };
  }
  const json = readIfPresent(path.join(root, CONFIG_JSON));
  if (json === null) return { data: {}, warns: [], file: null };
  try {
    const cfg = JSON.parse(json);
    return {
      data: cfg && typeof cfg === "object" ? cfg : {},
      warns: [],
      file: CONFIG_JSON,
    };
  } catch (err) {
    return { data: {}, warns: [errText(err)], file: CONFIG_JSON };
  }
}

const isTable = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** `over` laid on `base`: tables merge, everything else replaces. Pure. */
function mergeConfig(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isTable(v) && isTable(out[k]) ? mergeConfig(out[k], v) : v;
  }
  return out;
}

/**
 * The config as `/api/config` serves it: everything but what the CLI alone
 * reads. [backup] and [remote] are where a private bucket name lives — the
 * reason the local overlay exists — so they are not served to anything that
 * can reach the port, and neither are [jobs] and `include` (below).
 */
export function servedConfig(cfg) {
  if (!cfg || typeof cfg !== "object" || !UNSERVED.some((k) => k in cfg)) return cfg;
  return Object.fromEntries(Object.entries(cfg).filter(([k]) => !UNSERVED.includes(k)));
}

/**
 * Tables the CLI alone reads. `[jobs]` names commands, which can name private
 * paths, and `include` names the private files they come from.
 */
const UNSERVED = ["backup", "remote", "jobs", "include"];

/**
 * The config as the routes want it: just the values. Called per request, so it
 * deliberately logs nothing — `warns` are reported once at startup by the main
 * block, not once per panel refresh.
 */
export function loadConfig(root) {
  return loadConfigDetail(root).data;
}

function readIfPresent(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function sourceOf(cfg, name) {
  const s = cfg.sources && cfg.sources[name];
  return s && typeof s === "object" ? s : null;
}

/**
 * Machine-written snapshots live in the content tree, never beside the
 * machinery: the machinery is public code and the snapshots are cached work
 * data. Dot-prefixed so the tree walker skips it by the existing rule.
 */
export function generatedDir(root) {
  return path.join(root, ".generated");
}

/**
 * The per-source snapshot at `.generated/<name>.json`, for the sources still
 * served per source (digest, peers). The file format and the write discipline
 * — temp file + rename, a corrupt snapshot is no snapshot — live with the
 * `http` kind, whose cards keep theirs under `.generated/cards/`.
 *
 * @returns {{cached_at: string, data: unknown}|null}
 */
export function readSnapshot(root, name) {
  return readSnapshotFile(legacySnapshotFile(root, name));
}

export function writeSnapshot(root, name, data) {
  return writeSnapshotFile(legacySnapshotFile(root, name), data);
}

/** execFile as a promise. Rejects with the error; stdout is capped. */
function run(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer || LIMITS.maxCmdBytes,
        env: opts.env || process.env,
        cwd: opts.cwd,
        windowsHide: true,
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

/** Keys a digest command may wrap its array in. First match wins. */
const DIGEST_ARRAY_KEYS = ["observations", "items", "lines"];

/**
 * Run the configured digest command and hand back a JSON array of
 * observations. A bare array and a single-key wrapper (`{"observations":
 * [...]}`, which is what the reference digest CLI emits) are both accepted;
 * the panel is given the array either way. Anything else — non-zero exit,
 * missing binary, unparseable or arrayless output — is a failure, which the
 * route turns into stale-or-503.
 */
async function fetchDigest(cmd, opts) {
  const argv = tokenizeCommand(cmd);
  if (!argv.length) throw new Error("digest cmd is empty");
  const stdout = await run(argv[0], argv.slice(1), opts);
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error("digest output is not JSON");
  }
  if (Array.isArray(data)) return data;
  for (const key of DIGEST_ARRAY_KEYS) {
    if (data && Array.isArray(data[key])) return data[key];
  }
  throw new Error("digest output is not a JSON array of observations");
}

/** GitHub login shape. Anything else never reaches an argv. */
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/**
 * Handles come from `peers/*.md` frontmatter (`gh:`), defaulting to the
 * filename — so adding a colleague is dropping a file, never a code change.
 * Files whose handle is not a plausible login are skipped rather than passed
 * to a subprocess.
 */
export function readPeerHandles(root) {
  let dirents = [];
  try {
    dirents = fs.readdirSync(path.join(root, "peers"), { withFileTypes: true });
  } catch {
    return [];
  }
  const peers = [];
  for (const d of dirents) {
    if (!d.isFile() || d.name.startsWith(".") || !d.name.toLowerCase().endsWith(".md")) continue;
    let data = {};
    try {
      data = parseFrontmatter(fs.readFileSync(path.join(root, "peers", d.name), "utf8")).data;
    } catch {
      /* unreadable peer file falls back to its filename */
    }
    const handle = single(data.gh) || d.name.replace(/\.md$/i, "");
    if (!HANDLE_RE.test(handle)) continue;
    const repos = asArray(data.repos);
    peers.push(repos ? { handle, file: `peers/${d.name}`, repos } : { handle, file: `peers/${d.name}` });
  }
  peers.sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
  return peers.slice(0, LIMITS.maxPeers);
}

const PR_FIELDS = "number,title,repository,updatedAt,url";

async function ghSearchPrs(handle, opts) {
  const stdout = await run(
    "gh",
    ["search", "prs", "--author", handle, "--state", "open", "--json", PR_FIELDS],
    opts,
  );
  let prs;
  try {
    prs = JSON.parse(stdout);
  } catch {
    throw new Error("gh output is not JSON");
  }
  if (!Array.isArray(prs)) throw new Error("gh output is not a JSON array");
  return prs.slice(0, LIMITS.maxPrsPerPeer).map((pr) => ({
    number: pr.number,
    title: pr.title,
    repository: repoName(pr.repository),
    updatedAt: pr.updatedAt,
    url: pr.url,
  }));
}

/** `gh` returns repository as an object; the panel wants one string. */
function repoName(repository) {
  if (!repository) return undefined;
  if (typeof repository === "string") return repository;
  return repository.nameWithOwner || repository.name || undefined;
}

/**
 * Refresh `generated/peers.json` from `peers/*.md` + `gh`.
 *
 * Sequential on purpose: one `gh` call at a time keeps the load on a shared
 * rate limit bounded and predictable, and the peer count is small by
 * construction. If *every* handle fails (no `gh` on the machine, no auth) the
 * last snapshot is left exactly as it was — a partial or empty overwrite would
 * destroy the only thing the panel can still show.
 *
 * @returns {Promise<{ok: boolean, wrote: boolean, snapshot: object|null, errors: Array}>}
 */
export async function refreshPeers(root, opts = {}) {
  const handles = readPeerHandles(root);
  const runOpts = {
    env: opts.env || process.env,
    timeout: opts.cmdTimeoutMs || LIMITS.cmdTimeoutMs,
    cwd: opts.cwd,
  };

  if (!handles.length) {
    // No peer files is a legitimate, fully-refreshed empty state.
    const snapshot = { generated_at: new Date().toISOString(), peers: [] };
    return { ok: true, wrote: writePeers(root, snapshot), snapshot, errors: [] };
  }

  const peers = [];
  const errors = [];
  for (const h of handles) {
    try {
      peers.push({ handle: h.handle, prs: await ghSearchPrs(h.handle, runOpts) });
    } catch (err) {
      const error = errText(err);
      errors.push({ handle: h.handle, error });
      peers.push({ handle: h.handle, prs: [], error });
    }
  }

  if (errors.length === handles.length) {
    process.stderr.write(`hud: peers refresh failed (${errors[0].error}); keeping last snapshot\n`);
    return { ok: false, wrote: false, snapshot: null, errors };
  }

  const snapshot = { generated_at: new Date().toISOString(), peers };
  return { ok: errors.length === 0, wrote: writePeers(root, snapshot), snapshot, errors };
}

/**
 * `peers.json` is written in its own documented shape (`{generated_at, peers}`)
 * rather than the `{cached_at, data}` snapshot envelope: it is generated here,
 * not proxied from anywhere, and the design names that shape.
 */
function writePeers(root, snapshot) {
  const dir = generatedDir(root);
  const final = path.join(dir, "peers.json");
  const tmp = `${final}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2));
    fs.renameSync(tmp, final);
    return true;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* nothing further to do */
    }
    process.stderr.write(`hud: could not write peers.json: ${errText(err)}\n`);
    return false;
  }
}

export function readPeersSnapshot(root) {
  try {
    const snap = JSON.parse(fs.readFileSync(path.join(generatedDir(root), "peers.json"), "utf8"));
    if (!snap || typeof snap !== "object" || !Array.isArray(snap.peers)) return null;
    return snap;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------- sessions layer

/**
 * Group rows by slug — the unambiguous identity — labelled with the readable
 * project name. `listSessions` hands rows back newest-first, so each group's
 * sessions already are, and a group is dated by its first row.
 */
export function groupSessions(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.projectSlug)) {
      groups.set(row.projectSlug, {
        project: row.project,
        projectSlug: row.projectSlug,
        sessions: [],
      });
    }
    groups.get(row.projectSlug).sessions.push(row);
  }
  return [...groups.values()].sort((a, b) => {
    const x = a.sessions[0].lastAt ?? "";
    const y = b.sessions[0].lastAt ?? "";
    return x < y ? 1 : x > y ? -1 : 0;
  });
}

/**
 * Whole-panel graft state: `off` (no lectio configured), `unavailable` (the
 * daemon answered for nothing), else `live`. Per-row `graft` stays on the row;
 * this only saves the client from having to reduce over every row to decide
 * whether to grey the column.
 */
function graftState(lectio, rows) {
  if (!lectio) return "off";
  if (!rows.length) return "unavailable"; // nothing was asked, so nothing answered
  return rows.every((r) => r.graft === "unavailable") ? "unavailable" : "live";
}

/**
 * Project `~/.claude` as grouped session rows, optionally grafted.
 *
 * Watch-only: this route is GET, there is no mutating counterpart anywhere in
 * this file, and nothing here writes — not even a snapshot. Sessions are read
 * live from disk on every request, because caching them would make the HUD the
 * second archive the design says it must never become (lectio is the first).
 *
 * Not configured ⇒ 404, not the 503 the proxied sources use: `board` and
 * `digest` have a snapshot tier where "unconfigured" and "down" are worth
 * distinguishing, whereas an absent `sessions` source means the panel does not
 * exist at all. The UI reads that 404 as "render no panel".
 */
async function serveSessions(res, root, url, dyn) {
  const source = sourceOf(loadConfig(root), "sessions");
  const sessionsRoot = source && typeof source.root === "string" && source.root !== ""
    ? expandHome(source.root)
    : null;
  if (!sessionsRoot) {
    return sendJson(res, 404, {
      source: "sessions",
      error: `sessions is not configured in ${CONFIG_TOML}`,
    });
  }

  let rows = listSessions(sessionsRoot);
  const project = url.searchParams.get("project");
  // Filter on either the display label or the slug: the label is what the
  // panel shows, the slug is what identifies a project without ambiguity.
  if (project) rows = rows.filter((r) => r.project === project || r.projectSlug === project);
  const matched = rows.length;
  rows = rows.slice(0, LIMITS.maxSessions);

  const lectio =
    typeof source.lectio === "string" && source.lectio !== "" ? source.lectio : null;
  // `lectioGraft` never throws and never partially fails a row: a daemon that
  // is down, slow, or unauthorized comes back as `graft:"unavailable"`, so the
  // panel stays a 200 with tier 1 intact.
  if (lectio) rows = await lectioGraft(rows, lectio, { timeoutMs: dyn.httpTimeoutMs });

  return sendJson(res, 200, {
    source: "sessions",
    stale: false,
    generated_at: new Date().toISOString(),
    root: sessionsRoot,
    window_days: SESSIONS_WINDOW_DAYS,
    graft: graftState(lectio, rows),
    count: rows.length,
    truncated: matched > rows.length,
    groups: groupSessions(rows),
  });
}

// ----------------------------------------------------------- loadout layer
//
// What this machine has actually *loaded*: the skills and agents reachable
// from the Claude root, where each one really comes from, and the places that
// inventory disagrees with the repositories it is supposed to mirror.
//
// Names and paths only. This layer never opens a file — not a SKILL.md, and
// emphatically not a settings or permissions file. It reads directory entries,
// follows symlinks, and stats. That is the whole vocabulary, and it is what
// keeps a panel about provenance from becoming a config dump.
//
// Nothing about the harness's own resolution order is modelled here. Which
// definition wins when two carry the same name is the harness's business; the
// HUD's business is to say that two exist.

/** Used when `sources.loadout` names no other root. */
export const DEFAULT_CLAUDE_ROOT = "~/.claude";

/**
 * Bounds on the walk. A deep symlink chain, a huge skills directory or a
 * pathological slug must cost a bounded number of syscalls, not hang the
 * request.
 */
export const LOADOUT_LIMITS = {
  maxSymlinkHops: 8,
  maxEntries: 500,
  maxRepos: 64,
  maxRepoSkills: 200,
  slugDecodeSteps: 512,
};

/** Severity per flag, so the panel colours drift without re-deriving the rule. */
const DRIFT_SEVERITY = {
  "broken-symlink": "hot",
  "name-collision": "hot",
  "unlinked-repo-skill": "warn",
  "stale-project-slug": "warn",
};

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function realpathOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Directory entry names, dotfiles excluded, sorted. `[]` if unreadable. */
function readdirNames(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => !n.startsWith("."))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Decode a `~/.claude/projects` slug back into the path it was made from.
 *
 * The slug is the path with every `/` replaced by `-`, which is lossy: a
 * directory whose own name contains a hyphen is indistinguishable from two
 * directories. The filesystem breaks the tie — a candidate segment is only
 * taken when it exists — and the longest segment is tried first, so
 * `<...>/a-b` is preferred over `<...>/a/b` when both are real.
 *
 * When no reading exists on disk (the usual case for a slug carried over from
 * another machine) the naive full decode is returned and existence-checked, so
 * the caller gets a concrete path to name in the drift flag rather than null.
 *
 * @param {string} slug
 * @param {{exists?: (p: string) => boolean}} [opts] injectable for tests
 * @returns {{path: string, exists: boolean}}
 */
export function decodeProjectSlug(slug, opts = {}) {
  const exists = opts.exists || isDir;
  const s = String(slug ?? "");
  const absolute = s.startsWith("-");
  const tokens = (absolute ? s.slice(1) : s).split("-");
  const found = walkSlug(absolute ? "/" : "", tokens, 0, exists, {
    left: LOADOUT_LIMITS.slugDecodeSteps,
  });
  if (found !== null) return { path: found, exists: true };
  const naive = (absolute ? "/" : "") + tokens.join("/");
  return { path: naive, exists: exists(naive) };
}

/** Depth-first over separator-vs-hyphen readings, pruned by what is on disk. */
function walkSlug(prefix, tokens, i, exists, budget) {
  if (i >= tokens.length) return prefix === "" ? null : prefix;
  for (let take = tokens.length - i; take >= 1; take--) {
    if (budget.left-- <= 0) return null;
    const seg = tokens.slice(i, i + take).join("-");
    const next = prefix === "" ? seg : prefix === "/" ? `/${seg}` : `${prefix}/${seg}`;
    if (!exists(next)) continue;
    const done = walkSlug(next, tokens, i + take, exists, budget);
    if (done !== null) return done;
  }
  return null;
}

/**
 * Follow `abs` hop by hop, collecting each resolved link target.
 *
 * `chain` is empty for anything that is not a symlink, so a plain directory
 * and a one-hop link are told apart by the chain, not by a separate field. A
 * chain longer than the hop budget is reported as not existing: a loop is
 * indistinguishable from a very deep link, and both are drift.
 */
function resolveChain(abs) {
  const chain = [];
  let cur = abs;
  for (let i = 0; i <= LOADOUT_LIMITS.maxSymlinkHops; i++) {
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return { chain, target: cur, targetExists: false };
    }
    if (!st.isSymbolicLink()) return { chain, target: cur, targetExists: true };
    if (chain.length >= LOADOUT_LIMITS.maxSymlinkHops) break;
    let link;
    try {
      link = fs.readlinkSync(cur);
    } catch {
      return { chain, target: cur, targetExists: false };
    }
    cur = path.resolve(path.dirname(cur), link);
    chain.push(cur);
  }
  return { chain, target: cur, targetExists: false };
}

/**
 * One inventory row per entry in `dir`. `root` is where the entry's bytes
 * really live — the HUD tree, one of the known repositories, a plugin, or
 * nowhere in particular.
 */
function inventoryOf(dir, ctx) {
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const d of dirents) {
    if (d.name.startsWith(".")) continue;
    const abs = path.join(dir, d.name);
    const { chain, target, targetExists } = resolveChain(abs);
    rows.push({
      name: d.name,
      // Checked symlink-first: a dirent describes the link itself, so a link
      // to a directory answers `isDirectory()` false and would otherwise fall
      // through to "file".
      kind: d.isSymbolicLink() ? "symlink" : d.isDirectory() ? "dir" : "file",
      chain,
      targetExists,
      root: targetExists ? rootOf(target, ctx) : "standalone",
    });
    if (rows.length >= LOADOUT_LIMITS.maxEntries) break;
  }
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return rows;
}

/**
 * Which tree `target` belongs to. The longest containing repository wins, so a
 * repo nested under a discovered parent directory is named as itself rather
 * than as its parent.
 */
function rootOf(target, ctx) {
  const real = realpathOr(target);
  if (ctx.hudRoot && contains(ctx.hudRoot, real)) return "hud";
  let best = null;
  for (const repo of ctx.repos) {
    if (!contains(repo.path, real)) continue;
    if (!best || repo.path.length > best.path.length) best = repo;
  }
  if (best) return `repo:${best.repo}`;
  if (ctx.pluginsDir && contains(ctx.pluginsDir, real)) return "plugin";
  return "standalone";
}

/**
 * Repositories this machine is known to work in, discovered from filesystem
 * facts alone: every `~/.claude/projects` slug that decodes to a directory
 * that exists, plus the HUD tree. Nothing is configured, and no name is
 * written down anywhere in this file.
 *
 * @returns {{repos: Array<{repo: string, path: string}>, slugs: Array<{slug: string, path: string, exists: boolean}>}}
 */
function discoverRepos(claudeRoot, hudRoot) {
  const slugs = [];
  const byPath = new Map();
  const add = (p) => {
    const real = realpathOr(p);
    if (byPath.has(real) || !isDir(real)) return;
    if (byPath.size >= LOADOUT_LIMITS.maxRepos) return;
    byPath.set(real, { repo: path.basename(real), path: real });
  };

  if (hudRoot) add(hudRoot);
  for (const slug of readdirNames(path.join(claudeRoot, "projects"))) {
    const decoded = decodeProjectSlug(slug);
    slugs.push({ slug, path: decoded.path, exists: decoded.exists });
    if (decoded.exists) add(decoded.path);
  }

  const repos = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  return { repos, slugs };
}

/** The two places a repository keeps skills: `skills/` and `.claude/skills/`. */
const REPO_SKILL_DIRS = ["skills", path.join(".claude", "skills")];

/** `{name, path}` per skill directory a repository carries, deduped by name. */
function repoSkills(repo) {
  const byName = new Map();
  for (const rel of REPO_SKILL_DIRS) {
    const dir = path.join(repo.path, rel);
    for (const name of readdirNames(dir)) {
      if (byName.has(name) || byName.size >= LOADOUT_LIMITS.maxRepoSkills) continue;
      const abs = path.join(dir, name);
      // Follows the link on purpose: a repo's skill may itself be a symlink
      // into another tree, and it is still that repo's skill.
      if (isDir(abs)) byName.set(name, { name, path: abs });
    }
  }
  return [...byName.values()];
}

/** Names only — never contents — of what a repository's `.claude` holds. */
function dotClaudeCarries(repoPath) {
  const dot = path.join(repoPath, ".claude");
  return {
    skills: readdirNames(path.join(dot, "skills")),
    agents: readdirNames(path.join(dot, "agents")),
    settings: readdirNames(dot).filter((n) => /^settings.*\.json$/.test(n)),
  };
}

function driftFlag(flag, fields) {
  return { flag, severity: DRIFT_SEVERITY[flag] || "warn", ...fields };
}

/**
 * Project the Claude root as an inventory plus the ways it has drifted from
 * the repositories behind it.
 *
 * Watch-only, like sessions: read live on every request, cached nowhere, and
 * reachable by no verb but GET.
 *
 * @param {{claudeRoot: string, hudRoot?: string}} opts
 */
export function buildLoadout(opts) {
  const claudeRoot = opts.claudeRoot;
  const hudRoot = opts.hudRoot ? realpathOr(opts.hudRoot) : null;
  const { repos, slugs } = discoverRepos(claudeRoot, hudRoot);
  const ctx = { hudRoot, repos, pluginsDir: realpathOr(path.join(claudeRoot, "plugins")) };

  const skills = inventoryOf(path.join(claudeRoot, "skills"), ctx);
  const agents = inventoryOf(path.join(claudeRoot, "agents"), ctx);
  const drift = [];

  // 1. A link that points at nothing. The harness will not load it, and the
  //    name looks installed until someone follows it.
  for (const [kind, rows] of [
    ["skill", skills],
    ["agent", agents],
  ]) {
    for (const row of rows) {
      if (row.kind === "symlink" && !row.targetExists) {
        drift.push(
          driftFlag("broken-symlink", {
            kind,
            name: row.name,
            target: row.chain.length ? row.chain[row.chain.length - 1] : null,
          }),
        );
      }
    }
  }

  // 2 & 3. Compare each repository's skills against what the Claude root has
  //    under the same name: absent is unlinked, present-but-elsewhere is a
  //    collision — two definitions of one name, and only one of them loads.
  const installed = new Map(
    skills.map((row) => [row.name, realpathOr(path.join(claudeRoot, "skills", row.name))]),
  );
  const repoOut = [];
  for (const repo of repos) {
    const carried = repoSkills(repo);
    for (const skill of carried) {
      const target = installed.get(skill.name);
      if (target === undefined) {
        drift.push(driftFlag("unlinked-repo-skill", { kind: "skill", name: skill.name, repo: repo.repo }));
      } else if (target !== realpathOr(skill.path)) {
        drift.push(
          driftFlag("name-collision", {
            kind: "skill",
            name: skill.name,
            repo: repo.repo,
            installed: target,
            repoPath: skill.path,
          }),
        );
      }
    }
    const hasDotClaude = isDir(path.join(repo.path, ".claude"));
    repoOut.push({
      repo: repo.repo,
      path: repo.path,
      hasDotClaude,
      carries: hasDotClaude
        ? dotClaudeCarries(repo.path)
        : { skills: [], agents: [], settings: [] },
    });
  }

  // 4. A session directory whose project is gone — usually a slug carried over
  //    from an older machine or a deleted checkout.
  for (const s of slugs) {
    if (!s.exists) drift.push(driftFlag("stale-project-slug", { slug: s.slug, path: s.path }));
  }

  return {
    source: "loadout",
    stale: false,
    generated_at: new Date().toISOString(),
    root: claudeRoot,
    drift,
    inventory: { skills, agents },
    repos: repoOut,
  };
}

/**
 * Not configured is *on*: the loadout reads the local filesystem and needs no
 * endpoint, so the default root is enough to make the panel work out of the
 * box. `loadout = false` under `[sources]` is the off switch, and answers
 * 404 — the same panel-off contract `sessions` uses.
 */
function serveLoadout(res, root) {
  const cfg = loadConfig(root);
  const configured = cfg.sources ? cfg.sources.loadout : undefined;
  if (configured === false) {
    return sendJson(res, 404, {
      source: "loadout",
      error: `loadout is switched off in ${CONFIG_TOML}`,
    });
  }
  const source = configured && typeof configured === "object" ? configured : {};
  const claudeRoot = expandHome(
    typeof source.claude_root === "string" && source.claude_root !== ""
      ? source.claude_root
      : DEFAULT_CLAUDE_ROOT,
  );
  return sendJson(res, 200, buildLoadout({ claudeRoot, hudRoot: root }));
}

// ------------------------------------------------------------ reviews layer
//
// One row per review run. A run writes `state.json` into the content tree
// itself — under `raw/`, so the tree walker lists the file and never opens
// it — and the reviews card is the one reader that does: the `fs` kind in
// cards/kinds/fs.mjs walks, the `review-state` normaliser in
// cards/normalize/review-state.mjs decides what the page may see. Like
// sessions and loadout it is watch-only: read live on every request, cached
// nowhere, reachable by no verb but GET. Every "do" the panel offers is a
// link out (the PR, the posted review) or a link into the tree (the note).

/**
 * Every review run under `root`, sorted for the panel: the reviews card's
 * rows, read through the same `fs` kind and `review-state` normaliser the
 * card route uses, so there is one reading of a state file.
 *
 * @param {string} root
 * @param {{glob?: string, now?: number}} [opts]
 * @returns {{items: object[], scanned: number, truncated: boolean}}
 */
export function listReviews(root, opts = {}) {
  const glob = opts.glob ?? DEFAULT_REVIEWS_GLOB;
  const parsed = parseReviewsGlob(glob);
  if (parsed.error) throw new Error(`reviews glob: ${parsed.error}`);
  const card = { name: "reviews", kind: "fs", root, glob, shape: "review-state" };
  const { items, scanned, truncated } = collectRows(card, { now: opts.now ?? Date.now() });
  return { items, scanned, truncated };
}

// ------------------------------------------------------------------- cards
//
// `GET /api/card/<name>` serves any card the registry holds: the declared
// `[cards.*]`, or the ones synthesised from legacy `[sources.*]`. The registry
// is rebuilt from the config on every request, as every other route re-reads
// the config, so an edit to hud.toml is live on the next refresh. `/api/reviews`
// is the reviews card under its old envelope, kept for one release so
// bookmarks and tests keep working.

/** The registry for this request. */
function cardsOf(root) {
  return loadCards(loadConfig(root), { hudRoot: root, configFile: CONFIG_TOML });
}

function cardCtx(root, dyn, cards) {
  return { hudRoot: root, configFile: CONFIG_TOML, now: dyn.now, httpTimeoutMs: dyn.httpTimeoutMs, env: dyn.env, cards, sendJson };
}

/** `/api/cards`: every card the config declares, by name, and the panel order. */
function serveCardsList(res, root) {
  const { cards, layout } = cardsOf(root);
  return sendJson(res, 200, { cards: [...cards.keys()], layout });
}

/**
 * An old per-source route, served as its card under the old envelope. The
 * legacy name is both the card looked up and the envelope produced, so a
 * tree that has moved to `[cards.*]` keeps its bookmarks.
 */
function serveLegacy(res, root, url, dyn, name) {
  const { cards } = cardsOf(root);
  return serveCard(res, cardCtx(root, dyn, cards), getCard(cards, name), {
    name,
    legacy: name,
    scope: url.searchParams.get("scope"),
  });
}

/**
 * `/api/card/<name>`: one path segment, nothing after it. The name is read
 * off the parsed pathname, so `%2F` is already a slash here and is refused
 * like one; a name the registry would not accept is simply not in it.
 */
function cardNameOf(pathname) {
  if (!pathname.startsWith("/api/card/")) return null;
  const name = pathname.slice("/api/card/".length);
  return name !== "" && !name.includes("/") ? name : null;
}

function serveCardRoute(req, res, root, url, dyn, name) {
  const { cards } = cardsOf(root);
  return serveCard(res, cardCtx(root, dyn, cards), getCard(cards, name), {
    name,
    scope: url.searchParams.get("scope"),
    ifNoneMatch: req.headers["if-none-match"],
  });
}

// ------------------------------------------------------------------ events
//
// `GET /api/events` is a Server-Sent Events stream that says which card a
// change in the tree belongs to, so an open page refetches that card within a
// second instead of at its next poll. It carries names only — never rows —
// so the card route stays the one place a card is read, with its ETag, and a
// stream that drops costs nothing but latency: the page's polls go on.
//
// One `fs.watch` on HUD_ROOT, recursive, shared by every open stream, started
// with the first and closed with the last. Changes are gathered for a short
// window and then matched against every `fs` card whose root is HUD_ROOT or
// under it, by the walk's own glob rules; a card rooted elsewhere, and every
// `http` card, is polled only. The stream writes and never reads: no request
// body, no write to the tree, and nothing a client sends changes what it says.

/** How long changes are gathered before the cards they belong to are named. */
export const EVENTS_DEBOUNCE_MS = 250;
/** A comment line this often, so a proxy or the browser does not drop an idle stream. */
export const EVENTS_PING_MS = 25 * 1000;

/** The `fs` cards under the root, each with its root relative to the watched one. */
function watchedCards(root) {
  const out = [];
  for (const card of cardsOf(root).cards.values()) {
    if (card.error || card.kind !== "fs") continue;
    const rel = path.relative(root, card.root);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) out.push({ card, prefix: rel });
  }
  return out;
}

/** The cards a set of changed paths (relative to root, or null for "unknown") belong to. */
function cardsTouched(root, changed) {
  const names = [];
  for (const { card, prefix } of watchedCards(root)) {
    const hit = [...changed].some((rel) => {
      if (rel === null) return true;
      const under = prefix === "" ? rel : path.relative(prefix, rel);
      if (under === "" || under.startsWith("..") || path.isAbsolute(under)) return false;
      return fsCovers(card, under.split(path.sep).join("/"));
    });
    if (hit) names.push(card.name);
  }
  return names;
}

function eventFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * The streams and the one watcher behind them. `closeAll` ends every stream,
 * so closing the server does not wait on a page that never hangs up.
 */
function eventsHub(root, opts) {
  const clients = new Set();
  let watcher = null;
  let watchError = null;
  let pending = null;
  let timer = null;

  const flush = () => {
    const changed = pending;
    pending = null;
    timer = null;
    if (!changed || !clients.size) return;
    let names;
    try {
      names = cardsTouched(root, changed);
    } catch (err) {
      process.stderr.write(`hud: events: ${errText(err)}\n`);
      return;
    }
    for (const name of names) for (const res of clients) res.write(eventFrame("card", { name }));
  };

  const start = () => {
    watchError = null;
    try {
      watcher = fs.watch(root, { recursive: true, persistent: false }, (_type, filename) => {
        if (!pending) pending = new Set();
        pending.add(filename == null ? null : String(filename));
        if (!timer) timer = setTimeout(flush, opts.debounceMs);
      });
      watcher.on("error", (err) => {
        watchError = errText(err);
        stop();
      });
    } catch (err) {
      watcher = null;
      watchError = errText(err);
    }
  };

  const stop = () => {
    if (watcher) watcher.close();
    watcher = null;
    if (timer) clearTimeout(timer);
    timer = null;
    pending = null;
  };

  const drop = (res, ping) => {
    clearInterval(ping);
    clients.delete(res);
    if (!clients.size) stop();
  };

  return {
    serve(req, res) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      if (!watcher) start();
      clients.add(res);
      const ping = setInterval(() => res.write(": ping\n\n"), opts.pingMs);
      req.on("close", () => drop(res, ping));
      res.on("close", () => drop(res, ping));
      let cards = [];
      try {
        cards = watcher ? watchedCards(root).map((w) => w.card.name) : [];
      } catch (err) {
        watchError = errText(err);
      }
      const hello = { watching: watcher !== null, cards };
      if (watchError) hello.error = watchError;
      res.write(`retry: 5000\n${eventFrame("hello", hello)}`);
    },
    closeAll() {
      for (const res of clients) res.end();
      clients.clear();
      stop();
    },
  };
}

// ----------------------------------------------- reviews joined onto the board
//
// The board and the review runs are two lists keyed on the same pull request.
// Served apart, one PR appears twice with two answers to "who is waiting"; so
// when both sources are on, a board row carries its latest run under one key,
// `review`, and the runs panel keeps only what the board cannot show. The key
// (`cards/keys.mjs`) and the join (`cards/join.mjs`) are the card model's;
// what remains here is the legacy payload shape around them.

/**
 * The board payload with `review` on each row whose PR has a run: the join
 * the `/api/dyn/board` alias applies, as a library call. The payload keeps
 * whatever shape the upstream sent and a row with no run comes back as it
 * came — no `review` key, not a null one.
 *
 * @param {unknown} data the upstream board payload
 * @param {object[]} runs `listReviews().items`
 */
export function joinReviews(data, runs) {
  return joinPayload(data, runs, { key: "pr_url", latest: "started", into: "review", keyOf: boardRowKey, project: forJoin });
}

// -------------------------------------------------------------- deep links
//
// The path *is* the slug. There is no registry mapping pretty names onto
// files: `/n/playbooks/example-playbook` names `playbooks/example-playbook.md`
// because that is where the file lives. A note that moves takes its URL with
// it, and a note that is added needs no registration anywhere.
//
//   /n/<repo-relative entry path>    trailing `.md` optional
//   /s/<group>/<session-id>
//   /p/<project>                     one project's inventory (project.mjs)
//   /j, /j/<job>                     every job, and one job (jobs-status.mjs)
//
// All serve the app shell and nothing else. Which entry, which session, or
// neither is decided in the client against the tree it already fetched — so a
// well-formed link to something that has since been renamed lands in a working
// HUD showing "not found", never on a server error.

const DEEP_LINK_KINDS = { n: "entry", s: "session", p: "project", j: "job" };

/**
 * Parse a request target into a deep-link route.
 *
 * `target` is the *raw* request target with percent-encoding intact. Clients
 * that fold `..` away never reach the guard below, but one that spells it
 * `%2e%2e` must not slip past a check made before decoding — so every segment
 * is decoded first and then judged.
 *
 * Pure when `root` is omitted: it reports the path exactly as written. Given a
 * root it applies the one resolution rule — serve `<path>` if that file
 * exists, else `<path>.md` — so `/n/playbooks/example-playbook` finds the
 * markdown file without either side keeping a slug table.
 *
 * `kind:null` means "not a deep link, keep routing"; `kind:'invalid'` means
 * the caller must answer 400 with `reason`.
 *
 * @param {string} target
 * @param {{root?: string}} [opts]
 * @returns {{kind: 'entry'|'session'|'project'|'jobs'|'job'|'invalid'|null, path?: string,
 *            group?: string, id?: string, project?: string, job?: string, reason?: string}}
 */
export function resolveRoute(target, opts = {}) {
  const pathname = String(target ?? "").split(/[?#]/)[0];
  // The one route with nothing after its letter: every job.
  if (pathname === "/j" || pathname === "/j/") return { kind: "jobs" };
  const m = /^\/([nspj])\/(.*)$/.exec(pathname);
  if (!m) return { kind: null };
  const kind = DEEP_LINK_KINDS[m[1]];

  const segments = [];
  for (const seg of m[2].split("/")) {
    if (seg === "") return { kind: "invalid", reason: "empty path segment" };
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return { kind: "invalid", reason: "bad path encoding" };
    }
    if (decoded === "." || decoded === "..") {
      return { kind: "invalid", reason: "path escapes HUD_ROOT" };
    }
    // A separator that only appeared after decoding is a segment boundary the
    // split above never saw, so it is refused rather than re-split.
    if (/[/\\\0]/.test(decoded)) return { kind: "invalid", reason: "bad path segment" };
    segments.push(decoded);
  }

  if (kind === "project") {
    if (segments.length !== 1) return { kind: "invalid", reason: "expected /p/<project>" };
    return { kind: "project", project: segments[0] };
  }

  if (kind === "job") {
    if (segments.length !== 1) return { kind: "invalid", reason: "expected /j or /j/<job>" };
    return { kind: "job", job: segments[0] };
  }

  if (kind === "session") {
    if (segments.length !== 2) return { kind: "invalid", reason: "expected /s/<group>/<id>" };
    return { kind: "session", group: segments[0], id: segments[1] };
  }

  const rel = segments.join("/");
  if (opts.root === undefined) return { kind: "entry", path: rel };
  // Realpath containment, same as /api/md: segment checks stop `..`, this
  // stops a symlink inside the root from tunnelling out of it.
  if (resolveWithin(opts.root, rel) === null) {
    return { kind: "invalid", reason: "path escapes HUD_ROOT" };
  }
  return { kind: "entry", path: existingEntry(opts.root, rel) ?? rel };
}

/** `<rel>` if it is a file, else `<rel>.md` if that is, else null. */
function existingEntry(root, rel) {
  for (const candidate of [rel, `${rel}.md`]) {
    const abs = resolveWithin(root, candidate);
    if (abs === null) continue;
    try {
      if (fs.statSync(abs).isFile()) return candidate;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

// ------------------------------------------------------------ http server

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export function contentTypeFor(p) {
  return CONTENT_TYPES[path.extname(p).toLowerCase()] || "application/octet-stream";
}

function sendText(res, code, body, type = "text/plain; charset=utf-8", headers = {}) {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", ...headers });
  res.end(body);
}

function sendJson(res, code, obj, headers) {
  sendText(res, code, JSON.stringify(obj, null, 2), "application/json; charset=utf-8", headers);
}

function sendFile(res, abs, type) {
  let buf;
  try {
    buf = fs.readFileSync(abs);
  } catch {
    return sendText(res, 404, "not found\n");
  }
  res.writeHead(200, {
    "content-type": type,
    "content-length": buf.length,
    "cache-control": "no-store",
  });
  res.end(buf);
}

// ------------------------------------------------------------ tree cache
//
// Building the tree walks the whole HUD and parses every note; every page load
// asks for it, and its size grows with every review run's raw/ files. So it is
// built once and kept, with its serialized body and an ETag, until something
// under the root changes. A dedicated watcher marks it dirty; it runs for the
// server's life, unlike the events hub's, which runs only while a page holds a
// stream. If the watcher cannot start, the cache is bypassed and every request
// builds, which is exactly the old behavior.

/**
 * @param {string} root
 * @param {{maxAgeMs: number, now: () => number}} opts
 */
function treeCache(root, opts) {
  let cached = null; // { body, etag, at }
  let dirty = true;
  let watcher = null;
  try {
    watcher = fs.watch(root, { recursive: true, persistent: false }, (_type, filename) => {
      // Ignore what the walk ignores. The server writes its own snapshots and
      // log under .generated/, and counting those would throw the cache away
      // on every digest refresh. An unnamed event (null) is a change.
      if (filename != null && String(filename).split(path.sep).some((seg) => seg.startsWith(".") || SKIP_NAMES.has(seg))) return;
      dirty = true;
    });
    watcher.on("error", () => {
      if (watcher) watcher.close();
      watcher = null;
      dirty = true;
    });
  } catch {
    watcher = null;
  }
  return {
    get() {
      const stale = !cached || dirty || !watcher || opts.now() - cached.at > opts.maxAgeMs;
      if (stale) {
        // Cleared before the build, so a change that lands mid-walk marks the
        // result dirty again rather than being lost.
        dirty = false;
        const body = JSON.stringify(buildTree(root), null, 2);
        cached = { body, etag: `"${createHash("sha1").update(body).digest("base64url")}"`, at: opts.now() };
      }
      return cached;
    },
    close() {
      if (watcher) watcher.close();
      watcher = null;
    },
  };
}

function serveTree(req, res, tree) {
  const { body, etag } = tree.get();
  // no-cache, not no-store: the browser keeps the body and revalidates, so an
  // unchanged tree costs a 304 instead of the whole listing.
  const headers = { etag, "cache-control": "no-cache" };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  return sendText(res, 200, body, "application/json; charset=utf-8", headers);
}

/**
 * @param {{root?: string, uiDir?: string, env?: object, httpTimeoutMs?: number,
 *          cmdTimeoutMs?: number}} [opts]
 * @returns {import('node:http').Server & {hudRefreshPeers: () => Promise<object>}}
 */
export function createServer(opts = {}) {
  const root = opts.root || defaultRoot();
  const uiDir = opts.uiDir || path.join(path.dirname(fileURLToPath(import.meta.url)), "ui");
  const dyn = {
    env: opts.env || process.env,
    httpTimeoutMs: opts.httpTimeoutMs || LIMITS.httpTimeoutMs,
    cmdTimeoutMs: opts.cmdTimeoutMs || LIMITS.cmdTimeoutMs,
    // Whether the peers snapshot on disk was produced by a *successful*
    // refresh in this process. Until one lands, the panel is honest about
    // showing a snapshot.
    peersFresh: false,
    inFlight: null,
    // The clock the cards read `elapsed_s` against. A test seam: two routes
    // serving one tree must agree to the second, which they cannot when each
    // reads `Date.now()` a few milliseconds apart.
    now: opts.now || Date.now,
    events: eventsHub(root, {
      debounceMs: opts.eventsDebounceMs || EVENTS_DEBOUNCE_MS,
      pingMs: opts.eventsPingMs || EVENTS_PING_MS,
    }),
    tree: treeCache(root, { maxAgeMs: opts.treeMaxAgeMs ?? LIMITS.treeMaxAgeMs, now: opts.now || Date.now }),
    sourceRefreshMs: opts.sourceRefreshMs ?? LIMITS.sourceRefreshMs,
    // Per command source: the background refresh in flight, and the last
    // refresh's error (null when it succeeded), which is what `stale` reports.
    sources: new Map(),
  };

  const refresh = () => {
    // Collapse concurrent refreshes: the ⟳ button must not fan out into N
    // parallel `gh` storms.
    if (!dyn.inFlight) {
      dyn.inFlight = refreshPeers(root, dyn)
        .then((result) => {
          // Freshness tracks whether a new snapshot landed, not whether every
          // handle succeeded: a partial refresh is fresh data with a reported
          // per-peer error, and only an all-failed refresh leaves stale bytes.
          dyn.peersFresh = result.wrote;
          return result;
        })
        .catch((err) => ({ ok: false, wrote: false, snapshot: null, errors: [{ error: errText(err) }] }))
        .finally(() => {
          dyn.inFlight = null;
        });
    }
    return dyn.inFlight;
  };

  const server = http.createServer((req, res) => {
    let done;
    try {
      done = handle(req, res, root, uiDir, dyn, refresh);
    } catch (err) {
      return fail(res, err);
    }
    // Dynamic routes are async; an upstream that hangs up mid-flight must
    // still land as a JSON error, never an unhandled rejection.
    if (done && typeof done.catch === "function") done.catch((err) => fail(res, err));
  });

  server.hudRefreshPeers = refresh;
  // Build the tree once the server is up, so the first page after a restart
  // does not pay for a cold walk of the whole HUD (seconds on a large tree).
  server.on("listening", () =>
    setImmediate(() => {
      try {
        dyn.tree.get();
      } catch (err) {
        process.stderr.write(`hud: tree prewarm: ${errText(err)}\n`);
      }
    }),
  );
  // An open event stream never ends on its own, and `close` waits for every
  // open response; so the streams are ended first, or stopping the HUD with a
  // page open would hang.
  const close = server.close.bind(server);
  server.close = (cb) => {
    dyn.events.closeAll();
    dyn.tree.close();
    return close(cb);
  };
  return server;
}

/** A bad note, or a source misbehaving, must never take the HUD down. */
function fail(res, err) {
  process.stderr.write(`hud: request failed: ${errText(err)}\n`);
  if (res.headersSent) return res.end();
  sendJson(res, 500, { error: errText(err) });
}

function handle(req, res, root, uiDir, dyn, refresh) {
  let url;
  try {
    url = new URL(req.url, "http://127.0.0.1");
  } catch {
    return sendText(res, 400, "bad request\n");
  }
  const pathname = url.pathname;

  if (req.method === "POST") {
    req.resume(); // drain: nothing here reads a request body
    if (pathname === "/api/refresh/peers") return serveRefreshPeers(res, root, dyn, refresh);
    return sendText(res, 405, "method not allowed\n");
  }
  if (req.method !== "GET" && req.method !== "HEAD") return sendText(res, 405, "method not allowed\n");
  // GET only: a HEAD of a stream that never ends has no headers worth
  // answering, and it would start the watcher for nothing.
  if (pathname === "/api/events") {
    if (req.method !== "GET") return sendText(res, 405, "method not allowed\n");
    return dyn.events.serve(req, res);
  }

  if (pathname === "/api/tree") return serveTree(req, res, dyn.tree);
  if (pathname === "/api/md") return serveMarkdown(res, root, url.searchParams.get("path"));
  // The parsed config. The UI needs `ticket_url_template` and used to read the
  // config's raw bytes through /api/md, which only worked while the file was
  // JSON; the browser has no TOML parser and must not grow a second copy of
  // this one. Exposes nothing new — /api/md still serves the file verbatim.
  if (pathname === "/api/config") return sendJson(res, 200, servedConfig(loadConfig(root)));
  // The board is the `board` card under its old envelope: `source`, `stale`,
  // `cached_at`, `data` as the upstream sent it plus `review` on joined rows.
  if (pathname === "/api/dyn/board") return serveLegacy(res, root, url, dyn, "board");
  if (pathname === "/api/dyn/digest") return serveDigest(res, root, dyn);
  if (pathname === "/api/dyn/peers") return servePeers(res, root, dyn);
  // Sessions is read-only by construction: this is its only route, and the
  // POST arm above has no sessions case, so every mutating verb lands on 405.
  if (pathname === "/api/sessions") return serveSessions(res, root, url, dyn);
  // Same watch-only shape as sessions: one GET route, no POST case above, so
  // every mutating verb lands on the 405 arm.
  if (pathname === "/api/loadout") return serveLoadout(res, root);
  // Cards read and nothing else: one GET route per card, no POST case above,
  // so every mutating verb lands on the 405 arm. `/api/reviews` is the
  // reviews card under its old envelope.
  if (pathname === "/api/cards") return serveCardsList(res, root);
  if (pathname === "/api/page") return servePage(res, root, url.searchParams.get("path"));
  if (pathname === "/api/project") return serveProject(res, root, url.searchParams.get("name"));
  if (pathname === "/api/projects") return sendJson(res, 200, { projects: projectSummaries(root) });
  if (pathname === "/api/job") return sendJson(res, 200, { ...jobSummary(root), sidebar_cards: duplicateCards(root) });
  if (pathname.startsWith("/api/job/")) return serveJob(res, root, pathname.slice("/api/job/".length));
  const cardName = cardNameOf(pathname);
  if (cardName !== null) return serveCardRoute(req, res, root, url, dyn, cardName);
  if (pathname === "/api/reviews") return serveLegacy(res, root, url, dyn, "reviews");
  // Matched against the raw target rather than `url.pathname`: the URL parser
  // folds `..` away, and a traversal attempt must be refused outright rather
  // than quietly rewritten into whichever route it normalises to.
  const deep = resolveRoute(req.url, { root });
  if (deep.kind === "invalid") return sendText(res, 400, `${deep.reason}\n`);
  if (deep.kind !== null) return serveStatic(res, uiDir, "index.html");
  if (pathname === "/" || pathname === "/index.html") return serveStatic(res, uiDir, "index.html");
  if (pathname.startsWith("/ui/")) return serveStatic(res, uiDir, pathname.slice("/ui/".length));
  return sendText(res, 404, "not found\n");
}

/**
 * The one degradation ladder every proxied source walks: live ⇒ snapshot
 * (`stale:true`) ⇒ 503 with a JSON body. `data` carries the upstream payload
 * verbatim; `stale` and `cached_at` are the envelope, so the client can tell
 * "now" from "as of" without the server reinterpreting anyone's schema.
 *
 * The board walked this ladder too, until it became a card: the `http` kind
 * is this ladder with the snapshot under `.generated/cards/`.
 */
async function serveSource(res, root, name, source, produce, dyn) {
  if (!source) {
    // Not configured ⇒ the source does not exist ⇒ the panel does not exist.
    // Deliberately not served from a snapshot: `sources` is the switchboard.
    return sendJson(res, 503, { source: name, error: `${name} is not configured in ${CONFIG_TOML}` });
  }
  // `at` is when this process last refreshed the source, on its own clock;
  // null until the first refresh, so a fresh start refreshes once behind the
  // snapshot it serves.
  const state = dyn.sources.get(name) ?? { inFlight: null, error: null, at: null };
  dyn.sources.set(name, state);
  const run = () => {
    if (!state.inFlight) {
      state.inFlight = Promise.resolve()
        .then(produce)
        .then((data) => {
          state.error = null;
          state.at = dyn.now();
          return { cached_at: writeSnapshot(root, name, data).cached_at, data };
        })
        .catch((err) => {
          state.error = errText(err);
          throw err;
        })
        .finally(() => {
          state.inFlight = null;
        });
    }
    return state.inFlight;
  };

  // Stale-while-revalidate: with a snapshot on disk, answer from it now and
  // refresh behind the response once it has aged past sourceRefreshMs. The
  // command can take seconds on a cold start; the panel should not.
  const snap = dyn.sourceRefreshMs > 0 ? readSnapshot(root, name) : null;
  if (snap) {
    if (state.at === null || dyn.now() - state.at >= dyn.sourceRefreshMs) run().catch(() => {});
    const body = { source: name, stale: state.error !== null, cached_at: snap.cached_at, data: snap.data };
    if (state.error !== null) body.error = state.error;
    return sendJson(res, 200, body);
  }

  try {
    const { cached_at, data } = await run();
    return sendJson(res, 200, { source: name, stale: false, cached_at, data });
  } catch (err) {
    const old = readSnapshot(root, name);
    if (old) {
      return sendJson(res, 200, {
        source: name,
        stale: true,
        cached_at: old.cached_at,
        data: old.data,
        error: errText(err),
      });
    }
    return sendJson(res, 503, { source: name, stale: true, cached_at: null, error: errText(err) });
  }
}

function serveDigest(res, root, dyn) {
  const source = sourceOf(loadConfig(root), "digest");
  const cmd = source && typeof source.cmd === "string" ? source.cmd : null;
  return serveSource(
    res,
    root,
    "digest",
    cmd ? source : null,
    () => fetchDigest(cmd, { env: dyn.env, timeout: dyn.cmdTimeoutMs }),
    dyn,
  );
}

/**
 * Peers is snapshot-only by design: the read path never shells out, so opening
 * the HUD cannot stall on `gh`. Refresh happens at start and on the ⟳ button.
 */
function servePeers(res, root, dyn) {
  const snap = readPeersSnapshot(root);
  if (!snap) {
    return sendJson(res, 503, {
      source: "peers",
      stale: true,
      cached_at: null,
      error: "no peers snapshot yet",
    });
  }
  return sendJson(res, 200, {
    source: "peers",
    stale: !dyn.peersFresh,
    cached_at: snap.generated_at,
    data: snap,
  });
}

async function serveRefreshPeers(res, root, dyn, refresh) {
  const result = await refresh();
  const snap = readPeersSnapshot(root);
  if (!snap) {
    return sendJson(res, 503, {
      source: "peers",
      stale: true,
      cached_at: null,
      error: result.errors.length ? result.errors[0].error : "no peers snapshot yet",
      errors: result.errors,
    });
  }
  return sendJson(res, 200, {
    source: "peers",
    stale: !dyn.peersFresh,
    cached_at: snap.generated_at,
    refreshed: result.wrote,
    errors: result.errors,
    data: snap,
  });
}

function serveMarkdown(res, root, rel) {
  // `rel` arrives already percent-decoded by URLSearchParams; decoding again
  // would corrupt a filename containing a literal `%`.
  if (rel === null || rel === "") return sendText(res, 400, "missing ?path\n");
  if (rel.includes("\0")) return sendText(res, 400, "bad path\n");

  // A board's page is rendered from its JSON on every read, writable store
  // first, the same order /api/tree uses.
  const board = boardPaths(rel);
  if (board && rel === board.md) {
    for (const store of storeChain(root)) {
      const json = resolveWithin(store.path, board.json);
      if (json !== null && isFile(json)) return sendText(res, 200, boardPage(json));
    }
  }

  // Resolved per store, writable first, so the bytes served match the entry
  // /api/tree advertised. Containment is re-checked against each root rather
  // than once against the writable one: a read store lives outside HUD_ROOT,
  // so a single check would reject every mounted entry.
  let abs = null;
  let escaped = false;
  for (const store of storeChain(root)) {
    const candidate = resolveWithin(store.path, rel);
    if (candidate === null) {
      escaped = true;
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch {
      continue;
    }
    if (!stat.isFile()) return sendText(res, 400, "not a file\n");
    abs = candidate;
    break;
  }
  if (abs === null) {
    // An escape attempt is a client error; a path no store holds is a miss.
    return escaped
      ? sendText(res, 400, "path escapes its store\n")
      : sendText(res, 404, "not found\n");
  }

  // Exact bytes; the client decides how to render them.
  sendFile(res, abs, "text/plain; charset=utf-8");
}

/**
 * A generated page from the tree, by path — served only while a `pages` card's
 * glob names it, so the cards config is this route's allow-list and the route
 * cannot be pointed at an arbitrary file.
 *
 * The page is sandboxed: `Content-Security-Policy: sandbox allow-scripts`
 * gives it an opaque origin, so its own scripts run (a tracker draws itself)
 * but it cannot read the HUD's API or anything else on this origin.
 */
/**
 * `/api/project?name=<p>`: one project's inventory, the same document `hud
 * project <p> --json` prints. Read-only, and it never shells out: PR state
 * comes from the last `hud tidy`. A name that is not a project is a 404.
 */
function serveProject(res, root, name) {
  try {
    return sendJson(res, 200, projectInventory(root, String(name ?? "")));
  } catch (err) {
    if (err.code === "ENOPROJECT") return sendJson(res, 404, { error: err.message });
    throw err;
  }
}

/**
 * `/api/job/<name>`: one job, and for a loop its items, the document `hud job
 * status` is built from. Read-only; the server asks no service manager, so
 * the unit's state is the CLI's to add. An unknown name is a 404.
 */
function serveJob(res, root, name) {
  const doc = /^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ? jobDetail(root, name) : null;
  if (!doc) return sendJson(res, 404, { error: `no job ${name}` });
  return sendJson(res, 200, { ...doc, sidebar_cards: duplicateCards(root) });
}

/**
 * The cards a job page would repeat: a loop card lists the same items, and a
 * review-runs card the same runs the page joins on. The page hides them while
 * it is open, so one item is not shown twice side by side.
 */
function duplicateCards(root) {
  const { cards } = cardsOf(root);
  return [...cards.values()].filter((c) => !c.error && (c.shape === "loop" || c.shape === "review-state")).map((c) => c.name);
}

function servePage(res, root, rel) {
  // `rel` arrives already percent-decoded by URLSearchParams.
  if (rel === null || rel === "") return sendText(res, 400, "missing ?path\n");
  if (rel.includes("\0") || !/\.html?$/i.test(rel)) return sendText(res, 400, "bad path\n");
  for (const card of cardsOf(root).cards.values()) {
    if (card.error || card.shape !== "pages" || card.kind !== "fs") continue;
    const parsed = parseReviewsGlob(card.glob);
    if (parsed.error || !matchGlob(parsed.segments, rel)) continue;
    const abs = resolveWithin(card.root, rel);
    if (abs === null) return sendText(res, 400, "path escapes its root\n");
    let buf;
    try {
      if (!fs.statSync(abs).isFile()) return sendText(res, 400, "not a file\n");
      buf = fs.readFileSync(abs);
    } catch {
      return sendText(res, 404, "not found\n");
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": buf.length,
      "cache-control": "no-store",
      "content-security-policy": "sandbox allow-scripts",
      "x-content-type-options": "nosniff",
    });
    return res.end(buf);
  }
  // No pages card names it: as far as this route is concerned it does not exist.
  return sendText(res, 404, "not found\n");
}

function serveStatic(res, uiDir, rel) {
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return sendText(res, 400, "bad path encoding\n");
  }
  const abs = resolveWithin(uiDir, decoded);
  if (abs === null) return sendText(res, 400, "path escapes ui dir\n");
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return sendText(res, 404, "not found\n");
  }
  if (!stat.isFile()) return sendText(res, 404, "not found\n");
  sendFile(res, abs, contentTypeFor(abs));
}

// ------------------------------------------------------------------- main

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  const root = defaultRoot();
  const port = Number(process.env.HUD_PORT || DEFAULT_PORT);
  // Once, at startup, and only here: the routes reload the config per request,
  // so warning from `loadConfig` would reprint every unreadable line on every
  // panel refresh. A line the parser skipped is still worth saying out loud —
  // the config is hand-edited, and silence would read as "accepted".
  const cfg = loadConfigDetail(root);
  for (const warn of cfg.warns) {
    process.stderr.write(`hud: ${configWarnLine(cfg, warn)}\n`);
  }
  // The card registry's complaints belong here for the same reason: a stanza
  // it refused is served as a 503 per request, and a spelling it tolerated
  // is served without comment, so startup is the one time either is said.
  const registry = loadCards(cfg.data, { hudRoot: root, configFile: CONFIG_TOML });
  for (const line of [...registry.errors, ...registry.warnings]) {
    process.stderr.write(`hud: ${line}\n`);
  }
  const server = createServer({ root });
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`hud: ${root}\nhud: http://127.0.0.1:${port}/\n`);
    // Peers refresh runs after listen and off the request path: a missing or
    // slow `gh` delays the panel, never the HUD.
    server.hudRefreshPeers().then(
      (r) => process.stdout.write(`hud: peers ${r.wrote ? "refreshed" : "unchanged"}\n`),
      () => {},
    );
  });
  server.on("error", (err) => {
    process.stderr.write(`hud: ${err.message}\n`);
    process.exit(1);
  });
}
