#!/usr/bin/env node
// review-queue.mjs write|print [--root <HUD_ROOT>] [--project reviews]
//                  [--loop reviews] [--hud-url http://127.0.0.1:4870]
//                  [--pr-snapshot <file>] [--pr-snapshot-max-age <minutes>]
//
// The review-queue board: one row per pull request that wants the operator
// today (asked for, queued, running, waiting on the operator's OK, or posted
// today), from the review loop's rows, the review runs' state.json files and
// the asks ledger (projects/<project>/asks.jsonl). Node builtins only.
//
//   write  writes projects/<project>/boards/review-queue.json atomically,
//          refusing a board that fails the shape check, so a bad run leaves
//          the last good board standing. Run `hud board render
//          <project>/review-queue` after it for the full schema check, the
//          page and a history snapshot.
//   print  prints the board to stdout, for a HUD `command` job with
//          `board = "<project>/review-queue"`, which validates and writes it.
//
// A review the operator posted by hand counts as posted: the posted check is
// posted-at-head.mjs's, the one every reader of run state uses.
//
// With --pr-snapshot (or REVIEW_PR_SNAPSHOT) naming the reviews loop's
// loops/<loop>/prs-snapshot.json, a snapshot younger than
// --pr-snapshot-max-age minutes (REVIEW_PR_SNAPSHOT_MAX_AGE, default 10)
// answers for the pull requests it holds, and GitHub is asked only about the
// rest. The file is read as data; nothing is imported from the HUD. Stale,
// broken or unnamed: every pull request is read live, as before.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { postedAtHead } from "./posted-at-head.mjs";
import { operatorLogin } from "./viewer.mjs";

export const STAGES = Object.freeze(["needs your OK", "approve when green", "running", "queued", "held on you", "posted today"]);
const QUEUED = new Set(["queued", "requested", "new", "settling"]);

/**
 * The board, from inputs gathered elsewhere, so it can be built from fixtures.
 * @param {object} i
 * @param {Array<object>} i.asks       asks ledger lines ({pr, who, where, why})
 * @param {Array<object>} i.loopRows   `hud loop status --rows` rows ({id, loop, status, reason, title})
 * @param {Array<object>} i.requests   requests.jsonl lines ({ref|pr})
 * @param {Map<string, {s: object, page: string}>} i.runs  newest review run per `owner/repo#N`
 * @param {Map<string, object>} i.live  live pull request per id ({state, headRefOid, reviews: {nodes}})
 * @param {string|null} i.viewer        the operator's login
 * @param {Array<{source: string, why: string}>} i.degraded  inputs gather could not read
 *   (DEGRADED_SOURCES); their sources lose their freshness claim and a note says what is missing
 * @param {Date} i.now
 */
export function build({ asks = [], loopRows = [], requests = [], loop = "reviews", runs = new Map(), live = new Map(), viewer = null, degraded = [], now = new Date(), project = "reviews", hudUrl = "http://127.0.0.1:4870" }) {
  const failed = new Set(degraded.map((d) => d.source));
  const liveRead = !failed.has("gh-live");
  const today = now.toISOString().slice(0, 10);
  const askBy = new Map();
  for (const a of asks) if (a?.pr) askBy.set(a.pr, a);
  const byPr = new Map();
  for (const r of loopRows) {
    if (!r?.id) continue;
    byPr.set(r.id, [...(byPr.get(r.id) ?? []), r]);
  }
  // Requests not yet planned show up only in requests.jsonl.
  for (const q of requests) {
    const ref = q?.ref ?? q?.pr;
    if (ref && !byPr.has(ref)) byPr.set(ref, [{ loop, id: ref, status: "requested" }]);
  }

  const ids = new Set([...askBy.keys(), ...byPr.keys()]);
  for (const [id, { s }] of runs) {
    if (s.phase === "rendered" && !s.posted) ids.add(id);
    if (s.posted?.at?.startsWith(today)) ids.add(id);
  }

  const rows = [];
  for (const id of ids) {
    const pr = live.get(id);
    // Unknown is its own state: a pull request GitHub did not answer for may
    // be merged, so it is shown, marked, and never read as open.
    const state = !pr ? "unknown" : pr.state === "OPEN" ? "open" : "closed";
    if (state === "closed") continue;
    const loops = byPr.get(id) ?? [];
    const run = runs.get(id);
    const s = run?.s;
    const ask = askBy.get(id);
    const running = loops.find((r) => r.status === "running");
    const queued = loops.find((r) => QUEUED.has(r.status) || r.picked);
    const heldOnYou = loops.find((r) => r.status === "held" && /waiting on you\b|not posted\b/.test(r.reason ?? ""));
    // The operator's own review at the current head, however it was posted.
    const mine = pr && viewer ? postedAtHead(pr.reviews?.nodes ?? [], viewer, pr.headRefOid) : null;
    let stage = null;
    if (s?.posted?.at?.startsWith(today)) stage = "posted today";
    else if (mine && s?.verdict === "APPROVE" && mine.state === "COMMENTED" && s.head === pr.headRefOid) stage = "approve when green";
    else if (mine && mine.at?.startsWith(today)) stage = "posted today";
    else if (mine) stage = null;
    else if (running) stage = "running";
    else if (s?.phase === "rendered" && s.verdict && s.verdict !== "PRELIMINARY" && !s.posted && pr && pr.headRefOid === s.head) stage = "needs your OK";
    else if (queued || (ask && !s?.posted)) stage = "queued";
    else if (heldOnYou) stage = "held on you";
    if (!stage) continue;
    const [repo, num] = id.split("#");
    const lr = running ?? queued ?? heldOnYou ?? loops[0];
    const posted = s?.posted ? " (posted)" : mine ? ` (you posted ${mine.state.toLowerCase().replace("_", " ")})` : "";
    const verdictUrl = [s?.posted?.url, mine?.url, run ? `${hudUrl}/n/${run.page}` : null].find(isHttpUrl);
    const row = {
      id: id.replace("#", "/"),
      label: String(s?.title ?? lr?.title ?? id).slice(0, 90),
      status: state === "unknown" ? `${stage} (PR state unknown)` : stage,
      url: `https://github.com/${repo}/pull/${num}`,
      cells: {
        stage: { value: stage, chip: stage.split(" ")[0] },
        asked: ask ? { value: `${ask.who}${ask.why ? `: ${ask.why}` : ""}`, source: `asks.jsonl (${ask.where})` } : { value: null },
        loop: lr ? { value: `${lr.loop}: ${lr.status}${lr.reason ? ` (${lr.reason})` : ""}`.slice(0, 140), source: `hud loop status ${lr.loop}` } : { value: null },
        verdict: s?.verdict ? { value: `${s.verdict}${posted}`, source: `${run.page}.md`, ...(verdictUrl ? { url: verdictUrl } : {}) } : { value: null },
      },
    };
    const sub = [
      ask ? `asked by ${ask.who} in ${ask.where}` : lr?.loop ? `found by the ${lr.loop} loop` : null,
      state === "unknown" ? (liveRead ? "GitHub returned no state for it" : "GitHub was not read") : null,
    ].filter(Boolean).join("; ");
    if (sub) row.sub = sub;
    rows.push(row);
  }
  const stageOf = (r) => r.cells.stage.value;
  rows.sort((a, b) => STAGES.indexOf(stageOf(a)) - STAGES.indexOf(stageOf(b)) || a.id.localeCompare(b.id));

  const counts = STAGES.map((st) => `${rows.filter((r) => stageOf(r) === st).length} ${st}`).join(" · ");
  // A source that could not be read keeps its row in the table, says so, and
  // loses its `at`: the board must not claim a fresh read it did not make.
  const sources = [
    { kind: "hud-loop", ref: "hud loop status --rows", at: now.toISOString() },
    { kind: "fs", ref: "projects/*/prs/PR-*/raw/state.json" },
    { kind: "fs", ref: `projects/${project}/asks.jsonl` },
    { kind: "gh", ref: "pull request state, head and the operator's reviews (GraphQL)" },
  ];
  const relabel = (i, why) => {
    const { at, ...rest } = sources[i];
    sources[i] = { ...rest, ref: `${rest.ref}: ${why}` };
  };
  if (failed.has("hud-loop")) relabel(0, "not read");
  if (failed.has("asks")) relabel(2, "partly read");
  if (failed.has("gh-live") || failed.has("gh-viewer")) relabel(3, failed.has("gh-live") ? "not read" : "your login not read");
  const notes = [{ title: "Today", items: [counts, "Nothing posts without your OK; a verdict link opens the review page."] }];
  if (degraded.length) notes.unshift({ title: "Incomplete", items: degraded.map((d) => `${DEGRADED_SOURCES[d.source] ?? d.source}: ${d.why}`) });
  return {
    schema: "hud.board/1",
    title: "Review queue",
    generated: now.toISOString(),
    tags: ["reviews"],
    layout: "TD",
    group_by: "stage",
    sources,
    columns: [
      { id: "stage", label: "Stage" },
      { id: "asked", label: "Asked by" },
      { id: "loop", label: "Loop" },
      { id: "verdict", label: "Verdict" },
    ],
    rows,
    notes,
  };
}

/** What each degradation gather can report means for the board. */
export const DEGRADED_SOURCES = Object.freeze({
  "hud-loop": "The review loop was not read, so running, queued and held reviews are missing",
  "gh-live": "GitHub was not read, so merged or closed pull requests may still be listed (marked PR state unknown)",
  "gh-viewer": "Your GitHub login was not read, so a review you posted by hand may show as still waiting",
  asks: "Some lines of the asks ledger could not be read and were skipped",
  requests: "Some lines of the review requests could not be read and were skipped",
});

function isHttpUrl(v) {
  if (typeof v !== "string") return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

// The same instant check as the HUD's validateBoard: Date.parse alone accepts
// "1/2/2026" and "2026-01-02 (anything)", and `generated` names a file.
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * The shape the HUD needs before it will draw a board, checked with builtins
 * only (the full schema check is `hud board render`). Returns the errors.
 */
export function checkBoard(doc) {
  const errors = [];
  const isStr = (v) => typeof v === "string" && v.length > 0;
  if (doc?.schema !== "hud.board/1") errors.push("schema must be hud.board/1");
  if (!isStr(doc?.title)) errors.push("title must be a non-empty string");
  if (!isStr(doc?.generated) || !ISO_TIME_RE.test(doc.generated) || Number.isNaN(Date.parse(doc.generated))) errors.push("generated must be an ISO-8601 time");
  const cols = Array.isArray(doc?.columns) ? doc.columns.map((c) => c?.id) : null;
  if (!cols || cols.some((c) => !isStr(c)) || new Set(cols).size !== cols.length) errors.push("columns must be objects with unique string ids");
  // An empty list is valid, here and in the HUD: nothing waiting is a true state.
  if (!Array.isArray(doc?.rows)) errors.push("rows must be an array");
  const seen = new Set();
  for (const [n, r] of (Array.isArray(doc?.rows) ? doc.rows : []).entries()) {
    if (!isStr(r?.id)) errors.push(`rows[${n}].id must be a non-empty string`);
    else if (seen.has(r.id)) errors.push(`rows[${n}].id ${r.id} repeats`);
    else seen.add(r.id);
    if (!isStr(r?.label)) errors.push(`rows[${n}].label must be a non-empty string`);
    if (r?.status !== undefined && !isStr(r.status)) errors.push(`rows[${n}].status must be a string`);
    if (r?.url !== undefined && !isHttpUrl(r.url)) errors.push(`rows[${n}].url must be an http(s) URL`);
    for (const [k, c] of Object.entries(r?.cells ?? {})) {
      if (cols && !cols.includes(k)) errors.push(`rows[${n}].cells.${k} names no column`);
      for (const [f, v] of Object.entries(c ?? {})) if (v === undefined) errors.push(`rows[${n}].cells.${k}.${f} is undefined`);
      if (c?.url !== undefined && !isHttpUrl(c.url)) errors.push(`rows[${n}].cells.${k}.url must be an http(s) URL`);
    }
  }
  return errors;
}

/** Writes the board atomically, or throws and leaves the old one standing. */
export function writeBoardFile(root, project, doc) {
  const errors = checkBoard(doc);
  if (errors.length) throw new Error(`not writing an invalid board:\n  ${errors.join("\n  ")}`);
  const out = path.join(root, "projects", project, "boards", "review-queue.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, out);
  return out;
}

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
/**
 * A JSONL file's parsed lines and how many could not be parsed. A missing file
 * is empty, not bad: the ledger need not exist yet.
 */
export const readJsonl = (p) => {
  let text;
  try {
    text = fs.readFileSync(p, "utf8");
  } catch {
    return { lines: [], bad: 0 };
  }
  let bad = 0;
  const lines = text.split("\n").filter((l) => l.trim()).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      bad++;
      return [];
    }
  });
  return { lines, bad };
};

/** The newest review run per pull request, from every project's prs/. */
export function readRuns(root) {
  const runs = new Map();
  let projects = [];
  try {
    projects = fs.readdirSync(path.join(root, "projects"));
  } catch {
    return runs;
  }
  for (const p of projects) {
    const prs = path.join(root, "projects", p, "prs");
    let dirs = [];
    try {
      dirs = fs.readdirSync(prs);
    } catch {
      continue;
    }
    for (const d of dirs) {
      const s = readJson(path.join(prs, d, "raw", "state.json"));
      if (!s?.repo || !s?.pr) continue;
      const id = `${s.repo}#${s.pr}`;
      const prev = runs.get(id);
      if (!prev || String(s.started) > String(prev.s.started)) runs.set(id, { s, page: `projects/${p}/prs/${d}/review` });
    }
  }
  return runs;
}

const run = (cmd, args, env) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"], env });

/**
 * Live state of the candidate pull requests, 50 per GraphQL call. `errors`
 * holds one line per call that failed; its pull requests are left out of
 * `live`, so build() sees their state as unknown.
 */
export function fetchLive(ids, { runCmd = run } = {}) {
  const live = new Map();
  const errors = [];
  const list = [...ids];
  const parts = list.map((id, i) => {
    const [repo, num] = id.split("#");
    const [owner, name] = repo.split("/");
    return `p${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${Number(num)}) { state headRefOid reviews(last: 30) { nodes { author { login } state submittedAt url commit { oid } } } } }`;
  });
  for (let i = 0; i < parts.length; i += 50) {
    try {
      const out = JSON.parse(runCmd("gh", ["api", "graphql", "-f", `query={ ${parts.slice(i, i + 50).join(" ")} }`]));
      for (const [k, v] of Object.entries(out.data ?? {})) if (v?.pullRequest) live.set(list[Number(k.slice(1))], v.pullRequest);
    } catch (e) {
      errors.push(`${Math.min(50, parts.length - i)} pull requests: ${firstLine(e)}`);
    }
  }
  return { live, errors };
}

const firstLine = (e) => String(e?.message ?? e).split("\n")[0].slice(0, 200);

/**
 * How old the reviews loop's PR snapshot may be, in minutes, for the board
 * to stand on it: twice a 5-minute loop's every, so one late pass is still
 * fresh and a stopped loop's is not.
 */
export const SNAPSHOT_MAX_AGE_MIN = 10;
const SNAPSHOT_SCHEMA = "hud.prs-snapshot/1";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The PR snapshot the HUD's GitHub discover keeps (loops/<loop>/
 * prs-snapshot.json), read as plain JSON data: no code is shared with the
 * HUD. Answers { viewer, prs: Map<id, {state, headRefOid, reviews}> } for
 * what it can vouch for, or null when the file is missing, unreadable, not a
 * snapshot, or older than `maxAgeMs` (or from the future) by its own `at`.
 * A pull request it holds is vouched for when merged or closed, or when its
 * last-read fields are as of the latest update GitHub reported (updatedAt
 * and head match); anything else is left for the live read.
 */
export function readPrSnapshot(file, { now = new Date(), maxAgeMs = SNAPSHOT_MAX_AGE_MIN * 60_000 } = {}) {
  let v;
  try {
    v = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const at = Date.parse(v?.at ?? "");
  if (!isObj(v) || v.schema !== SNAPSHOT_SCHEMA || !Number.isFinite(at) || !isObj(v.prs)) return null;
  const age = now.getTime() - at;
  if (age < 0 || age > maxAgeMs) return null;
  const prs = new Map();
  for (const [id, c] of Object.entries(isObj(v.closed) ? v.closed : {})) {
    if (isObj(c) && (c.state === "MERGED" || c.state === "CLOSED")) prs.set(id, { state: c.state, headRefOid: c.head ?? null, reviews: { nodes: [] } });
  }
  for (const [id, e] of Object.entries(v.prs)) {
    const node = isObj(e?.node) ? e.node : null;
    if (!node || prs.has(id)) continue;
    if ((e.updatedAt ?? null) !== (node.updatedAt ?? null) || (e.head ?? null) !== (node.headRefOid ?? null)) continue;
    const reviews = Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : [];
    prs.set(id, { state: e.state ?? node.state ?? null, headRefOid: node.headRefOid ?? null, reviews: { nodes: reviews.slice(-30) } });
  }
  return { viewer: typeof v.viewer === "string" && v.viewer ? v.viewer : null, prs };
}

/** --pr-snapshot <file> / REVIEW_PR_SNAPSHOT and --pr-snapshot-max-age <minutes> / REVIEW_PR_SNAPSHOT_MAX_AGE. */
export function snapshotOptions(rest, env = process.env) {
  const opt = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const snapshot = opt("pr-snapshot") ?? env.REVIEW_PR_SNAPSHOT ?? null;
  const age = opt("pr-snapshot-max-age") ?? env.REVIEW_PR_SNAPSHOT_MAX_AGE ?? String(SNAPSHOT_MAX_AGE_MIN);
  if (!/^\d+$/.test(age) || Number(age) <= 0) throw new Error(`--pr-snapshot-max-age takes whole minutes, not ${age}`);
  return { snapshot: snapshot || null, snapshotMaxAgeMs: Number(age) * 60_000 };
}

/**
 * Everything build() needs, read from the tree, the loop and GitHub, plus
 * `degraded`: one entry per input that could not be read, which build() turns
 * into a visible note instead of a board that is quietly wrong.
 */
export function gather({ root, project, loop, runCmd = run, snapshot = null, snapshotMaxAgeMs = SNAPSHOT_MAX_AGE_MIN * 60_000, now = new Date() }) {
  // The reviews loop's PR snapshot, when one is named and fresh, answers for
  // the pull requests it holds; GitHub is asked about the rest.
  const snap = snapshot ? readPrSnapshot(snapshot, { now, maxAgeMs: snapshotMaxAgeMs }) : null;
  const degraded = [];
  const { lines: asks, bad: badAsks } = readJsonl(path.join(root, "projects", project, "asks.jsonl"));
  if (badAsks) degraded.push({ source: "asks", why: `${badAsks} unreadable line${badAsks === 1 ? "" : "s"} in projects/${project}/asks.jsonl` });
  let loopRows = [];
  try {
    loopRows = JSON.parse(runCmd("hud", ["loop", "status", "--rows"], { ...process.env, HUD_ROOT: root }));
    if (!Array.isArray(loopRows)) throw new Error("hud loop status --rows did not print a list");
  } catch (e) {
    loopRows = [];
    degraded.push({ source: "hud-loop", why: firstLine(e) });
  }
  const { lines: requests, bad: badRequests } = readJsonl(path.join(root, "loops", loop, "requests.jsonl"));
  if (badRequests) degraded.push({ source: "requests", why: `${badRequests} unreadable line${badRequests === 1 ? "" : "s"} in loops/${loop}/requests.jsonl` });
  const runs = readRuns(root);
  let viewer = operatorLogin() ?? snap?.viewer ?? null;
  if (!viewer) {
    try {
      viewer = runCmd("gh", ["api", "user", "--jq", ".login"]).trim() || null;
      if (!viewer) throw new Error("gh api user printed no login");
    } catch (e) {
      degraded.push({ source: "gh-viewer", why: firstLine(e) });
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  const ids = new Set([...asks.map((a) => a?.pr).filter(Boolean), ...loopRows.map((r) => r?.id).filter(Boolean), ...requests.map((q) => q?.ref ?? q?.pr).filter(Boolean)]);
  for (const [id, { s }] of runs) if ((s.phase === "rendered" && !s.posted) || s.posted?.at?.startsWith(today)) ids.add(id);
  const known = new Map([...ids].filter((id) => snap?.prs.has(id)).map((id) => [id, snap.prs.get(id)]));
  const fetched = fetchLive([...ids].filter((id) => !known.has(id)), { runCmd });
  const live = new Map([...known, ...fetched.live]);
  const errors = fetched.errors;
  if (errors.length) degraded.push({ source: "gh-live", why: errors.join("; ") });
  return { asks, loopRows, requests, runs, viewer, live, degraded };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (name, dflt) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : dflt;
  };
  if (cmd !== "write" && cmd !== "print") {
    console.error("usage: review-queue.mjs write|print [--root <HUD_ROOT>] [--project reviews] [--loop reviews] [--hud-url <url>] [--pr-snapshot <file>] [--pr-snapshot-max-age <minutes>]");
    return 2;
  }
  const root = opt("root", process.env.HUD_ROOT || path.join(os.homedir(), "hud"));
  const project = opt("project", "reviews");
  const loop = opt("loop", "reviews");
  let snap;
  try {
    snap = snapshotOptions(rest);
  } catch (e) {
    console.error(`review-queue: ${e.message}`);
    return 2;
  }
  const now = new Date();
  const board = build({ ...gather({ root, project, loop, ...snap, now }), loop, project, hudUrl: opt("hud-url", "http://127.0.0.1:4870"), now });
  if (cmd === "print") {
    process.stdout.write(JSON.stringify(board) + "\n");
    return 0;
  }
  try {
    const out = writeBoardFile(root, project, board);
    const today = board.notes.find((n) => n.title === "Today");
    const incomplete = board.notes.find((n) => n.title === "Incomplete");
    console.log(`${out}: ${board.rows.length} rows (${today.items[0]})${incomplete ? `; incomplete: ${incomplete.items.length} input(s) not read` : ""}`);
    return 0;
  } catch (e) {
    console.error(`review-queue: ${e.message}`);
    return 1;
  }
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
