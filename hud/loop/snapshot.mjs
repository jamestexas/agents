// The pull-request snapshot a GitHub discover keeps of its last pass,
// loops/<name>/prs-snapshot.json, and what its readers ask of it. The
// discoverer (loops/github-prs.mjs) writes it; `hud loop pending`, `hud loop
// status` and a pass's forgetting read it, so a pull request GitHub was asked
// about minutes ago is not asked about again. Node builtins only.
//
//   {
//     "schema": "hud.prs-snapshot/1",
//     "key": "<the queries and flags it was read with>",
//     "viewer": "octo-cat",
//     "at": "<iso, this pass>",
//     "full_at": "<iso, the last full sweep>",
//     "full_every_ms": 3600000,
//     "members": { "org/team": ["octo-cat"] },
//     "queries": [{ "q": "is:open is:pr ...", "weight": 0, "refs": ["o/r#1"] }],
//     "prs": { "o/r#1": { "updatedAt", "state", "head", "rollup", "member",
//                         "seen_at", "node": { ...the search result } } },
//     "closed": { "o/r#2": { "state": "MERGED", "at", "head" } },
//     "last_pass": { "mode": "full"|"incremental", "reread", "reused",
//                    "requests", "points", "at" }
//   }
//
// `prs[ref].node` is the pull request as the search returned it (the fields
// in prFields); `updatedAt`, `state` and `head` are the latest GitHub said,
// which can be newer than the node for a pull request that left the search
// and is only watched (member false). A node is current when its updatedAt
// and head are the entry's.
import fs from "node:fs";
import path from "node:path";

export const SNAPSHOT_SCHEMA = "hud.prs-snapshot/1";
export const SNAPSHOT_FILE = "prs-snapshot.json";
const CLOSED = new Set(["MERGED", "CLOSED"]);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Where a loop's snapshot lives. */
export const snapshotFile = (root, name) => path.join(root, "loops", name, SNAPSHOT_FILE);

/**
 * A snapshot as read from disk, or null when it is missing, unreadable or
 * not one: the wrong schema, no readable `at`, no `prs` object. A reader
 * that gets null does what it did before snapshots.
 */
export function parseSnapshot(text) {
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(v) || v.schema !== SNAPSHOT_SCHEMA || !Number.isFinite(Date.parse(v.at ?? "")) || !isObject(v.prs)) return null;
  return { ...v, closed: isObject(v.closed) ? v.closed : {}, queries: Array.isArray(v.queries) ? v.queries : [], members: isObject(v.members) ? v.members : {} };
}

export function readSnapshotFile(file) {
  try {
    return parseSnapshot(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export const readSnapshot = (root, name) => readSnapshotFile(snapshotFile(root, name));

/** The snapshot's age in ms at `now`. */
export const snapshotAge = (snap, now = new Date()) => now.getTime() - Date.parse(snap.at);

/**
 * Whether a reader may stand on the snapshot instead of asking GitHub: it is
 * younger than twice the loop's `every` (one pass late is still fresh, a
 * stopped loop's is not), and not from the future.
 */
export function isFresh(snap, everyMs, now = new Date()) {
  if (!snap || !Number.isFinite(everyMs) || everyMs <= 0) return false;
  const age = snapshotAge(snap, now);
  return age >= 0 && age < 2 * everyMs;
}

/**
 * What the snapshot knows of a pull request now: { state, head, viewer,
 * reviews, current } or null when it does not know it. `current` says the
 * reviews are as of the latest update GitHub reported; when false, only
 * state and head can be trusted.
 */
export function prState(snap, ref) {
  if (!snap || typeof ref !== "string") return null;
  const key = Object.keys(snap.prs).find((k) => k.toLowerCase() === ref.toLowerCase()) ?? Object.keys(snap.closed).find((k) => k.toLowerCase() === ref.toLowerCase());
  if (!key) return null;
  const c = snap.closed[key];
  if (isObject(c) && CLOSED.has(c.state)) return { state: c.state, head: c.head ?? null, viewer: snap.viewer ?? null, reviews: [], current: false };
  const e = snap.prs[key];
  if (!isObject(e)) return null;
  const node = isObject(e.node) ? e.node : null;
  const head = e.head ?? node?.headRefOid ?? null;
  const current = Boolean(node) && (e.updatedAt ?? null) === (node.updatedAt ?? null) && head === (node.headRefOid ?? null);
  return { state: e.state ?? node?.state ?? null, head, viewer: snap.viewer ?? null, reviews: node?.reviews?.nodes ?? [], current };
}

/** Whether the snapshot says the pull request is merged or closed. */
export const isClosed = (snap, ref) => CLOSED.has(prState(snap, ref)?.state ?? "");

/**
 * Whether a rendered review at `head` still waits, from the snapshot alone:
 * { waiting: false, why } when the pull request is closed, its head moved, or
 * the viewer posted a review at that head; { waiting: true } when it is open
 * at that head with no such review and the snapshot's reviews are current;
 * null when the snapshot cannot tell (ask GitHub).
 *
 * Two rules for "the viewer posted", by what the row is:
 * - a review run (no `after`): any submitted review of the viewer's at that
 *   head, the rule posted-at-head.mjs applies;
 * - a follow-up (`after` given, from followupCutoff): only a review submitted
 *   after the follow-up's draft. The review the follow-up answers is at the
 *   same head by construction, so "any review at the head" would settle every
 *   follow-up the moment it is drafted. followup.mjs still-waiting's rule.
 *   An `after` that is not a date, or a review at the head with no time,
 *   cannot be placed: null, so the configured check decides. Closed and
 *   moved still settle: neither depends on a date.
 */
export function waitingFromSnapshot(snap, ref, head, opts = {}) {
  const p = prState(snap, ref);
  if (!p || !head) return null;
  if (CLOSED.has(p.state)) return { waiting: false, why: `the pull request is ${p.state.toLowerCase()} (discovery's snapshot)` };
  if (p.state !== "OPEN") return null;
  if (p.head && p.head !== head) return { waiting: false, why: `its head moved to ${String(p.head).slice(0, 8)}; the review is for ${String(head).slice(0, 8)} (discovery's snapshot)` };
  if (!p.current || !p.viewer) return null;
  const atHead = p.reviews.filter((r) => r?.author?.login === p.viewer && r?.commit?.oid === head && r?.state && r.state !== "PENDING");
  if (!Object.hasOwn(opts, "after")) {
    if (atHead.length) return { waiting: false, why: `posted ${atHead.at(-1).state} at ${String(head).slice(0, 8)} (discovery's snapshot)` };
    return { waiting: true };
  }
  const cutoff = Date.parse(opts.after ?? "");
  if (!Number.isFinite(cutoff)) return null;
  const times = atHead.map((r) => Date.parse(r.submittedAt ?? ""));
  const later = atHead.filter((_, i) => times[i] > cutoff);
  if (later.length) return { waiting: false, why: `posted ${later.at(-1).state} at ${String(head).slice(0, 8)} after the follow-up was drafted (discovery's snapshot)` };
  if (times.some((t) => !Number.isFinite(t))) return null;
  return { waiting: true };
}

/**
 * The time a follow-up's draft dates from, read from its own done mark (the
 * review skill's followup/state.json): `ended` (rendered), else `started`,
 * else `since` (the operator's review it answers). Null when the mark carries
 * none of them. The same order followup.mjs still-waiting uses, read as data.
 */
export function followupCutoff(data) {
  if (!isObject(data)) return null;
  for (const k of ["ended", "started", "since"]) if (typeof data[k] === "string" && data[k]) return data[k];
  return null;
}

const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

/** The snapshot in one line for `hud loop status`. */
export function snapshotLine(snap, now = new Date()) {
  const mins = (ms) => Math.max(0, Math.round(ms / 60_000));
  const lp = isObject(snap.last_pass) ? snap.last_pass : {};
  const parts = [`discovery snapshot: ${mins(snapshotAge(snap, now))}m old`];
  if (lp.mode) parts.push(`last pass ${lp.mode}: re-read ${lp.reread ?? "?"}, reused ${lp.reused ?? "?"}${Number.isFinite(lp.requests) ? `, ${lp.requests} request${lp.requests === 1 ? "" : "s"}` : ""}${Number.isFinite(lp.points) ? `, ${lp.points} point${lp.points === 1 ? "" : "s"}` : ""}`);
  const full = Date.parse(snap.full_at ?? "");
  if (Number.isFinite(full)) {
    const every = Number.isFinite(snap.full_every_ms) ? snap.full_every_ms : null;
    parts.push(`full sweep ${mins(now.getTime() - full)}m ago${every ? `, next due ${hhmm(full + every)} UTC` : ""}`);
  }
  return parts.join("; ");
}
