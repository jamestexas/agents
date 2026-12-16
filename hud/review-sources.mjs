// review-sources.mjs — where a review was asked for, and how it was closed
// out. A ledger keyed by pull request, so a review asked for over Slack can be
// closed out in one step once it is posted: react on every asking message,
// record that it closed, drop it from what waits on you.
//
// The ledger is $HUD_ROOT/loops/_sources.jsonl, append-only, two kinds of
// line:
//
//   {"type":"source","ref":"owner/repo#123","source":{"kind":"slack",
//    "channel":"C0000000000","ts":"1765300000.000100","permalink"?,"from"?,
//    "at":"<iso>"}}
//   {"type":"closeout","ref":"owner/repo#123","head":"<sha>","event":
//    "APPROVED","review_url":"<url>","reacted":[...],"failed":[...],
//    "closed_at":"<iso>"}
//
// Keyed by the PR, not by a run, for two reasons. A request lands before any
// run exists, and a run's state.json is rebuilt from its event log by
// state.mjs on every step, so nothing written into it from outside would
// survive. And a PR reviewed again at a new head keeps the messages that
// asked for it with no copying: they were never the run's to lose. A second
// message asking for the same PR appends; the same message twice does not.
//
// Close-out config is $HUD_ROOT/loops/_closeout.json, workspace-specific and
// never in code:
//
//   { "reactions": { "approve": "<emoji>", "comment": "<emoji>" },
//     "progress": "<emoji>", "model": "haiku",
//     "slack_url": "https://<workspace>.slack.com" }
//
// slack_url only builds a permalink for a source recorded without one.
// progress (optional) marks a message that asked for several PRs once the
// first is posted; its final reaction waits for all of them.
// Nothing here posts a message, chooses a verdict or decides to post: close-out
// runs after a review was posted, and only reacts.
import fs from "node:fs";
import path from "node:path";
import { reactArgv, reactOutcome, reactRefusal } from "./slack-react.mjs";

export const SOURCES_FILE = "_sources.jsonl";
export const CLOSEOUT_CONFIG = "_closeout.json";
const ledgerFile = (root) => path.join(root, "loops", SOURCES_FILE);

const REF = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const PULL_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/;

/** owner/repo#N from a ref or a pull URL, or null. */
export function normRef(ref) {
  const s = String(ref ?? "").trim();
  const m = REF.exec(s) ?? PULL_URL.exec(s);
  return m ? `${m[1]}#${m[2]}` : null;
}
// GitHub owner and repo names are case-insensitive: one PR, one key.
const key = (ref) => normRef(ref)?.toLowerCase() ?? null;
const sourceKey = (s) => `${s.kind}:${s.channel}:${s.ts}`;

/** A source as the ledger stores it, or { error }. */
export function parseSource(raw, now = new Date()) {
  if (!raw || typeof raw !== "object") return { error: "a source must be an object" };
  if (raw.kind !== "slack") return { error: `unknown source kind ${JSON.stringify(raw.kind)} (only "slack")` };
  const refused = reactRefusal({ channel: raw.channel, ts: raw.ts, emoji: "x" });
  if (refused) return { error: refused };
  const out = { kind: "slack", channel: String(raw.channel), ts: String(raw.ts) };
  if (raw.permalink != null) {
    if (!/^https:\/\/\S+$/.test(String(raw.permalink))) return { error: `permalink must be an https URL: ${JSON.stringify(raw.permalink)}` };
    out.permalink = String(raw.permalink);
  }
  if (raw.from != null) out.from = String(raw.from).slice(0, 64);
  out.at = typeof raw.at === "string" && !Number.isNaN(Date.parse(raw.at)) ? raw.at : now.toISOString();
  return { source: out };
}

function readLedger(root) {
  let text = "";
  try {
    text = fs.readFileSync(ledgerFile(root), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    try {
      const r = JSON.parse(line);
      if (r && typeof r === "object" && key(r.ref)) out.push(r);
    } catch {
      /* a torn or foreign line */
    }
  }
  return out;
}

const append = (root, rec) => {
  const file = ledgerFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
};

/**
 * Every source recorded for a PR across these trees (this one first, then the
 * read stores), once per message, oldest first.
 */
export function sourcesFor(roots, ref) {
  const k = key(ref);
  const seen = new Map();
  for (const root of [].concat(roots)) {
    for (const r of readLedger(root)) {
      if (r.type !== "source" || key(r.ref) !== k || !r.source) continue;
      const sk = sourceKey(r.source);
      if (!seen.has(sk)) seen.set(sk, r.source);
    }
  }
  return [...seen.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/** The newest close-out recorded for a PR across these trees, or null. */
export function closeoutFor(roots, ref) {
  const k = key(ref);
  let best = null;
  for (const root of [].concat(roots)) {
    for (const r of readLedger(root)) {
      if (r.type === "closeout" && key(r.ref) === k && (!best || String(r.closed_at) > String(best.closed_at))) best = r;
    }
  }
  return best;
}

/**
 * Records that a message asked for a PR. Appends, never rewrites; a message
 * already recorded for the PR (in any of the trees) is not recorded twice.
 * Returns { added, source } or { error }.
 */
export function addSource(root, ref, raw, { now = new Date(), roots = [root] } = {}) {
  const r = normRef(ref);
  if (!r) return { error: `not a pull request ref: ${JSON.stringify(ref)}` };
  const { source, error } = parseSource(raw, now);
  if (error) return { error };
  if (sourcesFor(roots, r).some((s) => sourceKey(s) === sourceKey(source))) return { added: false, source };
  append(root, { type: "source", ref: r, source });
  return { added: true, source };
}

export function closeoutConfig(root) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(root, "loops", CLOSEOUT_CONFIG), "utf8"));
    return c && typeof c === "object" ? c : {};
  } catch {
    return {};
  }
}

/** A source's permalink: the recorded one, else one built from slack_url, else null. */
export function permalinkOf(source, config = {}) {
  if (source.permalink) return source.permalink;
  const base = typeof config.slack_url === "string" && /^https:\/\/[^\s/]+\/?$/.test(config.slack_url) ? config.slack_url.replace(/\/$/, "") : null;
  return base ? `${base}/archives/${source.channel}/p${String(source.ts).replace(".", "")}` : null;
}

/** approve for an approving review, comment for every other posted state. */
export const reactionFor = (state) => (/^approve/i.test(String(state ?? "")) ? "approve" : "comment");

/** Every PR recorded as asked for by this message, across the trees, in the order recorded. */
export function refsOfSource(roots, source) {
  const want = sourceKey(source);
  const out = [];
  for (const root of [].concat(roots)) {
    for (const r of readLedger(root)) {
      if (r.type !== "source" || !r.source || sourceKey(r.source) !== want) continue;
      const ref = normRef(r.ref);
      if (ref && !out.some((x) => x.toLowerCase() === ref.toLowerCase())) out.push(ref);
    }
  }
  return out;
}

/** Whether a reaction at this stage was already added to this message. */
function reactedAt(roots, source, stage) {
  for (const root of [].concat(roots)) {
    for (const r of readLedger(root)) {
      if (r.type !== "closeout") continue;
      // A reaction recorded before stages existed was a single PR's final one.
      if ((r.reacted ?? []).some((x) => x.channel === source.channel && x.ts === source.ts && (x.stage ?? "final") === stage)) return true;
    }
  }
  return false;
}

/** MERGED, CLOSED or OPEN from gh through run, or null when it cannot tell. */
function ghState(run, ref) {
  const m = /^(.+)#(\d+)$/.exec(ref);
  try {
    const r = run(["gh", "pr", "view", m[2], "-R", m[1], "--json", "state", "--jq", ".state"]);
    const st = String(r?.out ?? "").trim().toUpperCase();
    return r?.status === 0 && /^(OPEN|MERGED|CLOSED)$/.test(st) ? st : null;
  } catch {
    return null;
  }
}

/**
 * Closes out a posted review, per asking message rather than per PR. A
 * message that asked for one PR gets its reaction now: approve for an
 * approving review, comment for any other. A message that asked for several
 * waits until every one of them is settled (posted, merged or closed; a PR
 * that was not the operator's was never recorded as asked), then gets one
 * final reaction: approve when each was approved or merged, comment
 * otherwise. Until then it may get `progress` (from the config) on the first
 * post. Every post writes a closeout line, reacted or not; a reaction that
 * fails, or has no emoji configured, is recorded as failed and never undoes
 * the post. With no source nothing is run and nothing recorded.
 *
 *   run(argv) -> { status, out }   runs reactArgv's argv and gh (stubbed in tests)
 *
 * Returns null without sources, else the closeout record plus `links`.
 */
export function closeOut({ root, roots = [root], ref, head, state, reviewUrl, run, now = new Date(), config = closeoutConfig(root) }) {
  const r = normRef(ref);
  if (!r) throw new Error(`not a pull request ref: ${JSON.stringify(ref)}`);
  const sources = sourcesFor(roots, r);
  if (!sources.length) return null;
  const which = reactionFor(state);
  const reacted = [];
  const failed = [];
  const waiting = [];
  const react = (s, stage, kind, emoji) => {
    const at = { channel: s.channel, ts: s.ts, permalink: permalinkOf(s, config), emoji: emoji ?? null, stage };
    if (s.kind !== "slack") return failed.push({ ...at, reason: `no reaction for a ${s.kind} source` });
    if (!emoji) return failed.push({ ...at, reason: `no reactions.${kind} in loops/${CLOSEOUT_CONFIG}` });
    let res;
    try {
      res = reactOutcome(run(reactArgv({ channel: s.channel, ts: s.ts, emoji, model: typeof config.model === "string" ? config.model : undefined })));
    } catch (e) {
      res = { ok: false, detail: e.message };
    }
    if (res.ok) reacted.push(at);
    else failed.push({ ...at, reason: res.detail });
  };
  for (const s of sources) {
    const asked = refsOfSource(roots, s);
    if (asked.length <= 1) {
      react(s, "final", which, config.reactions?.[which]);
      continue;
    }
    if (reactedAt(roots, s, "final")) continue;
    const open = [];
    let allGood = true;
    for (const q of asked) {
      if (q.toLowerCase() === r.toLowerCase()) {
        if (which !== "approve") allGood = false;
        continue;
      }
      const posted = closeoutFor(roots, q);
      if (posted) {
        if (reactionFor(posted.event) !== "approve") allGood = false;
        continue;
      }
      const st = ghState(run, q);
      if (st === "MERGED") continue;
      if (st === "CLOSED") {
        allGood = false;
        continue;
      }
      open.push(q);
    }
    if (open.length) {
      waiting.push({ channel: s.channel, ts: s.ts, permalink: permalinkOf(s, config), open });
      if (typeof config.progress === "string" && config.progress && !reactedAt(roots, s, "progress")) react(s, "progress", "progress", config.progress);
      continue;
    }
    const kind = allGood ? "approve" : "comment";
    react(s, "final", kind, config.reactions?.[kind]);
  }
  const rec = { type: "closeout", ref: r, head: head ?? null, event: state ?? null, reaction: which, review_url: reviewUrl ?? null, reacted, failed, waiting, closed_at: now.toISOString() };
  append(root, rec);
  return { ...rec, links: { review: reviewUrl ?? null, slack: sources.map((s) => permalinkOf(s, config)).filter(Boolean) } };
}

/** closeOut's result as a few lines for a tool result. */
export function closeoutText(c) {
  if (!c) return "";
  const out = [`closed out ${c.ref} at ${c.closed_at}`];
  if (c.links.review) out.push(`  review: ${c.links.review}`);
  for (const x of c.reacted) out.push(`  reacted :${x.emoji}:${x.stage === "progress" ? " (progress)" : ""} on ${x.permalink ?? `${x.channel} ${x.ts}`}`);
  for (const x of c.waiting ?? []) out.push(`  waiting on ${x.open.join(", ")} before the final reaction on ${x.permalink ?? `${x.channel} ${x.ts}`}`);
  for (const x of c.failed) out.push(`  reaction FAILED on ${x.permalink ?? `${x.channel} ${x.ts}`}: ${x.reason} (the review is posted; react by hand)`);
  return out.join("\n");
}

/** Whether the HUD holds a review run of owner/repo#N (projects or archive). */
export function runExists(root, ref) {
  const m = REF.exec(normRef(ref) ?? "");
  if (!m) return false;
  for (const base of ["projects", "archive/projects"]) {
    let projects = [];
    try {
      projects = fs.readdirSync(path.join(root, base));
    } catch {
      continue;
    }
    for (const p of projects) {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(root, base, p, "prs", `PR-${m[2]}`, "raw", "state.json"), "utf8"));
        if (String(st.repo).toLowerCase() === m[1].toLowerCase() && Number(st.pr) === Number(m[2])) return true;
      } catch {
        /* no run here */
      }
    }
  }
  return false;
}

/** Appends a backfill plan's sources; returns how many were added. */
export function applyBackfill(root, plan, { roots = [root] } = {}) {
  let n = 0;
  for (const p of plan) if (addSource(root, p.ref, p.source, { roots }).added) n++;
  return n;
}

// ------------------------------------------------------------------ backfill

/**
 * What slack-watch's done marks say about requests already handled: one
 * { ref, source, mark } per PR a request queued and a run of it exists for,
 * not yet in the ledger. A mark written before marks carried channel, ts and
 * refs is read through its key (channel-ts) and its thread file, while that
 * file still exists.
 *
 *   hasRun(ref) -> boolean   whether the HUD holds a review run of the PR
 */
export function backfillPlan(root, { hasRun, roots = [root] } = {}) {
  const watch = path.join(root, "watch");
  const plan = [];
  const unmatched = [];
  let loops = [];
  try {
    loops = fs.readdirSync(watch);
  } catch {
    return { plan, unmatched };
  }
  const readJSON = (p) => {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return undefined;
    }
  };
  for (const loop of loops.sort()) {
    const doneDir = path.join(watch, loop, "done");
    let files = [];
    try {
      files = fs.readdirSync(doneDir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      continue;
    }
    for (const f of files) {
      const mark = readJSON(path.join(doneDir, f));
      if (!mark || mark.kind !== "request") continue;
      const fromKey = /^([A-Z0-9_]+)-(\d+(?:\.\d+)?)$/.exec(String(mark.key ?? ""));
      const channel = mark.channel ?? fromKey?.[1];
      const ts = mark.ts ?? fromKey?.[2];
      const thread = channel && ts ? readJSON(path.join(watch, loop, "threads", `${channel}-${ts}.json`)) : undefined;
      const refs = Array.isArray(mark.refs) ? mark.refs : Array.isArray(thread?.refs) ? thread.refs : null;
      const where = `${loop}/done/${f}`;
      if (!channel || !ts || !refs) {
        unmatched.push({ mark: where, reason: !refs ? "the mark names no PRs and its thread file is gone" : "no channel and ts" });
        continue;
      }
      for (const ref of refs) {
        const r = normRef(ref);
        if (!r) continue;
        if (!hasRun(r)) {
          unmatched.push({ mark: where, ref: r, reason: "no review run of it in the HUD" });
          continue;
        }
        let at = mark.at;
        if (!at) {
          try {
            at = fs.statSync(path.join(doneDir, f)).mtime.toISOString();
          } catch {
            at = undefined;
          }
        }
        const { source, error } = parseSource({ kind: "slack", channel, ts, ...(mark.permalink ? { permalink: mark.permalink } : {}), ...(mark.from ? { from: mark.from } : {}), at });
        if (error) {
          unmatched.push({ mark: where, ref: r, reason: error });
          continue;
        }
        if (sourcesFor(roots, r).some((s) => sourceKey(s) === sourceKey(source))) continue;
        if (plan.some((p) => key(p.ref) === key(r) && sourceKey(p.source) === sourceKey(source))) continue;
        plan.push({ ref: r, source, mark: where });
      }
    }
  }
  return { plan, unmatched };
}
