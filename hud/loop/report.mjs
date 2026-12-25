// hud loop: reading what the loops know, for a person or a card. status and
// --rows, stats over the act ledger, pending (what waits on the operator,
// checked now) and its audit, and the warnings a loop's config or discover
// leaves. Reads trees and stores; writes nothing.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { readStores } from "../tree.mjs";
import { closeoutConfig, closeoutFor, normRef, openAck, permalinkOf, reactedAt, refsOfSource, sourcesFor } from "../review-sources.mjs";
import { standingMisses } from "../closeout-missed.mjs";
import {
  DAY_MS,
  DEFAULTS_FILE,
  HOLD_DETAIL,
  MACHINERY,
  MIN,
  NEEDS_FULL_REVIEW,
  OTHER,
  doneFor,
  fill,
  hasAwaiting,
  isObject,
  listLoops,
  loadDef,
  loadDefaults,
  localDay,
  loopsDir,
  pendingKinds,
  strList,
} from "./config.mjs";
import { awaitingMark, discoverWaitLine, globFiles, median, readActs, readDiscoverWait, readState, stateFile } from "./state.mjs";
import { followupCutoff, isClosed, isFresh, prState, readSnapshot, snapshotLine, waitingFromSnapshot } from "./snapshot.mjs";
import { fallbackStatusLine, outcomeFallbacks } from "./fallbacks.mjs";
import { diagLine } from "./timeout-diag.mjs";

// ------------------------------------------------------------------ reading

/**
 * Where loops are read from: this tree, and with `stores`, every read-only
 * store too (another machine's synced tree, say), each named by its store.
 * A loop runs on one machine; this is how the others see it.
 */
export function treesFor(root, { stores = false, listStores = (r) => readStores(r).stores } = {}) {
  return [{ root, store: null }, ...(stores ? listStores(root).map((st) => ({ root: st.path, store: st.name })) : [])];
}

/** One row per item, for the card and --rows: the lane, the state and why. */
export function rows(root, names, opts = {}) {
  const out = [];
  for (const tree of treesFor(root, opts)) {
    for (const name of names ?? listLoops(tree.root)) {
      if (!fs.existsSync(path.join(loopsDir(tree.root), `${name}.json`)) && !fs.existsSync(stateFile(tree.root, name))) continue;
      out.push(...rowsOf(tree, name));
    }
  }
  return out;
}

function rowsOf(tree, name) {
  const out = [];
  {
    const s = readState(tree.root, name);
    for (const [id, r] of Object.entries(s.items)) {
      out.push({
        loop: name,
        store: tree.store,
        id,
        lane: r.lane ?? OTHER,
        status: r.status,
        title: r.title ?? null,
        url: r.url ?? null,
        reason: r.reason ?? null,
        attention: r.attention ?? null,
        attempts: r.attempts ?? 0,
        session: r.session ?? null,
        started: r.started ?? null,
        finished: r.finished ?? null,
        next_at: r.next_at ?? null,
        picked: r.picked ?? null,
        dispatched_today: s.dispatched_today ?? 0,
        last_tick: s.last_tick?.at ?? null,
      });
    }
  }
  return out;
}

/**
 * What `status` says about passes beyond the last one's time: a pass under
 * way (discover and requests can take minutes), the acts running (which a
 * pass never waits on), and a last pass older than the loop's own rhythm
 * explains, which means the loop is not running.
 */
const STALE_PASS_MIN = 30;

export function tickNotes(s, def, now = new Date(), { waiting = false } = {}) {
  const out = [];
  const ago = (iso) => Math.round((now.getTime() - Date.parse(iso)) / MIN);
  const running = Object.values(s.items ?? {}).filter((r) => r.status === "running").length;
  const inProgress = s.tick_in_progress?.at;
  // Discover is stopped at 5m; a pass far past that is one whose process died.
  if (inProgress && ago(inProgress) <= STALE_PASS_MIN) out.push(`a pass is under way, started ${inProgress} (${ago(inProgress)}m ago): its discover and requests are still running`);
  else if (inProgress) out.push(`a pass started ${inProgress} (${ago(inProgress)}m ago) never finished: the loop may have stopped (hud job status ${def?.name ?? s.name})`);
  if (running) out.push(`${running} act${running === 1 ? "" : "s"} running; a pass never waits on them`);
  const t = s.last_tick;
  // A standing discover wait explains an old last pass: passes skip until it ends.
  if (def && t?.at && !inProgress && !waiting) {
    const late = now.getTime() - Date.parse(t.at) - def.every - (t.took_ms ?? 0);
    if (late > Math.max(def.every, 5 * MIN)) out.push(`the last pass is ${ago(t.at)}m old, past its every of ${def.every / MIN}m, and none is under way: is the loop's job running? (hud job status ${def.name})`);
  }
  return out;
}

/**
 * Today's spend in a person's words, or null for a loop that neither reads a
 * cost nor has a budget: "spend today: $X of $Y" with caps.usd_per_day, else
 * "$X"; "not reported" when no act reported a cost today, which is not $0.
 * Acts the budget charged at their --max-budget-usd, having reported
 * nothing, are in $X and said apart.
 */
export function spendLine(state, def, now = new Date()) {
  const cap = def.caps.usd_per_day ?? null;
  if (!def.act.cost_field && cap === null) return null;
  const day = localDay(now, def.hours?.tz);
  const s = state.spend?.day === day ? state.spend : null;
  const usd = s && (s.reported || s.estimated || s.usd) ? s.usd ?? 0 : null;
  const of = cap !== null ? ` of $${cap.toFixed(2)}` : "";
  const extra = `${s?.estimated ? `, ${s.estimated} act(s) charged at their budget (no cost reported)` : ""}${s?.unreported ? `, ${s.unreported} act(s) not reported` : ""}`;
  const held = cap !== null && state.budget_notified_day === day ? "; budget reached, new acts held until tomorrow" : "";
  return usd === null ? `spend today: not reported${cap !== null ? ` (budget $${cap.toFixed(2)})` : ""}${extra}${held}` : `spend today: $${usd.toFixed(2)}${of}${extra}${held}`;
}

/** How many timeout-killed acts `status` shows, newest last. */
const TIMEOUT_DIAG_SHOWN = 3;

export function statusText(root, name, store = null, now = new Date()) {
  const { def, errors } = loadDef(root, name);
  const s = readState(root, name);
  const out = [`# ${name}${store ? ` (on ${store})` : ""}${def ? ` — ${def.title}` : ""}`];
  if (errors.length) out.push(`invalid:\n  ${errors.join("\n  ")}`);
  if (def?.inherited?.length) out.push(`from ${DEFAULTS_FILE}: ${def.inherited.join(", ")}`);
  for (const w of loadDefaults(root).errors) out.push(`warning: ${w}`);
  for (const w of configWarnings(root, name)) out.push(`warning: ${w}`);
  const yours = Object.values(s.items).filter((r) => r.status === "held" && r.hold_kind === "you").length;
  if (yours) out.push(`${yours} held for you as of the last tick; \`hud loop pending\` checks them now`);
  if (def) out.push(`caps: ${s.dispatched_today ?? 0}/${def.caps.per_day} today, ${def.oldest ? `${s.oldest_today ?? 0}/${def.oldest.per_day} oldest slots, ` : ""}${def.caps.per_item_per_day ? `${def.caps.per_item_per_day} per item a day, ` : ""}${def.caps.concurrent} at once, ${def.caps.attempts} attempts; every ${def.every / MIN}m${def.quiet ? `, ${def.quiet / MIN}m quiet` : ""}${def.other === "hold" ? ", other held" : ""}${def.hours ? `, ${def.hours.from}-${def.hours.to} on days ${def.hours.days.join(",")}` : ""}`);
  const sp = def ? spendLine(s, def, now) : null;
  if (sp) out.push(sp);
  const t = s.last_tick;
  out.push(t ? `last tick ${t.at}: found ${t.found}, dispatched ${t.dispatched}${t.in_hours ? "" : " (outside hours)"}${typeof t.took_ms === "number" ? `, took ${Math.round(t.took_ms / 1000)}s` : ""}` : "never ticked");
  const wait = readDiscoverWait(root, name, now);
  if (wait) out.push(discoverWaitLine(wait, now));
  const snap = readSnapshot(root, name);
  if (snap) out.push(snapshotLine(snap, now));
  // Fallbacks taken today (fallbacks.jsonl): this loop's own, and the review
  // skill's on this loop's items. Nothing when there were none.
  const fb = fallbackStatusLine(root, name, Object.keys(s.items), { now, tz: def?.hours?.tz ?? null });
  if (fb) out.push(fb);
  out.push(...tickNotes(s, def, now, { waiting: Boolean(wait) }));
  const asks = unpostedAsks(root, name);
  if (asks.length) {
    const dangling = asks.filter((a) => a.dangling).length;
    out.push("", `## asks with no post from us: ${asks.length} (${dangling} dangling ack${dangling === 1 ? "" : "s"})`);
    for (const a of asks) out.push(`- ${a.channel} ${a.ts}  ${a.unposted.map((u) => `${u.ref}${u.status ? ` (${u.status})` : ""}`).join(", ")}${a.ack ? `  [our :${a.ack}: still on it]` : ""}${a.permalink ? `  ${a.permalink}` : ""}`);
  }
  // Acts the timeout killed, with what each was doing then: a hang of a
  // new kind shows here the first time, not as one more empty log.
  const killed = readActs(root, name).filter((a) => isObject(a.timeout_diag)).slice(-TIMEOUT_DIAG_SHOWN);
  if (killed.length) out.push("", `## killed at timeout (last ${killed.length})`, ...killed.map(diagLine));
  const lanes = def ? [...def.lanes.map((l) => l.name), OTHER] : [];
  // A held item whose pull request the snapshot shows merged or closed waits
  // on nothing; the next pass forgets it.
  const items = Object.entries(s.items).filter(([id, r]) => !(snap && r.status === "held" && isClosed(snap, id)));
  for (const lane of [...lanes, ...new Set(items.map(([, r]) => r.lane).filter((l) => !lanes.includes(l)))]) {
    const inLane = items.filter(([, r]) => (r.lane ?? OTHER) === lane);
    if (!inLane.length) continue;
    out.push("", `## ${lane} (${inLane.length})`);
    for (const [id, r] of inLane) out.push(`- ${r.status.padEnd(10)} ${id}${r.title ? `  ${r.title}` : ""}${r.picked === "oldest" && r.status === "running" ? "  [oldest slot]" : ""}${r.done_by ? `  (done on ${r.done_by})` : ""}${r.reason ? `  — ${r.reason}` : ""}${r.attention ? `  [${r.attention}]` : ""}`);
  }
  return out.join("\n");
}

/**
 * A watch loop's asks whose PRs got no post from us: every request done mark
 * under watch/<name>/done/ that queued PRs, minus the PRs a close-out
 * recorded, minus asks already closed out (a final reaction, or a settle that
 * reacted). Each names the PRs still unposted with the status a loop on this
 * tree holds for them, and whether our start reaction still stands on it
 * (`ack`, its emoji). `dangling` is an ask showing our start reaction while
 * no loop is reviewing any of its PRs: claimed, and nobody working it. Reads
 * the tree only; no network. Empty for a loop that is not a watch.
 */
export function unpostedAsks(root, name) {
  const dir = path.join(root, "watch", name, "done");
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  // What the loops on this tree hold for each PR, by its lowercased ref.
  const statusByRef = new Map();
  for (const n of listLoops(root)) {
    for (const [id, rec] of Object.entries(readState(root, n).items ?? {})) {
      const k = normRef(id)?.toLowerCase();
      if (k && typeof rec?.status === "string") statusByRef.set(k, rec.status);
    }
  }
  const config = closeoutConfig(root);
  const out = [];
  for (const f of files) {
    let mark;
    try {
      mark = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    } catch {
      continue;
    }
    if (mark?.kind !== "request" || !Array.isArray(mark.refs) || !mark.refs.length || !mark.channel || !mark.ts) continue;
    const source = { kind: "slack", channel: String(mark.channel), ts: String(mark.ts) };
    const ack = openAck([root], source);
    if (!ack && reactedAt([root], source, "final")) continue;
    const unposted = mark.refs
      .map((r) => normRef(r))
      .filter((r) => r && !closeoutFor([root], r))
      .map((r) => ({ ref: r, status: statusByRef.get(r.toLowerCase()) ?? null }));
    if (!unposted.length) continue;
    const reviewing = unposted.some((u) => ["running", "queued", "settling"].includes(u.status));
    out.push({ channel: source.channel, ts: source.ts, permalink: permalinkOf(source, config), unposted, ack: ack?.emoji ?? null, dangling: Boolean(ack) && !reviewing });
  }
  return out;
}

// ------------------------------------------------------------------ stats

export const STATS_SCHEMA = "hud.loop-stats/1";
const STATS_WINDOWS = [
  ["24h", DAY_MS],
  ["7d", 7 * DAY_MS],
];

/**
 * A loop's last 24 hours and 7 days, from what it already keeps. Sources,
 * per number:
 *
 *   started        ledger acts whose `started` is in the window, plus acts
 *                  running now (state.json) that started in it
 *   done, failed,  ledger outcomes of acts settled in the window; triage
 *   deadletter,    skips are ledger lines too (outcome triage-skip)
 *   triage_skips
 *   posted         done acts whose done mark, read now, no longer matches
 *                  done.awaiting (the result left the operator's hands);
 *                  null when the loop has no done.awaiting. A mark a later
 *                  act rewrote is read as it is now
 *   verdicts       the done mark's `verdict`, read now, per done act
 *   spend          the ledger's cost_usd: acts and triage that reported a
 *                  cost; `unreported` counts acts that did not; `charged`
 *                  and `charged_usd` count those the budget charged their
 *                  --max-budget-usd instead, kept apart. Never a
 *                  price-table estimate: tokens are not dollars
 *   per_item       reported spend summed by item id
 *   median_minutes start to settle, over done acts
 *   modes          the triage mode each act ran in
 */
export function stats(root, name, { now = new Date() } = {}) {
  const { def } = loadDef(root, name);
  const acts = readActs(root, name);
  const state = readState(root, name);
  const t = now.getTime();
  const at = (iso) => Date.parse(iso ?? "");
  const aw = def?.done?.awaiting ?? null;
  const markOf = (a) => {
    if (!a.mark) return null;
    try {
      const data = JSON.parse(fs.readFileSync(path.resolve(root, a.mark), "utf8"));
      return isObject(data) ? data : null;
    } catch {
      return null;
    }
  };
  const awaits = (data) =>
    Object.entries(aw.equals).every(([k, v]) => {
      const want = Array.isArray(v) ? v : [v];
      // A templated value cannot be filled without the act's vars: no match.
      return want.some((w) => !(typeof w === "string" && w.includes("{")) && data[k] === w);
    });
  const windows = {};
  for (const [label, ms] of STATS_WINDOWS) {
    const since = t - ms;
    const inWindow = (iso) => {
      const x = at(iso);
      return !Number.isNaN(x) && x >= since && x <= t;
    };
    const settled = acts.filter((a) => inWindow(a.settled));
    const runs = settled.filter((a) => a.outcome !== "triage-skip");
    const done = runs.filter((a) => a.outcome === "done");
    const runningNow = Object.values(state.items).filter((r) => r.status === "running" && inWindow(r.started)).length;
    const started = acts.filter((a) => a.outcome !== "triage-skip" && inWindow(a.started)).length + runningNow;
    let posted = aw ? 0 : null;
    let unknownMarks = 0;
    const verdicts = {};
    const seen = new Set();
    for (const a of done) {
      const key = `${a.id}@${a.generation}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const data = markOf(a);
      if (!data) {
        unknownMarks++;
        continue;
      }
      if (typeof data.verdict === "string") verdicts[data.verdict] = (verdicts[data.verdict] ?? 0) + 1;
      if (aw && !awaits(data)) posted++;
    }
    const reported = settled.filter((a) => typeof a.cost_usd === "number");
    // Charged at their budget, having reported nothing: an estimate, kept
    // apart from reported dollars.
    const chargedAt = settled.filter((a) => typeof a.cost_usd !== "number" && typeof a.cost_charged_usd === "number");
    const usd = Math.round(reported.reduce((n, a) => n + a.cost_usd, 0) * 1e6) / 1e6;
    const perItem = {};
    for (const a of reported) perItem[a.id] = Math.round(((perItem[a.id] ?? 0) + a.cost_usd) * 1e6) / 1e6;
    const items = Object.keys(perItem).length;
    const minutes = done.map((a) => (at(a.settled) - at(a.started)) / MIN).filter((m) => Number.isFinite(m) && m >= 0);
    const med = median(minutes);
    const modes = {};
    for (const a of settled) if (a.mode) modes[a.mode] = (modes[a.mode] ?? 0) + 1;
    windows[label] = {
      started,
      done: done.length,
      failed: runs.filter((a) => a.outcome === "failed").length,
      deadletter: runs.filter((a) => a.outcome === "deadletter").length,
      triage_skips: settled.length - runs.length,
      posted,
      marks_unreadable: unknownMarks,
      verdicts,
      spend: {
        usd: reported.length ? usd : null,
        reported: reported.length,
        unreported: runs.filter((a) => typeof a.cost_usd !== "number" && typeof a.cost_charged_usd !== "number").length,
        charged: chargedAt.length,
        charged_usd: chargedAt.length ? Math.round(chargedAt.reduce((n, a) => n + a.cost_charged_usd, 0) * 1e6) / 1e6 : null,
      },
      per_item: perItem,
      usd_per_item: items ? Math.round((usd / items) * 1e4) / 1e4 : null,
      median_minutes: med === null ? null : Math.round(med * 10) / 10,
      modes,
    };
  }
  return { schema: STATS_SCHEMA, loop: name, at: now.toISOString(), budget_usd_per_day: def?.caps.usd_per_day ?? null, today: def ? spendLine(state, def, now) : null, warnings: def ? costWarnings(root, name, def) : [], windows };
}

/** stats() as lines for a person. */
export function statsText(doc) {
  const out = [`# ${doc.loop}: stats, from loops/${doc.loop}/acts.jsonl and state.json (as of ${doc.at})`];
  if (doc.today) out.push(doc.today);
  for (const w of doc.warnings ?? []) out.push(`warning: ${w}`);
  const mix = (o) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(", ");
  for (const [label, w] of Object.entries(doc.windows)) {
    out.push("", `## last ${label}`);
    out.push(`started ${w.started}; done ${w.done}, failed ${w.failed}, gave up ${w.deadletter}, skipped by triage ${w.triage_skips}`);
    out.push(`posted ${w.posted === null ? "not tracked (no done.awaiting)" : w.posted}${w.marks_unreadable ? ` (${w.marks_unreadable} done mark(s) gone or unreadable)` : ""}${Object.keys(w.verdicts).length ? `; verdicts ${mix(w.verdicts)}` : ""}`);
    out.push(`spend ${w.spend.usd === null ? "not reported" : `$${w.spend.usd.toFixed(2)} from ${w.spend.reported} report(s)`}${w.spend.charged ? `, ${w.spend.charged} act(s) charged $${w.spend.charged_usd.toFixed(2)} at their budget (no cost reported)` : ""}${w.spend.unreported ? `, ${w.spend.unreported} act(s) not reported` : ""}${w.usd_per_item !== null ? `; $${w.usd_per_item.toFixed(2)} per item over ${Object.keys(w.per_item).length}` : ""}`);
    const top = Object.entries(w.per_item).sort((a, b) => b[1] - a[1]).slice(0, 5);
    for (const [id, usd] of top) out.push(`  $${usd.toFixed(2)}  ${id}`);
    out.push(`median start to done ${w.median_minutes === null ? "n/a" : `${w.median_minutes}m`}${Object.keys(w.modes).length ? `; modes ${mix(w.modes)}` : ""}`);
  }
  return out.join("\n");
}

// ------------------------------------------------------------------ pending

export const PENDING_SCHEMA = "hud.loop-pending/1";
// A check's exit status: 0 still waiting, HANDLED the operator no longer has
// anything to do (posted, closed, moved on); anything else, or no answer
// within CHECK_TIMEOUT, could not tell.
export const HANDLED = 3;
const CHECK_TIMEOUT = 30_000;

/** Runs a check's argv; resolves `{code, out}`, code null when it could not run or timed out. */
function execCheck(argv, { cwd, env }) {
  return new Promise((resolve) => {
    const [cmd, ...args] = argv;
    execFile(cmd, args, { cwd, env, timeout: CHECK_TIMEOUT, encoding: "utf8" }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
      const line = (t) => String(t ?? "").trim().split("\n").pop();
      resolve({ code, out: code === 0 || code === HANDLED ? line(stdout) : line(stderr) || err?.message || "" });
    });
  });
}

/**
 * Everything the loops hold for the operator, checked now rather than read
 * from the last pass. Looks across this tree and every read-only store, so a
 * machine that runs no loop sees the one that does. Three kinds:
 *
 *   awaiting    the act finished and its result waits on the operator
 *               (done.awaiting): read from the done mark now for every item
 *               of a loop with done.awaiting, whatever its recorded status,
 *               so an act that ended since the last pass, or an item
 *               discover holds for some other reason, is not missed; then,
 *               with done.awaiting.check, confirmed by that command, so a
 *               result handled since (posted by hand, say) drops off; a
 *               follow-up that escalated to FULL REVIEW, whose full review
 *               has not run, is `full_review`: it needs that review, not a post
 *   held        held for one of `kinds` by discover's own hold; a team hold
 *               is labelled with who reviewed and which team it waits on;
 *               one from a loop whose job is off is marked `stale`
 *   deadletter  the act gave up; nothing retries it until it changes
 *   fallback    the review skill recorded a fallback that changed what was
 *               posted (fallbacks.jsonl: a gate downgrade or hold, a render
 *               that fell back), not yet answered: no post at that head
 *               since, the pull request not merged or closed (see
 *               fallbackAnswered)
 *
 * `kinds` defaults to _defaults.json's pending_kinds, else PENDING_KINDS
 * (you and team). The guarantee, which `audit` checks: every rendered,
 * unposted result at the current generation of an item a loop knows is
 * listed.
 *
 * A check that cannot tell keeps the item, marked `unverified`, rather than
 * hide work. Reads only: nothing here writes a tree or a store.
 */
export async function pending(root, { kinds, check = true, listStores, runCheck = execCheck, now = new Date() } = {}) {
  // The loop's own limits (a budget hold, a triage skip) are listed by
  // default; an explicit --kind lists them only when it names them.
  const explicit = Array.isArray(kinds) && kinds.length > 0;
  kinds ??= pendingKinds(root);
  const showLimit = (k) => !explicit || kinds.includes(k);
  const trees = treesFor(root, { stores: true, listStores });
  // A loop runs on one machine; where several trees carry its state, the one
  // that ticked last is the live one.
  const live = new Map();
  for (const tree of trees) {
    for (const name of listLoops(tree.root)) {
      const s = readState(tree.root, name);
      const at = s.last_tick?.at ?? "";
      if (!live.has(name) || at > live.get(name).at) live.set(name, { tree, at, state: s });
    }
  }
  const items = [];
  const checks = [];
  const freshSnaps = [];
  for (const [name, { tree, state }] of [...live].sort(([a], [b]) => a.localeCompare(b))) {
    const { def } = loadDef(tree.root, name);
    // A loop whose job is off refreshes none of its holds: each is the view
    // of its last pass, kept and marked rather than hidden (see loopOffSince).
    const off = loopOffSince(tree.root, name, state);
    // Discovery's snapshot of the loop's pull requests, when it is fresh
    // (younger than twice the loop's every): what GitHub said minutes ago
    // answers here instead of a call per row.
    const snapRead = readSnapshot(tree.root, name);
    const snap = def && isFresh(snapRead, def.every, now) ? snapRead : null;
    if (snap) freshSnaps.push(snap);
    for (const [id, rec] of Object.entries(state.items)) {
      // A merged or closed pull request leaves nothing to do: its rendered
      // result, its hold or its give-up drops out.
      if (snap && isClosed(snap, id)) continue;
      const base = { loop: name, store: tree.store, id, url: rec.url ?? null, title: rec.title ?? null, head: rec.vars?.head ?? null, verdict: null, since: rec.finished ?? null, reason: rec.reason ?? null, hold_kind: rec.hold_kind ?? null, checked: null, unverified: null };
      // The done mark is asked first, whatever the record says. The record
      // is the last pass's (or the last settle's) view: an act that ended
      // since, a state written before the settle marked holds, or an item
      // discover holds for another reason (a team hold, checks running) all
      // leave a rendered, unposted result behind a status that is not
      // `held`+`awaiting`. Read-only: the record is not changed here.
      const mark = def?.done && hasAwaiting(def) ? findAwaiting(trees, tree, def, rec, id) : null;
      if (mark && kinds.includes(mark.hold_kind)) {
        const row = { ...base, kind: "awaiting", hold_kind: mark.hold_kind, reason: mark.awaiting, verdict: typeof mark.data.verdict === "string" ? mark.data.verdict : null, head: base.head ?? (typeof mark.data.head === "string" ? mark.data.head : null), since: fileTime(mark.file) ?? base.since };
        // A follow-up that escalated to FULL REVIEW, whose full review has
        // not run for this generation: what it needs is that review, which
        // the loop runs within its caps, or now on request; not a post.
        if (mark.data.mode === "followup" && (mark.data.escalates === true || mark.data.verdict === "FULL REVIEW") && rec.full_review !== rec.generation) {
          Object.assign(row, { full_review: true, reason: NEEDS_FULL_REVIEW, label: `${NEEDS_FULL_REVIEW} (\`hud loop request ${name} ${id}\`); the follow-up drafted FULL REVIEW` });
        }
        items.push(row);
        queueCheck(row, mark, rec, tree, def, snap);
        continue;
      }
      if (rec.status === "deadletter") {
        items.push({ ...base, kind: "deadletter" });
        continue;
      }
      if (rec.status === "held" && rec.hold_kind === "budget") {
        if (showLimit("budget")) items.push({ ...base, kind: "held", label: rec.reason ?? null, ...(off ? { stale: { since: off } } : {}) });
        continue;
      }
      if (rec.status === "skipped" && rec.triage?.mode === "skip") {
        if (showLimit("triage")) items.push({ ...base, kind: "triage", hold_kind: "triage", since: rec.triage.at ?? base.since });
        continue;
      }
      // A record held as awaiting whose mark no longer says so: the mark
      // moved on (posted through the review tools), so nothing waits.
      if (rec.status !== "held" || rec.awaiting || !kinds.includes(rec.hold_kind ?? "")) continue;
      // discover's own words for the hold, not a later reason (outside the
      // lanes, say) laid over it, and who it is about when discover said.
      const detail = Object.fromEntries(HOLD_DETAIL.map((k) => [k, typeof rec[k] === "string" ? rec[k] : null]));
      items.push({ ...base, kind: "held", reason: rec.hold ?? rec.reason ?? null, ...detail, label: holdLabel(rec), ...(off ? { stale: { since: off } } : {}) });
    }
  }
  // With done.awaiting.check, the command confirms the row still waits now:
  // exit 0 yes, HANDLED no (it drops), anything else keeps it unverified.
  function queueCheck(row, mark, rec, tree, def, snap) {
    const awCheck = doneFor(def, recVars(rec, row.id)).awaiting?.check;
    // The snapshot settles what it can: closed, moved on or posted at this
    // head drops the row; open at this head with nothing posted is checked.
    // A follow-up is settled only by a review after its draft, dated from
    // its own done mark; without a usable date the snapshot cannot tell and
    // the check below decides.
    const followup = mark.data?.mode === "followup" || recVars(rec, row.id).mode === "followup";
    const known = snap ? waitingFromSnapshot(snap, row.id, row.head, followup ? { after: followupCutoff(mark.data) } : {}) : null;
    if (known && !known.waiting) {
      row.handled = known.why;
      return;
    }
    if (!check || !awCheck) return;
    if (known?.waiting) {
      row.checked = true;
      return;
    }
    let argv;
    try {
      argv = awCheck.map((a) => fill(a, { ...recVars(rec, row.id), machinery: MACHINERY, root: tree.root, mark: mark.file, run: path.dirname(mark.file) }));
    } catch (e) {
      row.unverified = `the check could not be filled: ${e.message}`;
      return;
    }
    checks.push(
      runCheck(argv, { cwd: tree.root, env: { ...process.env, HUD_ROOT: tree.root } }).then(({ code, out }) => {
        if (code === 0) row.checked = true;
        else if (code === HANDLED) row.handled = out || "handled";
        else row.unverified = out || "the check could not tell";
      }),
    );
  }
  await Promise.all(checks);
  // One row per item: several loops can hold the same one. The row that says
  // most wins (a result to act on, then a give-up, then a hold), naming every
  // loop that has it.
  const RANK = { awaiting: 0, deadletter: 1, held: 2, triage: 3 };
  const byId = new Map();
  // A stale hold says less than a live one of the same kind.
  for (const r of items.filter((r) => !r.handled)) {
    const prev = byId.get(r.id);
    const where = `${r.loop}${r.store ? ` on ${r.store}` : ""}`;
    if (!prev) byId.set(r.id, { ...r, loops: [where] });
    else if (RANK[r.kind] < RANK[prev.kind] || (RANK[r.kind] === RANK[prev.kind] && prev.stale && !r.stale)) byId.set(r.id, { ...r, loops: [where, ...prev.loops] });
    else prev.loops.push(where);
  }
  // Where each was asked for (review-sources.mjs), and whether posting it
  // closed it out: a close-out at the row's head, or after it when the row
  // names none, means nothing waits any more.
  const roots = trees.map((t) => t.root);
  const config = closeoutConfig(root);
  const sourcesOf = (id) => sourcesFor(roots, id).map((s) => ({ ...s, permalink: permalinkOf(s, config) }));
  // A review posted whose close-out never ran (closeout-missed.mjs) still
  // waits: its asking messages got nothing. It stays, with why, until a
  // close-out clears it, whether or not a loop still holds the item.
  const misses = standingMisses(roots);
  const missOf = (m) => ({ reason: m.reason, at: m.at, head: m.head ?? null, review_url: m.review_url ?? null });
  let closed = 0;
  const kept = [];
  for (const r of byId.values()) {
    const k = normRef(r.id)?.toLowerCase();
    const m = k ? misses.get(k) : undefined;
    if (m) {
      misses.delete(k);
      kept.push({ ...r, sources: sourcesOf(r.id), closed_at: null, closeout_missed: missOf(m) });
      continue;
    }
    const c = closeoutFor(roots, r.id);
    if (c && (r.head && c.head ? c.head === r.head : String(c.closed_at) >= String(r.since ?? ""))) {
      closed++;
      continue;
    }
    kept.push({ ...r, sources: sourcesOf(r.id), closed_at: null });
  }
  for (const m of misses.values()) {
    const [, repo, n] = /^(.+)#(\d+)$/.exec(m.ref);
    kept.push({ loop: null, loops: [], store: null, id: m.ref, url: `https://github.com/${repo}/pull/${n}`, title: null, head: m.head ?? null, verdict: null, since: m.at, reason: null, checked: null, unverified: null, kind: "closeout", sources: sourcesOf(m.ref), closed_at: null, closeout_missed: missOf(m) });
  }
  // Fallbacks that changed what was posted: never silent. One row per pull
  // request and head until it is answered; listed unless an explicit --kind
  // leaves `fallback` out.
  if (showLimit("fallback")) {
    for (const f of outcomeFallbacks(roots, { now })) {
      if (fallbackAnswered(f, { roots, snaps: freshSnaps })) continue;
      const [, repo, n] = /^(.+)#(\d+)$/.exec(f.pr);
      kept.push({ loop: null, loops: [], store: null, id: f.pr, url: `https://github.com/${repo}/pull/${n}`, title: null, head: f.head ?? null, verdict: null, since: f.at, reason: `${f.kind}: ${f.reason ?? "no reason recorded"}`, label: f.reason ?? null, checked: null, unverified: null, kind: "fallback", fallback: { kind: f.kind, from: f.from ?? null, to: f.to ?? null, reason: f.reason ?? null, at: f.at, count: f.count }, sources: sourcesOf(f.pr), closed_at: null });
    }
  }
  const byVerdict = {};
  for (const r of kept) if (r.verdict) byVerdict[r.verdict] = (byVerdict[r.verdict] ?? 0) + 1;
  const byKind = {};
  for (const r of kept) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
  // A message that asked for several PRs is one ask: its PRs, and which have
  // no close-out yet. Each PR's row still names it among its sources.
  const asks = new Map();
  for (const r of kept) {
    for (const s of r.sources) {
      const k = `${s.kind}:${s.channel}:${s.ts}`;
      if (asks.has(k)) continue;
      const refs = refsOfSource(roots, s);
      if (refs.length < 2) continue;
      asks.set(k, { channel: s.channel, ts: s.ts, permalink: s.permalink, refs, open: refs.filter((q) => !closeoutFor(roots, q)) });
    }
  }
  return { schema: PENDING_SCHEMA, at: now.toISOString(), kinds, items: kept, asks: [...asks.values()], summary: { total: kept.length, by_kind: byKind, by_verdict: byVerdict, closed } };
}

/**
 * Whether an outcome-changing fallback (fallbacks.jsonl) no longer waits on
 * the operator, judged the way pending judges a result: from a fresh
 * discovery snapshot (merged or closed, its head moved on, or the viewer's
 * review at that head submitted after the fallback), a review run of the
 * pull request recorded posted at that head after it, or a close-out at that
 * head after it. A post from before the fallback (the downgraded COMMENT
 * itself) does not answer it. Reads only.
 */
export function fallbackAnswered(f, { roots, snaps = [] }) {
  const after = (iso) => typeof iso === "string" && iso > f.at;
  for (const snap of snaps) {
    const p = prState(snap, f.pr);
    if (!p) continue;
    if (p.state === "MERGED" || p.state === "CLOSED") return true;
    if (f.head && p.head && p.head !== f.head) return true;
    if (p.viewer && p.reviews.some((r) => r?.author?.login === p.viewer && r?.commit?.oid === f.head && r?.state && r.state !== "PENDING" && after(r.submittedAt))) return true;
  }
  const k = f.pr.toLowerCase();
  for (const root of roots) {
    for (const file of globFiles(root, REVIEW_RUNS)) {
      let data;
      try {
        data = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      if (isObject(data) && `${data.repo}#${data.pr}`.toLowerCase() === k && data.head === f.head && isObject(data.posted) && after(data.posted.at)) return true;
    }
  }
  const c = closeoutFor(roots, f.pr);
  return Boolean(c && c.head && c.head === f.head && after(String(c.closed_at)));
}

// ------------------------------------------------------------------ audit

export const AUDIT_SCHEMA = "hud.loop-pending-audit/1";
/** Where review runs leave their state, in every tree (the review skill's layout). */
export const REVIEW_RUNS = "projects/*/prs/PR-*/raw/state.json";

/** A pull request's state and head through `gh`: `{state, head}`, or `{error}`. One call. */
function ghPrState(repo, pr) {
  return new Promise((resolve) => {
    execFile("gh", ["pr", "view", String(pr), "-R", repo, "--json", "state,headRefOid"], { timeout: CHECK_TIMEOUT, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) return resolve({ error: String(stderr).trim().split("\n").pop() || err.message });
      try {
        const v = JSON.parse(stdout);
        resolve({ state: v.state, head: v.headRefOid });
      } catch (e) {
        resolve({ error: e.message });
      }
    });
  });
}

/**
 * Checks `pending`'s guarantee against the trees themselves: every review
 * run (REVIEW_RUNS, in this tree and every read-only store) whose phase is
 * `rendered` is a candidate; one that `pending` (defaults, without checks)
 * lists as awaiting at the run's head, or that was closed out at that head,
 * is covered. Each candidate left is asked of GitHub once (`prState`): open
 * at the run's head means `pending` hides a review that waits on the
 * operator. No model, no writes; `hidden` non-empty means the list cannot be
 * trusted when empty, and `unknown` lists runs GitHub could not answer for.
 */
export async function audit(root, { listStores, prState = ghPrState, now = new Date() } = {}) {
  const trees = treesFor(root, { stores: true, listStores });
  const roots = trees.map((t) => t.root);
  const doc = await pending(root, { check: false, listStores, now });
  // Listed as a result to act on, or as posted with its close-out missed
  // (the run is handled; what waits is the reaction, and pending says so).
  const listed = new Map(doc.items.filter((r) => r.kind === "awaiting" || r.kind === "closeout").map((r) => [r.id, r]));
  // A mark a loop's done test refuses (a preliminary pass) is not a result.
  const refusals = [];
  for (const name of listLoops(root)) {
    const not = loadDef(root, name).def?.done?.not ?? {};
    const literal = Object.entries(not).filter(([, v]) => typeof v !== "string" || !v.includes("{"));
    if (literal.length) refusals.push(literal);
  }
  const refused = (data) => refusals.some((pairs) => pairs.some(([k, v]) => data[k] === v));
  // Every loop that knows an item, and as what, for saying why it is hidden.
  const known = new Map();
  for (const t of trees) {
    for (const name of listLoops(t.root)) {
      for (const [id, rec] of Object.entries(readState(t.root, name).items)) {
        (known.get(id) ?? known.set(id, []).get(id)).push(`${name}${t.store ? ` on ${t.store}` : ""} (${rec.status}${rec.awaiting ? ", awaiting" : ""})`);
      }
    }
  }
  const byKey = new Map();
  for (const t of trees) {
    for (const file of globFiles(t.root, REVIEW_RUNS)) {
      let data;
      try {
        data = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      if (!isObject(data) || data.phase !== "rendered" || typeof data.repo !== "string" || !data.pr || typeof data.head !== "string" || refused(data)) continue;
      const ref = `${data.repo}#${data.pr}`;
      const key = `${ref}@${data.head}`;
      if (!byKey.has(key)) byKey.set(key, { ref, head: data.head, verdict: typeof data.verdict === "string" ? data.verdict : null, run: file, store: t.store });
    }
  }
  const candidates = [...byKey.values()].sort((a, b) => a.ref.localeCompare(b.ref) || a.head.localeCompare(b.head));
  const covered = [];
  const hidden = [];
  const unknown = [];
  const settled = [];
  for (const c of candidates) {
    const row = listed.get(c.ref);
    const closed = closeoutFor(roots, c.ref);
    if ((row && (!row.head || row.head === c.head)) || (closed && closed.head === c.head)) {
      covered.push({ ...c, by: row ? "pending" : "closeout" });
      continue;
    }
    const [repo] = c.ref.split("#");
    const live = await prState(repo, c.ref.slice(repo.length + 1));
    if (live.error) unknown.push({ ...c, error: live.error });
    else if (live.state !== "OPEN") settled.push({ ...c, why: `the pull request is ${String(live.state).toLowerCase()}` });
    else if (live.head !== c.head) settled.push({ ...c, why: `its head moved to ${String(live.head).slice(0, 8)}` });
    else hidden.push({ ...c, known: known.get(c.ref) ?? [] });
  }
  return { schema: AUDIT_SCHEMA, at: now.toISOString(), candidates: candidates.length, covered, hidden, unknown, settled };
}

/** audit() as lines for a person. */
export function auditText(doc) {
  const out = [`${doc.candidates} rendered run${doc.candidates === 1 ? "" : "s"}: ${doc.covered.length} listed or closed out, ${doc.settled.length} on a closed pull request or an old head, ${doc.hidden.length} hidden, ${doc.unknown.length} unknown`];
  const short = (h) => String(h).slice(0, 8);
  for (const h of doc.hidden) {
    out.push(`  hidden: ${h.ref}  ${h.verdict ?? "result"} at ${short(h.head)}, open at that head, not in hud loop pending`);
    out.push(`      run: ${h.run}${h.store ? ` (on ${h.store})` : ""}`);
    out.push(h.known.length ? `      known to: ${h.known.join(", ")}` : `      outside every loop: \`hud loop request <loop> ${h.ref}\` brings it in`);
  }
  for (const u of doc.unknown) out.push(`  unknown: ${u.ref}  ${u.verdict ?? "result"} at ${short(u.head)}: ${u.error}`);
  if (!doc.hidden.length && !doc.unknown.length) out.push("pending lists every rendered review that still waits");
  return out.join("\n");
}

/**
 * The vars a record's done test is filled from: what the loop kept (the act's
 * vars, the item's fields), its session, and the id; for a state written
 * before records kept the item's fields, the generation stands in for
 * nothing else, so such a record may not fill and is then not provable here
 * (`--audit` finds what that hides).
 */
function recVars(rec, id) {
  return { id, generation: rec.generation, ...(rec.vars ?? {}), ...(rec.session ? { session: rec.session } : {}) };
}

/**
 * The awaiting mark for a record, looked for in its own tree first and then
 * every other: the first that still says it awaits, or null.
 */
function findAwaiting(trees, tree, def, rec, id) {
  const vars = recVars(rec, id);
  for (const t of [tree, ...trees.filter((x) => x !== tree)]) {
    try {
      const m = awaitingMark(t.root, def, vars);
      if (m) return m;
    } catch {
      /* a template the record cannot fill */
    }
  }
  return null;
}

/**
 * When a loop's job went off, as the ISO time its heartbeat says it stopped,
 * or null while it runs or nothing says. The heartbeat is the job runner's
 * (`hud job run`, hud/jobs-run.mjs: `.generated/jobs/<name>.json`, `state:
 * "stopped"` and `stopped` written when the runner ends, which `hud job stop`
 * causes as it disables the unit); read here by path, since the runner imports
 * the loop. A pass recorded after the stop (one run by hand) means the holds
 * are newer than the stop, so they are not stale. A tree with no heartbeat
 * (a store synced without `.generated/`) cannot tell, and says nothing.
 */
export function loopOffSince(root, name, state) {
  let hb;
  try {
    hb = JSON.parse(fs.readFileSync(path.join(root, ".generated", "jobs", `${name}.json`), "utf8"));
  } catch {
    return null;
  }
  if (!isObject(hb) || hb.state !== "stopped" || typeof hb.stopped !== "string" || !Number.isFinite(Date.parse(hb.stopped))) return null;
  const last = Date.parse(state?.last_tick?.at ?? "");
  if (Number.isFinite(last) && last > Date.parse(hb.stopped)) return null;
  return hb.stopped;
}

/**
 * A discover hold in a person's words: for a team hold whose record names
 * who reviewed and which team it waits on, "<who> approved; waits on your
 * team <team>"; else the hold's own text.
 */
export function holdLabel(rec) {
  if (rec.hold_kind === "team" && rec.hold_by) return `${rec.hold_by} ${rec.hold_review ?? "reviewed"}; waits on your team${rec.hold_for ? ` ${rec.hold_for}` : ""}`;
  return rec.hold ?? rec.reason ?? null;
}

const fileTime = (file) => {
  try {
    return fs.statSync(file).mtime.toISOString();
  } catch {
    return null;
  }
};

/** pending() as lines for a person: one per item, then what to run. */
export function pendingText(doc) {
  if (!doc.items.length) return "nothing waits on you";
  const short = (h) => (h ? String(h).slice(0, 8) : null);
  const out = [`${doc.items.length} wait${doc.items.length === 1 ? "s" : ""} on you (checked ${doc.at}):`];
  for (const r of doc.items) {
    const what = r.full_review ? `${NEEDS_FULL_REVIEW}${r.head ? ` at ${short(r.head)}` : ""}` : r.kind === "awaiting" ? `${r.verdict ?? "result"}${r.head ? ` at ${short(r.head)}` : ""}, ${r.since ? `since ${r.since}` : "rendered"}` : r.kind === "deadletter" ? "gave up" : r.kind === "closeout" ? `posted${r.head ? ` at ${short(r.head)}` : ""}, not closed out` : r.kind === "triage" ? `skipped by triage${r.head ? ` at ${short(r.head)}` : ""}` : r.kind === "fallback" ? `fallback ${r.fallback?.kind ?? "?"}${r.head ? ` at ${short(r.head)}` : ""}${r.fallback?.count > 1 ? ` (${r.fallback.count} times)` : ""}` : r.hold_kind && r.hold_kind !== "you" ? `held (${r.hold_kind})` : "held";
    const stale = r.stale ? `, stale (loop off since ${r.stale.since})` : "";
    const why = r.full_review ? `\`hud loop request ${r.loop} ${r.id}\` runs it now; the follow-up drafted FULL REVIEW` : r.kind === "awaiting" ? null : r.kind === "triage" ? `${r.reason ?? ""}${r.loop ? ` (\`hud loop request ${r.loop} ${r.id}\` reviews it anyway)` : ""}` : r.label ?? r.reason;
    out.push(`  ${r.id}  ${what}${stale}${r.loops.length ? `  [${r.loops.join(", ")}]` : ""}${why ? `  ${why}` : ""}${r.unverified ? `  (unverified: ${r.unverified})` : ""}`);
    if (r.closeout_missed) out.push(`      close-out did not run: ${r.closeout_missed.reason} (react by hand, then \`hud loop sources ${r.id} --closed\`)`);
    if (r.url) out.push(`      ${r.url}`);
    for (const s of r.sources ?? []) out.push(`      asked: ${s.permalink ?? `slack ${s.channel} ${s.ts}`}`);
  }
  for (const a of doc.asks ?? []) out.push(`asked together in ${a.permalink ?? `slack ${a.channel} ${a.ts}`}: ${a.refs.length} PRs, ${a.open.length ? `still open: ${a.open.join(", ")}` : "all closed out"}`);
  return out.join("\n");
}

// ------------------------------------------------------------------ cli

/** What a discover command left in loops/<name>/discover-warnings.json, if anything. */
export function discoverWarnings(root, name) {
  try {
    const w = JSON.parse(fs.readFileSync(path.join(loopsDir(root), name, "discover-warnings.json"), "utf8")).warnings;
    return Array.isArray(w) ? w.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * What a loop's own config loses against the defaults: a loop that writes
 * its own done.awaiting replaces the default's whole, so a default `check`
 * does not reach it, and `pending` lists its results unchecked (a review
 * posted by hand stays listed until the mark moves).
 */
export function configWarnings(root, name) {
  const { def } = loadDef(root, name);
  if (!def) return [];
  const out = [...costWarnings(root, name, def)];
  const aw = def.done?.awaiting;
  if (!aw || aw.check || def.inherited?.includes("done.awaiting")) return out;
  const dflt = loadDefaults(root).value?.done?.awaiting;
  if (isObject(dflt) && strList(dflt.check) && dflt.check.length) {
    out.push(`its own done.awaiting has no check, while ${DEFAULTS_FILE}'s has one: hud loop pending lists its results unchecked; add the check, or drop the block to inherit the default`);
  }
  return out;
}

/** How many settled acts in a row reporting no cost make the cost_field suspect. */
export const UNREPORTED_RUN = 3;

/**
 * A budget the loop cannot enforce, said out loud: caps.usd_per_day with no
 * act.cost_field reads no act's cost, so spend stays "not reported" and the
 * budget never holds anything; and a cost_field that the last few settled
 * acts all failed to report is pointing at nothing (an act that does not end
 * with `claude -p --output-format json`'s result, or a field of another name,
 * or a long act killed before its last line). With a budget, the warning says
 * whether those acts were charged their --max-budget-usd (fail closed) or not
 * counted at all (no budget known).
 */
export function costWarnings(root, name, def) {
  const cap = def.caps.usd_per_day ?? null;
  if (cap !== null && !def.act.cost_field) {
    return [`caps.usd_per_day is $${cap} but act.cost_field is not set, so no act's cost is read and the budget never holds anything: add "cost_field": "total_cost_usd" to act, with an act whose last output line is claude -p --output-format json's result`];
  }
  if (!def.act.cost_field) return [];
  const settled = readActs(root, name).filter((a) => a.outcome !== "triage-skip");
  const tail = settled.slice(-UNREPORTED_RUN);
  if (tail.length < UNREPORTED_RUN || tail.some((a) => typeof a.cost_usd === "number")) return [];
  const charged = tail.every((a) => typeof a.cost_charged_usd === "number");
  const budget = cap === null ? "" : charged ? ", so the budget charges each its --max-budget-usd instead" : ", so the budget is not counting them";
  return [`the last ${UNREPORTED_RUN} acts reported no cost at act.cost_field "${def.act.cost_field}"${budget}: check that the act's last output line is a JSON object with that field (claude -p --output-format json prints total_cost_usd), and the acts' exit and signal in loops/${name}/acts.jsonl for one killed before it printed`];
}
