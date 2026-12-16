// closeout-missed.mjs — a posted review whose close-out did not run.
//
// review_post closes a review out once GitHub has it (review-sources.mjs
// closeOut): a reaction on every Slack message that asked for it, then a
// `closeout` line in the ledger. When the PR has such a message and close-out
// does not run at all (post.mjs's output named no posted review, closeOut
// threw, the fresh subprocess a stale server hands the post to failed), the
// asking messages get nothing, and the item has already dropped out of what
// waits on you because the review is posted. So the miss is written down
// where pending reads it, in the same ledger, as one more kind of line:
//
//   {"type":"closeout_missed","ref":"owner/repo#123","head":"<sha>"|null,
//    "review_url":"<url>"|null,"reason":"<why>","at":"<iso>"}
//
// A miss stands until a later `closeout` line for the PR clears it: a
// close-out that runs on a later post, or `hud loop sources <ref> --closed`
// after reacting by hand. `hud loop pending` lists each standing miss with
// its reason. A reaction that fails inside a close-out that
// ran is not a miss: closeOut records and reports it itself.
//
// Kept apart from review-sources.mjs on purpose: it reads that module's
// ledger and its `closeoutFor`, and changes nothing in it.
import fs from "node:fs";
import path from "node:path";
import { SOURCES_FILE, closeoutFor, normRef } from "./review-sources.mjs";

const key = (ref) => normRef(ref)?.toLowerCase() ?? null;

function missedLines(root) {
  let text = "";
  try {
    text = fs.readFileSync(path.join(root, "loops", SOURCES_FILE), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    try {
      const r = JSON.parse(line);
      if (r?.type === "closeout_missed" && key(r.ref)) out.push(r);
    } catch {
      /* a torn or foreign line */
    }
  }
  return out;
}

/** Appends a closeout_missed line for ref; returns the record. */
export function recordMissed(root, { ref, head = null, reviewUrl = null, reason, now = new Date() }) {
  const r = normRef(ref);
  if (!r) throw new Error(`not a pull request ref: ${JSON.stringify(ref)}`);
  const rec = { type: "closeout_missed", ref: r, head, review_url: reviewUrl, reason: String(reason ?? "unknown"), at: now.toISOString() };
  const file = path.join(root, "loops", SOURCES_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
  return rec;
}

/**
 * Every standing miss across these trees, newest per PR: one whose PR has no
 * close-out recorded after it. A Map from the lower-cased ref to its record.
 */
export function standingMisses(roots) {
  const newest = new Map();
  for (const root of [].concat(roots)) {
    for (const m of missedLines(root)) {
      const k = key(m.ref);
      if (!newest.has(k) || String(m.at) > String(newest.get(k).at)) newest.set(k, m);
    }
  }
  for (const [k, m] of newest) {
    const c = closeoutFor(roots, m.ref);
    if (c && String(c.closed_at) >= String(m.at)) newest.delete(k);
  }
  return newest;
}

/**
 * Records that the operator closed a PR out by hand (reacted themselves): a
 * `closeout` line with nothing reacted by the HUD and `by_hand: true`. It
 * clears a standing miss the way a close-out that ran does.
 */
export function recordClosedByHand(root, ref, { now = new Date() } = {}) {
  const r = normRef(ref);
  if (!r) throw new Error(`not a pull request ref: ${JSON.stringify(ref)}`);
  const rec = { type: "closeout", ref: r, head: null, event: null, reaction: null, review_url: null, reacted: [], failed: [], by_hand: true, closed_at: now.toISOString() };
  const file = path.join(root, "loops", SOURCES_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
  return rec;
}

/** The standing miss for one PR, or null. */
export const missedFor = (roots, ref) => standingMisses(roots).get(key(ref)) ?? null;
