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
//   {"type":"ack","ref":"owner/repo#123","channel","ts","emoji":"eyes",
//    "ok":true,"at":"<iso>"}       the start reaction, added at dispatch
//   {"type":"settled","ref","refs":[...],"channel","ts","kind":"settled",
//    "emoji","reason","removed":false,"remove_reason"?,"reacted":true,
//    "failed"?,"at":"<iso>"}       an ask closed out with no post from us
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
//   { "reactions": { "approve": "<emoji>", "comment": "<emoji>",
//                    "start"?: "eyes", "settled"?: "heavy_minus_sign" },
//     "progress": "<emoji>", "model": "haiku", "remove_tool"?: "<mcp tool>",
//     "slack_url": "https://<workspace>.slack.com" }
//
// slack_url only builds a permalink for a source recorded without one.
// progress (optional) marks a message that asked for several PRs once the
// first is posted; its final reaction waits for all of them.
// start (default eyes) goes on when the reviews loop dispatches the review
// (ackStart); settled (default heavy_minus_sign) on an ask that ended with no
// post from us (settleAsk), after removing start through remove_tool when
// one is named.
// Nothing here posts a message, chooses a verdict or decides to post: close-out
// runs after a review was posted, and only reacts.
import fs from "node:fs";
import path from "node:path";
import { readJSON } from "./readjson.mjs";
import { reactArgv, reactOutcome, reactRefusal, unreactArgv } from "./slack-react.mjs";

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
export function reactedAt(roots, source, stage) {
  for (const root of [].concat(roots)) {
    for (const r of readLedger(root)) {
      // A settle that reacted is the message's final reaction.
      if (stage === "final" && r.type === "settled" && r.reacted === true && r.channel === source.channel && r.ts === source.ts) return true;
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

// ------------------------------------------------------------------ the claim

/** The start reaction when _closeout.json names none. */
export const DEFAULT_START = "eyes";
/** The neutral reaction on an ask that ended with no post from us, when _closeout.json names none. */
export const DEFAULT_SETTLED = "heavy_minus_sign";

const emojiOr = (v, fallback) => (typeof v === "string" && v ? v : fallback);
const modelOf = (config) => (typeof config.model === "string" ? config.model : undefined);
const sameMsg = (a, b) => a.channel === b.channel && a.ts === b.ts;

/**
 * The start reaction that still stands on a message: its newest `ack` line
 * that landed, unless a final reaction (a close-out's, or a settle that
 * reacted) was recorded for the message at or after it. Null otherwise.
 */
export function openAck(roots, source) {
  let ack = null;
  const lines = [].concat(roots).flatMap((root) => readLedger(root));
  for (const r of lines) if (r.type === "ack" && r.ok === true && sameMsg(r, source) && (!ack || String(r.at) > String(ack.at))) ack = r;
  if (!ack) return null;
  for (const r of lines) {
    if (r.type === "settled" && r.reacted === true && sameMsg(r, source) && String(r.at) >= String(ack.at)) return null;
    if (r.type === "closeout" && String(r.closed_at) >= String(ack.at) && (r.reacted ?? []).some((x) => sameMsg(x, source) && (x.stage ?? "final") === "final")) return null;
  }
  return ack;
}

/** Settles tried for this standing start reaction, reacted or not. */
export function settleAttempts(roots, ack) {
  let n = 0;
  for (const root of [].concat(roots)) for (const r of readLedger(root)) if (r.type === "settled" && sameMsg(r, ack) && String(r.at) >= String(ack.at)) n++;
  return n;
}

/**
 * Every message still showing our start reaction with no final one after
 * it: { channel, ts, emoji, at, refs }, oldest first. Read from the ledger
 * alone, no network.
 */
export function danglingAcks(roots) {
  const seen = new Map();
  for (const root of [].concat(roots)) for (const r of readLedger(root)) if (r.type === "ack" && r.ok === true) seen.set(`${r.channel}:${r.ts}`, { kind: "slack", channel: r.channel, ts: r.ts });
  const out = [];
  for (const s of seen.values()) {
    const ack = openAck(roots, s);
    if (ack) out.push({ channel: s.channel, ts: s.ts, emoji: ack.emoji, at: ack.at, refs: refsOfSource(roots, s) });
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/**
 * Starts the claim on a PR asked for in Slack: the start reaction
 * (`reactions.start` in _closeout.json, default eyes) on every asking message
 * not already showing it, and an `ack` line per message, landed or not. The
 * reviews loop calls this when it dispatches the review (its act.on_dispatch
 * runs `hud loop sources <ref> --start`), so an ask that is held, skipped or
 * never started shows no claim. A PR with no source reacts nothing, and a
 * message that already got its final reaction is not claimed again.
 *
 *   run(argv) -> { status, out } (or a promise of it)
 */
export async function ackStart({ root, roots = [root], ref, run, now = new Date(), config = closeoutConfig(root) }) {
  const r = normRef(ref);
  if (!r) throw new Error(`not a pull request ref: ${JSON.stringify(ref)}`);
  const emoji = emojiOr(config.reactions?.start, DEFAULT_START);
  const out = [];
  for (const s of sourcesFor(roots, r)) {
    // Already claimed, or already closed out (a follow-up or a re-review
    // of a PR whose ask got its final reaction claims nothing again).
    if (s.kind !== "slack" || openAck(roots, s) || reactedAt(roots, s, "final")) continue;
    let res;
    try {
      res = reactOutcome(await run(reactArgv({ channel: s.channel, ts: s.ts, emoji, model: modelOf(config) })));
    } catch (e) {
      res = { ok: false, detail: e.message };
    }
    const rec = { type: "ack", ref: r, kind: "slack", channel: s.channel, ts: s.ts, emoji, ok: res.ok, ...(res.ok ? {} : { detail: res.detail }), at: now.toISOString() };
    append(root, rec);
    out.push(rec);
  }
  return out;
}

const IN_FLIGHT = ["running", "queued", "settling"];
const ENDED = { MERGED: "merged", CLOSED: "closed", NOT_FOUND: "not found" };

/**
 * Whether an ask still showing our start reaction has settled, and how, per
 * PR it asked for:
 *
 *   posted       a close-out recorded since the start reaction
 *   in review    the reviews loop holds it running (or about to): no gh read
 *   deadletter / skipped   the reviews loop gave it up: settled, no post
 *   merged / closed / not found   the PR ended before we posted
 *   open / unread   still ours to post, or gh gave no answer: waits
 *
 * Settled when nothing waits and at least one PR got no post from us (a
 * message whose PRs were all posted is close-out's). `kind` is the reaction
 * a settle adds: `settled` when nothing was posted, else close-out's final
 * rule (approve when each post approved and every other PR merged, comment
 * otherwise).
 *
 *   statusOf(ref) -> the reviews loop's item status, or null
 *   prState(ref)  -> OPEN | MERGED | CLOSED | NOT_FOUND | null
 */
export async function askOutcome(roots, source, { statusOf = () => null, prState = async () => null } = {}) {
  const ack = openAck(roots, source);
  if (!ack) return { settled: false, kind: null, refs: [] };
  const refs = [];
  let waiting = false;
  for (const q of refsOfSource(roots, { kind: "slack", channel: source.channel, ts: source.ts })) {
    const posted = closeoutFor(roots, q);
    if (posted && String(posted.closed_at) >= String(ack.at)) {
      refs.push({ ref: q, how: "posted", event: posted.event ?? null });
      continue;
    }
    let st = null;
    try {
      st = statusOf(q) ?? null;
    } catch {
      st = null;
    }
    if (IN_FLIGHT.includes(st)) {
      waiting = true;
      refs.push({ ref: q, how: "in review" });
      continue;
    }
    if (st === "deadletter" || st === "skipped") {
      refs.push({ ref: q, how: st });
      continue;
    }
    let pr = null;
    try {
      pr = await prState(q);
    } catch {
      pr = null;
    }
    if (ENDED[pr]) refs.push({ ref: q, how: ENDED[pr] });
    else {
      waiting = true;
      refs.push({ ref: q, how: pr === "OPEN" ? "open" : "unread" });
    }
  }
  const unposted = refs.filter((x) => x.how !== "posted");
  const settled = !waiting && unposted.length > 0;
  if (!settled) return { settled, kind: null, refs, ack };
  const posted = refs.filter((x) => x.how === "posted");
  const kind = !posted.length ? "settled" : posted.every((x) => reactionFor(x.event) === "approve") && unposted.every((x) => x.how === "merged") ? "approve" : "comment";
  return { settled, kind, refs, ack };
}

/**
 * Closes out an ask that ended with no post from us, so it stops looking
 * claimed: removes our start reaction (only with `remove_tool` in
 * _closeout.json, naming the Slack MCP tool that removes a reaction; the
 * connector exposes none by default, so without it the start reaction stays
 * and the record says so), then adds one reaction, `reactions.settled`
 * (default heavy_minus_sign) for kind `settled`, else `reactions.<kind>`.
 * Writes a `settled` line either way. A message with no standing start
 * reaction gets nothing: returns null.
 */
export async function settleAsk({ root, roots = [root], source, kind = "settled", reason = null, run, now = new Date(), config = closeoutConfig(root) }) {
  const ack = openAck(roots, source);
  if (!ack) return null;
  const refs = refsOfSource(roots, { kind: "slack", channel: source.channel, ts: source.ts });
  const tool = typeof config.remove_tool === "string" && config.remove_tool ? config.remove_tool : null;
  const once = async (argvOf) => {
    try {
      return reactOutcome(await run(argvOf()));
    } catch (e) {
      return { ok: false, detail: e.message };
    }
  };
  let removed = false;
  let removeReason = null;
  if (tool) {
    const res = await once(() => unreactArgv({ channel: source.channel, ts: source.ts, emoji: ack.emoji, tool, model: modelOf(config) }));
    removed = res.ok;
    if (!res.ok) removeReason = res.detail;
  } else removeReason = `no remove_tool in loops/${CLOSEOUT_CONFIG}: the :${ack.emoji}: stays beside the settled reaction`;
  const emoji = kind === "settled" ? emojiOr(config.reactions?.settled, DEFAULT_SETTLED) : emojiOr(config.reactions?.[kind], null);
  let reacted = false;
  let failed = null;
  if (!emoji) failed = `no reactions.${kind} in loops/${CLOSEOUT_CONFIG}`;
  else {
    const res = await once(() => reactArgv({ channel: source.channel, ts: source.ts, emoji, model: modelOf(config) }));
    reacted = res.ok;
    if (!res.ok) failed = res.detail;
  }
  const rec = {
    type: "settled",
    ref: refs[0] ?? ack.ref,
    refs,
    channel: source.channel,
    ts: source.ts,
    kind,
    emoji,
    reason,
    removed,
    ...(removeReason ? { remove_reason: removeReason } : {}),
    reacted,
    ...(failed ? { failed } : {}),
    at: now.toISOString(),
  };
  append(root, rec);
  return rec;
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
