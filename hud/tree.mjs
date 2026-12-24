// tree.mjs: the content tree, for everything that reads it.
//
// Where the tree is (defaultRoot), what its config says (hud.toml, with
// hud.local.toml laid over it), and what is in it: frontmatter, entries,
// sections, the read-only stores mounted beside the writable one, and the
// snapshots under .generated/. The server serves what this reads. The CLIs,
// jobs, loops and mail read it directly.
//
// All of it lived in server.mjs and was moved here line for line, so that
// reading a config value does not mean loading an HTTP server and everything
// that server shows. This module is below every tool: nothing it imports leads
// back to it or to the server, and test/imports.test.mjs keeps it that way.
//
// server.mjs still exports these names, for what loads that one module by
// path: the `hud` script's probes, the review skill's store lookup, and the
// tests.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { boardContext, readProjectBoards, renderBoardMarkdown, validateBoard } from "./boards-format.mjs";
import { SKIP_NAMES, expandHome } from "./cards/kinds/fs.mjs";
import { legacySnapshotFile, readSnapshotFile, writeSnapshotFile } from "./cards/kinds/http.mjs";
import { errText } from "./errtext.mjs";
import { SECTIONS as KNOWN_SECTIONS, SECTION_ABOUT } from "./hud-contract.mjs";
import { remoteCacheDir, remoteConfig } from "./remote/config.mjs";

// ---------------------------------------------------------------- config

export const DEFAULT_PORT = 4870;

export function defaultRoot() {
  return process.env.HUD_ROOT || path.join(os.homedir(), "hud");
}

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

// ------------------------------------------------------------- config load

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

// -------------------------------------------------------------- .generated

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

// ----------------------------------------------------------------- helpers

function realpathOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// Small helpers the server's own routes still call. Exported for server.mjs
// alone: nothing else should need them.
export { asArray, isFile, realpathOr, single };
