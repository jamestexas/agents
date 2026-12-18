// The fallback ledger, <root>/fallbacks.jsonl: one JSON line per fallback a
// loop or the review skill took, so a fallback is never silent and how often
// each kind happens can be counted. The loops write theirs here; the review
// skill appends its own with its own small appender (the two share the file
// format, never code). Node builtins only.
//
//   { "at": ISO, "source": "loop:<name>" | "review", "kind": "...",
//     "pr": "o/r#123" | null, "head": "<sha>" | null, "from": "...",
//     "to": "...", "reason": "<the real error>", "changed_outcome": bool }
//
// changed_outcome is true when what got posted, or whether anything got
// posted, differs from the path without the fallback. `hud loop status`
// counts today's records; `hud loop pending` lists the review records with
// changed_outcome true (other than the intended request_changes_downgrade)
// until a post at that head, or the pull request merged or closed, answers
// them.
//
// Kinds a loop writes (source loop:<name>):
//   snapshot_full_sweep        an incremental pass was due, and a full sweep
//                              ran because the snapshot was missing, broken,
//                              from other queries or flags, or from the future
//                              (the scheduled sweep is not a fallback)
//   graphql_budget_lowest      lowestQuota stood on a kept reading lower than
//                              the one just read (or kept, with none read);
//                              the designed path (DESIGNED), recorded at most
//                              once per budget window and never counted
//   discovery_skipped_reserve  a pass skipped to leave the GraphQL reserve
//   reserve_check_skipped      no GraphQL reading at all: the pass went ahead
//                              without the reserve check
//   triage_fallback            act.triage failed; the act runs in full mode
import fs from "node:fs";
import path from "node:path";

import { localDay } from "./config.mjs";

export const FALLBACKS_FILE = "fallbacks.jsonl";
export const fallbacksFile = (root) => path.join(root, FALLBACKS_FILE);

const str = (v) => (v === undefined || v === null || v === "" ? null : String(v));
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Appends one record to the tree's ledger. Never throws: a write that fails
 * is reported through `warn` (stderr) and dropped, so a fallback being
 * recorded can never break the pass that took it.
 */
export function appendFallback(root, rec, { now = new Date(), warn = (m) => process.stderr.write(`${m}\n`) } = {}) {
  const line = {
    at: str(rec.at) ?? now.toISOString(),
    source: String(rec.source),
    kind: String(rec.kind),
    pr: str(rec.pr),
    head: str(rec.head),
    from: str(rec.from),
    to: str(rec.to),
    reason: str(rec.reason),
    changed_outcome: rec.changed_outcome === true,
  };
  try {
    fs.appendFileSync(fallbacksFile(root), `${JSON.stringify(line)}\n`);
  } catch (e) {
    try {
      warn(`fallbacks: could not record ${line.kind} in ${fallbacksFile(root)}: ${e.code ?? e.message}`);
    } catch {
      /* nothing more to do */
    }
  }
}

/** Every readable record in the tree's ledger, oldest first; a bad line is skipped. */
export function readFallbacks(root) {
  let text;
  try {
    text = fs.readFileSync(fallbacksFile(root), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l);
      if (isObject(v) && typeof v.kind === "string" && typeof v.source === "string" && Number.isFinite(Date.parse(v.at ?? ""))) out.push(v);
    } catch {
      /* a torn or foreign line */
    }
  }
  return out;
}

/**
 * A recorder for a loop's discover, from the wait file the loop hands it
 * (HUD_LOOP_WAIT_FILE, <root>/loops/<name>/discover-wait.json): records go to
 * <root>/fallbacks.jsonl as loop:<name>. null for a wait file anywhere else
 * (a hand run, a test's temp dir), so nothing is written outside a tree.
 */
export function loopRecorder(waitFile) {
  if (!waitFile) return null;
  const dir = path.dirname(path.resolve(waitFile));
  const loops = path.dirname(dir);
  if (path.basename(loops) !== "loops") return null;
  const root = path.dirname(loops);
  const name = path.basename(dir);
  return (rec) => appendFallback(root, { source: `loop:${name}`, ...rec });
}

/** The day-key of a record in the tz the loop's status uses. */
const dayOf = (rec, tz) => localDay(new Date(rec.at), tz);

/**
 * `hud loop status`'s line, or null when there is nothing today: this loop's
 * own records (loop:<name>) and the review skill's whose pull request is one
 * of the loop's items, on the local day `status` uses (the loop's
 * hours.tz, else the machine's).
 *
 *   fallbacks today: 3 (gate_held 1, snapshot_full_sweep 2), last: gate_held <reason> at <iso>
 */
export function fallbackStatusLine(root, name, itemIds, { now = new Date(), tz = null } = {}) {
  const day = localDay(now, tz);
  const ids = new Set([...itemIds].map((k) => String(k).toLowerCase()));
  const recs = readFallbacks(root).filter((r) => !DESIGNED.has(r.kind) && dayOf(r, tz) === day && (r.source === `loop:${name}` || (r.source === "review" && typeof r.pr === "string" && ids.has(r.pr.toLowerCase()))));
  if (!recs.length) return null;
  const by = {};
  for (const r of recs) by[r.kind] = (by[r.kind] ?? 0) + 1;
  const last = recs.reduce((a, b) => (String(b.at) >= String(a.at) ? b : a));
  const mix = Object.keys(by).sort().map((k) => `${k} ${by[k]}`).join(", ");
  return `fallbacks today: ${recs.length} (${mix}), last: ${last.kind} ${last.reason ?? "(no reason recorded)"} at ${last.at}`;
}

/** The changed-outcome kind that is policy, not a fallback the operator must answer: counted, never listed. */
export const INTENDED = new Set(["request_changes_downgrade"]);
/**
 * Kinds that are the designed path, kept in the ledger as evidence but
 * neither counted by `status` nor listed by `pending`. graphql_budget_lowest
 * is how the reserve check is meant to read two budgets (it fired on almost
 * every GraphQL read and buried the kinds that matter); its writer records it
 * at most once per budget window.
 */
export const DESIGNED = new Set(["graphql_budget_lowest"]);
/** How long an unanswered outcome-changing record is listed by pending. */
export const FALLBACK_KEEP_MS = 14 * 24 * 60 * 60_000;

/**
 * The review skill's records that changed what was posted (changed_outcome
 * true, not INTENDED), from every tree, within FALLBACK_KEEP_MS of `now`: one
 * per pull request and head, the latest, with how many there were. Whether
 * each still waits is the caller's to judge (`hud loop pending`).
 */
export function outcomeFallbacks(roots, { now = new Date() } = {}) {
  const by = new Map();
  for (const root of [].concat(roots)) {
    for (const r of readFallbacks(root)) {
      if (r.source !== "review" || r.changed_outcome !== true || INTENDED.has(r.kind) || DESIGNED.has(r.kind) || typeof r.pr !== "string" || !/^[^/\s]+\/[^#\s]+#\d+$/.test(r.pr)) continue;
      const age = now.getTime() - Date.parse(r.at);
      if (!(age < FALLBACK_KEEP_MS)) continue;
      const k = `${r.pr.toLowerCase()}@${r.head ?? ""}`;
      const prev = by.get(k);
      if (!prev) by.set(k, { ...r, count: 1 });
      else by.set(k, { ...(String(r.at) >= String(prev.at) ? r : prev), count: prev.count + 1 });
    }
  }
  return [...by.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)));
}
