// hud loop: a pass and what it starts. Lanes and the pure plan (eligibility,
// holds, caps, budget, ordering), discover, triage, dispatching an act,
// settling it from its done mark (cost, backoff, deadletter, notify), reaping
// acts a dead process left running, and `run`, pass after pass.

import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readStores } from "../server.mjs";
import { codeWatcher } from "../code-change.mjs";
import { isClosed, isFresh, readSnapshot } from "./snapshot.mjs";
import { appendFallback } from "./fallbacks.mjs";
import {
  BACKOFF_BASE,
  BACKOFF_MAX,
  DAY_MS,
  FULL_REVIEW_MODE,
  HOLD_DETAIL,
  MACHINERY,
  MIN,
  NEEDS_FULL_REVIEW,
  OTHER,
  REMEMBER_DAYS,
  TRIAGE_MODES,
  expandHome,
  fill,
  hasAwaiting,
  inHours,
  isObject,
  itemVars,
  listLoops,
  loadDef,
  localDay,
  strList,
  varsFor,
} from "./config.mjs";
import {
  appendAct,
  appendEvent,
  awaitingFor,
  awaitingMark,
  discoverWaitFile,
  discoverWaitLine,
  doneMarkFile,
  dropRequests,
  emptyState,
  isDone,
  logDir,
  maxBudgetIn,
  maxBudgetOf,
  projectedCost,
  readDiscoverWait,
  readRequests,
  readState,
  requestEnv,
  requestsFile,
  writeState,
} from "./state.mjs";
import { listProcesses as psList, timeoutDiag } from "./timeout-diag.mjs";
import { withGhToken } from "../gh-token.mjs";

/** Whether a file path is the prefix path or inside it, by whole segments. */
/**
 * The environment of everything the loop starts (discover, acts, triage,
 * notify, on_dispatch): the HUD root, and HUD_MAIL=off. An act is often a
 * headless `claude -p` session, which runs the user's Claude hooks too; the
 * mail hooks would have it arm `hud mail watch` and wait on mail that never
 * comes, so the act never finishes. HUD_MAIL=off makes those hooks do nothing.
 */
// withGhToken: when a token command is configured, every child finds the
// gh-token shim first (gh-token.mjs).
export const childEnv = (root, extra = {}) => withGhToken({ ...process.env, HUD_ROOT: root, HUD_MAIL: "off", ...extra });

const under = (file, prefix) => {
  const base = prefix.replace(/\/+$/, "");
  return file === base || file.startsWith(base + "/");
};

/** The reason an item triage skipped is recorded and listed with. */
const triageSkipReason = (why) => `skipped by triage: ${why || "no reason given"}`;

/**
 * The lane an item belongs to: its own `lane` when it names one the loop has,
 * else the first lane whose match it meets, else OTHER. Lanes are in priority
 * order, so first match is also highest rank. Within a lane, any one key
 * matching is enough: a repo by equality; a path by prefix, whole segments; a
 * ticket by equality, or by prefix when the pattern ends in `*`; an author by
 * equality; a group when the item lists it in its `groups`; a mode when the
 * item names it as its own `mode` (a follow-up).
 */
export function laneOf(item, lanes) {
  if (typeof item.lane === "string" && lanes.some((l) => l.name === item.lane)) return item.lane;
  return lanesMatching(item, lanes)[0] ?? OTHER;
}

/** Every lane whose match the item meets, in the definition's order. */
export function lanesMatching(item, lanes) {
  const paths = strList(item.paths) ? item.paths : [];
  const tickets = strList(item.tickets) ? item.tickets : [];
  const groups = strList(item.groups) ? item.groups : [];
  const ticketHit = (pat) => tickets.some((t) => (pat.endsWith("*") ? t.startsWith(pat.slice(0, -1)) : t === pat));
  return lanes
    .filter(
      (l) =>
        (typeof item.repo === "string" && l.match.repos.includes(item.repo)) ||
        l.match.paths.some((p) => paths.some((f) => under(f, p))) ||
        l.match.tickets.some(ticketHit) ||
        (typeof item.author === "string" && l.match.authors.includes(item.author)) ||
        l.match.groups.some((g) => groups.includes(g)) ||
        (typeof item.mode === "string" && l.match.modes.includes(item.mode)),
    )
    .map((l) => l.name);
}

/**
 * The vars an item's act gets from lanes: every lane it matches contributes,
 * not only the one that owns it, so a lane that says how to treat certain
 * paths (a deeper review for one area) still applies when an earlier lane
 * (who wrote it) wins the item. On a conflict the owning lane wins, then the
 * earlier lane.
 */
export function laneVarsFor(item, lane, lanes) {
  const byName = new Map(lanes.map((l) => [l.name, l]));
  const others = lanesMatching(item, lanes).filter((n) => n !== lane).reverse();
  // `others` are lanes by construction and validateDef gives every lane its
  // vars; `lane` may be OTHER, which has none.
  return Object.assign({}, ...others.map((n) => byName.get(n).vars), byName.get(lane)?.vars ?? {});
}

const backoffMs = (attempts) => Math.min(BACKOFF_BASE * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX);

/**
 * One pass's decisions, computed and not acted on: which items to dispatch and
 * why every other one waits. Pure: it reads the definition, the state, what
 * discover found and the time, and returns the new state beside the plan, so
 * the same inputs always give the same plan and --dry-run is the real thing
 * with the act left out.
 *
 * An item is skipped when: discover said so (its reason); its generation is
 * already done; it is running; it was deadlettered at this generation; its
 * backoff has not elapsed; or it is outside hours or over a cap. Of the rest,
 * the highest-ranked go first: lane order, then the item's weight, then the
 * longest waiting.
 *
 * A full review at a head whose review mark is already on disk (`rerun`): a
 * request for a head the operator reviewed (discover says so), or a
 * follow-up whose draft escalated to FULL REVIEW (its done mark says so,
 * through `doneAlready`'s `escalates`). The done test would call either done
 * on the old mark, so it is not asked until the full review has run for this
 * generation (`full_review` on the record, set when it settles with a mark
 * newer than its start); it runs in FULL_REVIEW_MODE, ranks in the lanes of
 * a review rather than a follow-up, and meets every cap. An escalated one
 * waiting on a cap says NEEDS_FULL_REVIEW.
 */
export function plan(def, prev, found, now = new Date(), { doneAlready = () => false, busy = new Map(), budget = null, closed = () => false } = {}) {
  const t = now.getTime();
  const state = structuredClone(prev ?? emptyState(def.name));
  const day = localDay(now, def.hours?.tz);
  if (state.day !== day) {
    state.day = day;
    state.dispatched_today = 0;
    if (def.oldest) state.oldest_today = 0;
  }
  if (def.oldest) state.oldest_today ??= 0;
  // Old enough for an oldest slot: by when the item was opened, which says
  // how long the work has existed. waiting_since is the fallback; it restarts
  // each time the operator reviews, so it understates a long-stuck item.
  const ageOf = (item) => {
    const at = Date.parse(item.created_at ?? item.waiting_since ?? "");
    return Number.isNaN(at) ? null : t - at;
  };
  const oldEnough = (item) => {
    const age = ageOf(item);
    return Boolean(def.oldest) && age !== null && age >= def.oldest.min_age;
  };
  const seen = new Set();
  const notices = [];
  const eligible = [];
  const skipped = [];
  const laneRank = new Map(def.lanes.map((l, i) => [l.name, i]));
  for (let item of found) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id || typeof item.generation !== "string" || !item.generation) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    let lane = laneOf(item, def.lanes);
    const rec = (state.items[item.id] ??= { generation: null, status: "new", attempts: 0 });
    Object.assign(rec, {
      lane,
      title: typeof item.title === "string" ? item.title : rec.title ?? null,
      url: typeof item.url === "string" ? item.url : rec.url ?? null,
      seen_at: now.toISOString(),
    });
    // Attention is news about an item that is not new work: a reply, a
    // label. A hold is news too: the item wants a person. Each is announced
    // when it changes, on its own, so replies never mask a hold, and neither
    // dispatches anything.
    const hold = typeof item.hold === "string" && item.hold ? item.hold : null;
    const holdKind = hold && typeof item.hold_kind === "string" && item.hold_kind ? item.hold_kind : null;
    const attention = typeof item.attention === "string" && item.attention ? item.attention : null;
    if (attention !== (rec.attention ?? null)) {
      const attentionKind = typeof item.attention_kind === "string" && item.attention_kind ? item.attention_kind : null;
      if (attention) notices.push({ id: item.id, lane, kind: "attention", ...(attentionKind ? { attention_kind: attentionKind } : {}), text: attention, url: rec.url, title: rec.title });
      rec.attention = attention;
    }
    if (hold !== (rec.hold ?? null)) {
      if (hold) notices.push({ id: item.id, lane, kind: "hold", hold_kind: holdKind, text: hold, url: rec.url, title: rec.title });
      rec.hold = hold;
    }
    rec.hold_kind = holdKind;
    // Who the hold is about, when discover says (the bundled pull-request
    // command names who reviewed at the head and what it still waits on), so
    // `pending` can label a team hold without parsing the hold's words.
    for (const k of HOLD_DETAIL) {
      if (hold && typeof item[k] === "string" && item[k]) rec[k] = item[k];
      else delete rec[k];
    }
    const moved = rec.generation !== item.generation;
    if (rec.status === "running") {
      skipped.push({ id: item.id, lane, reason: "running" });
      continue;
    }
    // Another loop on this tree is acting on it now: two acts on one item
    // would duplicate the work, so this loop waits and sees it done after.
    if (busy.has(item.id)) {
      skipped.push({ id: item.id, lane, reason: `running in loop ${busy.get(item.id)}` });
      continue;
    }
    if (moved) rec.generation_seen_at = now.toISOString();
    if (moved && rec.status !== "new") {
      // A new generation is new work: the last outcome was about the old one.
      Object.assign(rec, { status: "new", attempts: 0, next_at: null, reason: null, done_by: null });
    }
    rec.generation = item.generation;
    // A triage decision is about one generation: a new head is triaged again.
    if (rec.triage && rec.triage.generation !== item.generation) delete rec.triage;
    // The item's own fields, kept so a reader (`pending`) can fill the done
    // test for an item this loop never dispatched: one held or recorded done
    // because its mark was already on disk. An act's own vars, written at
    // dispatch, are kept under them while the generation stands.
    rec.vars = { ...(moved ? {} : rec.vars ?? {}), ...itemVars(item) };
    if (typeof item.skip === "string" && item.skip) {
      Object.assign(rec, { status: "skipped", reason: item.skip });
      skipped.push({ id: item.id, lane, reason: item.skip });
      continue;
    }
    // An oldest slot may go through the hold kinds it names (a pull request
    // someone else approved that now waits on the operator's team): such an
    // item is a candidate for an oldest slot only, and held if it gets none.
    const through = Boolean(hold) && oldEnough(item) && def.oldest.holds.includes(holdKind);
    if (hold && !through) {
      // Held: it wants a person, not the act. Visible, announced, never dispatched.
      Object.assign(rec, { status: "held", reason: hold });
      skipped.push({ id: item.id, lane, reason: `held: ${hold}` });
      continue;
    }
    if (rec.status === "skipped" || rec.status === "held") Object.assign(rec, { status: "new", reason: null });
    // With done.awaiting, an item recorded done is asked again: its mark may
    // say the act finished but its result waits on the operator (a verdict
    // rendered, not posted). Such an item is held, never re-run, and comes
    // back to done once the mark moves on.
    let doneBy = rec.status !== "done" || hasAwaiting(def) ? doneAlready(item) : false;
    // A follow-up whose draft escalated to FULL REVIEW is a full review now.
    const escalated = isObject(doneBy) && doneBy.escalates === true && itemMode(item) === "followup";
    if (escalated) {
      item = { ...item, mode: FULL_REVIEW_MODE, rerun: true };
      lane = laneOf(item, def.lanes);
      rec.lane = lane;
    }
    if (item.rerun === true) {
      if (rec.full_review === item.generation) {
        // It ran for this generation: its own mark says what stands.
        rec.vars = { ...rec.vars, mode: FULL_REVIEW_MODE };
        doneBy = doneAlready(item);
      } else doneBy = false;
    }
    if (isObject(doneBy) && typeof doneBy.awaiting === "string") {
      const kind = typeof doneBy.hold_kind === "string" && doneBy.hold_kind ? doneBy.hold_kind : "you";
      if (doneBy.awaiting !== (rec.awaiting ?? null)) notices.push({ id: item.id, lane, kind: "hold", hold_kind: kind, text: doneBy.awaiting, url: rec.url, title: rec.title });
      Object.assign(rec, { status: "held", reason: doneBy.awaiting, awaiting: doneBy.awaiting, hold_kind: kind, next_at: null });
      skipped.push({ id: item.id, lane, reason: `held: ${doneBy.awaiting}` });
      continue;
    }
    rec.awaiting = null;
    if (doneBy && rec.status !== "done") {
      // Done some other way (by hand, by an earlier loop, on another
      // machine): record where, act on nothing.
      Object.assign(rec, { status: "done", reason: null, next_at: null, finished: now.toISOString(), done_by: typeof doneBy === "string" ? doneBy : null });
    }
    if (rec.status === "done") {
      skipped.push({ id: item.id, lane, reason: rec.done_by ? `done at this generation, on ${rec.done_by}` : "done at this generation" });
      continue;
    }
    // Triage said this generation needs no act: settled as skipped, with
    // its why, until the generation moves. A request goes past it: a person
    // asked (and the request's own triage never skips, see triageFor).
    if (rec.triage?.mode === "skip" && item.requested !== true) {
      const why = triageSkipReason(rec.triage.why);
      Object.assign(rec, { status: "skipped", reason: why });
      skipped.push({ id: item.id, lane, reason: why });
      continue;
    }
    if (def.other === "hold" && lane === OTHER && item.requested !== true) {
      // Outside every lane: listed, never acted on. Quiet, unlike a hold from
      // discover: "other" can be most of what discover finds, and announcing
      // each would drown the news that matters.
      Object.assign(rec, { status: "held", reason: "other: outside this loop's lanes" });
      skipped.push({ id: item.id, lane, reason: "held: other is not acted on" });
      continue;
    }
    if (rec.status === "deadletter") {
      skipped.push({ id: item.id, lane, reason: `deadlettered: ${rec.reason ?? "failed"}` });
      continue;
    }
    if (rec.next_at && Date.parse(rec.next_at) > t) {
      skipped.push({ id: item.id, lane, reason: `backing off until ${rec.next_at}` });
      continue;
    }
    // Quiet: a generation acts once it has stopped moving, so a burst of
    // changes is one act on the last of them. The item's own changed_at says
    // when it last changed; without one, when this loop first saw it.
    // A request skips it: the person asking is saying the change is done.
    if (def.quiet && item.requested !== true) {
      const changed = Date.parse(item.changed_at ?? "") || Date.parse(rec.generation_seen_at ?? "") || t;
      const left = changed + def.quiet - t;
      if (left > 0) {
        rec.status = "settling";
        skipped.push({ id: item.id, lane, reason: `settling: changed ${Math.round((t - changed) / MIN)}m ago, acts after ${def.quiet / MIN}m quiet` });
        continue;
      }
    }
    rec.status = "queued";
    // Until it runs, an escalated follow-up says what it waits for.
    if (escalated && rec.full_review !== item.generation) rec.reason = NEEDS_FULL_REVIEW;
    eligible.push({ item, lane, rec, hold: through ? hold : null });
  }
  // Forget what is no longer discovered, unless it is running; keep a done
  // generation for REMEMBER_DAYS so an item that drops out of discovery and
  // comes back unchanged is not acted on twice. A result held on the
  // operator (done.awaiting) is done work too, and kept as long: a pull
  // request leaves a review-requested search once someone else reviews it,
  // and its rendered verdict must not vanish from `pending` with it.
  for (const [id, rec] of Object.entries(state.items)) {
    if (seen.has(id) || rec.status === "running") continue;
    // Held on a pull request discovery saw merged or closed: nothing is left
    // to wait for, rendered result or not.
    if (rec.status === "held" && closed(id)) {
      delete state.items[id];
      continue;
    }
    const last = Date.parse(rec.finished ?? rec.seen_at ?? 0);
    const doneWork = rec.status === "done" || (rec.status === "held" && Boolean(rec.awaiting));
    if (!doneWork || !(t - last < REMEMBER_DAYS * DAY_MS)) delete state.items[id];
  }
  eligible.sort(
    (a, b) =>
      Number(b.item.requested === true) - Number(a.item.requested === true) ||
      (laneRank.get(a.lane) ?? def.lanes.length) - (laneRank.get(b.lane) ?? def.lanes.length) ||
      (Number(b.item.weight) || 0) - (Number(a.item.weight) || 0) ||
      String(a.item.waiting_since ?? a.rec.seen_at).localeCompare(String(b.item.waiting_since ?? b.rec.seen_at)) ||
      a.item.id.localeCompare(b.item.id),
  );
  // Requests first; then the day's oldest slots, oldest first; then the rest
  // in the order above. An item that only an oldest slot could take (through
  // a hold) and gets none is held as discover said.
  const requested = eligible.filter((e) => e.item.requested === true);
  const picks = def.oldest
    ? eligible
        .filter((e) => e.item.requested !== true && oldEnough(e.item))
        .sort((a, b) => ageOf(b.item) - ageOf(a.item) || a.item.id.localeCompare(b.item.id))
        .slice(0, Math.max(0, def.oldest.per_day - state.oldest_today))
    : [];
  for (const e of picks) e.oldest = true;
  // oldest.only: a loop that works the backlog beside another that takes
  // the rest acts on its picks alone, so the two never race for new work.
  const rest = eligible.filter((e) => e.item.requested !== true && !e.oldest && !e.hold);
  if (def.oldest?.only) {
    for (const e of rest) {
      Object.assign(e.rec, { status: "skipped", reason: "oldest only: not one of today's oldest picks" });
      skipped.push({ id: e.item.id, lane: e.lane, reason: "oldest only: not one of today's oldest picks" });
    }
  }
  const ordered = [...requested, ...picks, ...(def.oldest?.only ? [] : rest)];
  for (const e of eligible.filter((x) => x.hold && !x.oldest)) {
    Object.assign(e.rec, { status: "held", reason: e.hold });
    skipped.push({ id: e.item.id, lane: e.lane, reason: `held: ${e.hold}` });
  }
  const running = Object.values(state.items).filter((r) => r.status === "running").length;
  let slots = Math.min(def.caps.concurrent - running, def.caps.per_day - state.dispatched_today);
  const open = inHours(def, now);
  const dispatch = [];
  // The daily dollar budget: what reporting acts spent today, plus each act
  // in flight and each one this pass would start at the projected cost (the
  // median of recent reported acts, capped by the act's own
  // --max-budget-usd). An act that would take the day past the budget is
  // held, kind "budget", unless its request said --over-budget.
  const cap = def.caps.usd_per_day ?? null;
  const spentToday = state.spend?.day === day ? state.spend.usd ?? 0 : 0;
  const projected = Math.max(0, Number(budget?.projected) || 0);
  let committed = spentToday + projected * running;
  let budgetHit = false;
  for (const e of ordered) {
    let reason = null;
    let budgetHold = false;
    if (!open && e.item.requested !== true) reason = "outside hours";
    else if (state.dispatched_today >= def.caps.per_day) reason = `daily cap of ${def.caps.per_day} reached`;
    else if (def.caps.per_item_per_day && e.rec.attempts === 0 && e.rec.started_day === day && (e.rec.started_today ?? 0) >= def.caps.per_item_per_day) {
      reason = `already started ${e.rec.started_today} time(s) today (cap ${def.caps.per_item_per_day} per item)`;
    } else if (slots <= 0) reason = `no free slot (${def.caps.concurrent} at once)`;
    else if (cap !== null && e.item.over_budget !== true && (spentToday >= cap || committed + projected > cap)) {
      budgetHold = true;
      reason = `budget reached: $${spentToday.toFixed(2)}/$${cap.toFixed(2)}, resumes tomorrow or with \`hud loop request ${def.name} ${e.item.id} --over-budget\``;
    }
    if (budgetHold) {
      // Held quietly, item by item: the loop says it once a day (below).
      Object.assign(e.rec, { status: "held", reason, hold_kind: "budget" });
      skipped.push({ id: e.item.id, lane: e.lane, reason: `held: ${reason}` });
      budgetHit = true;
      continue;
    }
    if (reason) {
      if (e.hold) Object.assign(e.rec, { status: "held", reason: e.hold });
      skipped.push({ id: e.item.id, lane: e.lane, reason: e.hold ? `held: ${e.hold}` : reason });
      continue;
    }
    slots--;
    committed += projected;
    state.dispatched_today++;
    // A retry finishes work already started; only a fresh generation counts
    // against the item's own daily cap.
    if (e.rec.attempts === 0) {
      e.rec.started_today = e.rec.started_day === day ? (e.rec.started_today ?? 0) + 1 : 1;
      e.rec.started_day = day;
    }
    e.rec.picked = e.oldest ? "oldest" : null;
    if (e.oldest) state.oldest_today++;
    dispatch.push({ item: e.item, lane: e.lane, ...(e.oldest ? { oldest: true } : {}) });
  }
  // Said once a day, the first pass the budget holds anything.
  if (budgetHit && state.budget_notified_day !== day) {
    state.budget_notified_day = day;
    notices.push({ id: def.name, kind: "budget", hold_kind: "budget", text: `${def.name}: daily budget reached ($${spentToday.toFixed(2)} of $${cap.toFixed(2)} spent${projected ? `, next act projected at $${projected.toFixed(2)}` : ""}); holding new acts until tomorrow`, url: null, title: def.title });
  }
  return { state, dispatch, skipped, notices, open };
}

// ------------------------------------------------------------------ running

/** What discover printed: one JSON array, or one JSON object per line. */
export function parseItems(stdout) {
  const text = String(stdout).trim();
  if (!text) return [];
  try {
    const whole = JSON.parse(text);
    if (Array.isArray(whole)) return whole;
  } catch {
    /* one per line */
  }
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/**
 * Runs a discover (or request) command. HUD_LOOP_WAIT_FILE tells it where to
 * record that its upstream asked it to wait; see readDiscoverWait.
 */
function runDiscover(root, def, argv = def.discover, extra = {}, env = {}) {
  const [cmd, ...args] = argv.map((a) => fill(a, { machinery: MACHINERY, root, ...extra }));
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: root, env: childEnv(root, { HUD_LOOP_WAIT_FILE: discoverWaitFile(root, def.name), HUD_GH_TOKEN_USE: "discovery", ...env }), maxBuffer: 16 * 1024 * 1024, timeout: 5 * MIN }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`discover failed: ${String(stderr).trim().split("\n").pop() || err.message}`));
      try {
        resolve(parseItems(stdout));
      } catch (e) {
        reject(new Error(`discover printed something that is not JSON items: ${e.message}`));
      }
    });
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * What a recorded pid is a pid on: this boot of this machine. A state restored
 * onto a new machine, or read after a reboot, carries pids that name nothing
 * there, or name some other process. The boot id tells them apart on Linux;
 * elsewhere the host name is the best there is.
 */
export function machineId() {
  try {
    return `${os.hostname()}/${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`;
  } catch {
    return os.hostname();
  }
}

/** Children this process started, by item id, so a long `run` can hear them exit. */
const children = new Map();

/**
 * The last JSON object in a log: the last line that parses as one, else the
 * whole text when it is one object (pretty-printed). Null when there is none.
 * An act that reports what it cost prints it last (`claude -p
 * --output-format json` does), so the last object is the report.
 */
export function lastJsonObject(text) {
  const lines = String(text).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith("{") || !l.endsWith("}")) continue;
    try {
      const v = JSON.parse(l);
      if (isObject(v)) return v;
    } catch {
      /* not a whole object on one line */
    }
  }
  try {
    const v = JSON.parse(String(text));
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** How much of a log is read for its cost: the report is at the end. */
const COST_TAIL = 256 * 1024;

/**
 * What an act reported it cost, from the last JSON object in its log, at
 * `act.cost_field` (dots reach into objects). Null when the log is gone, has
 * no object, or the field is not a number: not reported, which is not zero.
 */
export function costOf(root, def, rec) {
  if (!def.act.cost_field || !rec.log) return null;
  let text;
  try {
    const file = path.resolve(root, rec.log);
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(size, COST_TAIL));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    text = buf.toString("utf8");
  } catch {
    return null;
  }
  let v = lastJsonObject(text);
  for (const k of def.act.cost_field.split(".")) v = isObject(v) ? v[k] : undefined;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * Adds one settled act to the day's spend: its cost when it reported one;
 * else, when `charged` is a number (the budget it was given, see settle), that
 * amount, counted as `estimated`; else one more act that did not report.
 * A day with nothing reported or charged is shown as not reported, never $0.
 * The fields are read with `??`: a state from an older version, or edited by
 * hand, may lack `estimated` or any of them.
 */
function addSpend(state, def, cost, charged = null) {
  const day = localDay(new Date(), def.hours?.tz);
  if (state.spend?.day !== day) state.spend = { day, usd: 0, reported: 0, unreported: 0 };
  const s = state.spend;
  const add = (usd) => (s.usd = Math.round(((s.usd ?? 0) + usd) * 1e6) / 1e6);
  if (cost !== null) {
    add(cost);
    s.reported = (s.reported ?? 0) + 1;
  } else if (charged !== null) {
    add(charged);
    s.estimated = (s.estimated ?? 0) + 1;
  } else s.unreported = (s.unreported ?? 0) + 1;
}

/**
 * Settles a running item from its done test: done, else failed with backoff
 * or deadletter. With act.cost_field, the act's log is read for what it cost,
 * whichever process settles it (the one that started it, or reap after a
 * restart), and the cost goes on the event and into the day's spend.
 *
 * Fail closed: with caps.usd_per_day, an act that reported no cost is charged
 * the --max-budget-usd it was given, so a lost final line (a long act whose
 * log ends empty) cannot let the cap stop holding. The charge is marked as an
 * estimate (cost_usd null, cost_charged_usd, cost_source "budget") and never
 * feeds the projection, which reads reported costs only. With no budget
 * known, the act is "not reported", as before.
 *
 * `ended` is how the act's process ended, `{exit, signal}`, when the process
 * that started it heard it exit; null from reap, which cannot know.
 */
function settle(root, def, state, id, why, ended = null) {
  const rec = state.items[id];
  if (!rec || rec.status !== "running") return;
  const vars = { ...(rec.vars ?? {}), session: rec.session };
  let mark = null;
  try {
    mark = doneMarkFile(root, def, vars);
  } catch {
    mark = null;
  }
  // A full review at a head whose mark was already on disk (rerun) is done
  // only by a mark written since it started: the old one proves nothing.
  const fresh = (m) => {
    try {
      return fs.statSync(m.file).mtimeMs >= Date.parse(rec.started ?? "");
    } catch {
      return false;
    }
  };
  if (mark && rec.rerun === true && !fresh(mark)) mark = null;
  const ok = mark !== null;
  rec.finished = new Date().toISOString();
  delete rec.pid;
  delete rec.machine;
  // How the process ended. A child's exit is heard only by the process
  // that spawned it; reap settles acts whose spawner died, and the
  // exit code and signal of a process that is not our child cannot be read
  // back, so there both are null: unknown, not a clean exit.
  rec.exit = ended?.exit ?? null;
  rec.signal = ended?.signal ?? null;
  // What a timed-out act was doing when it was killed (see timeout-diag.mjs).
  delete rec.timeout_diag;
  if (ended?.timeout_diag) rec.timeout_diag = ended.timeout_diag;
  let spent = {};
  let cost = null;
  let charged = null;
  if (def.act.cost_field) {
    cost = costOf(root, def, rec);
    // The act's own budget, recorded at dispatch from its filled command;
    // a record from before that was recorded falls back to the loop's.
    if (cost === null && def.caps.usd_per_day) charged = rec.budget_usd ?? maxBudgetOf(def);
    addSpend(state, def, cost, charged);
    delete rec.cost_usd;
    delete rec.cost_charged_usd;
    delete rec.cost_source;
    if (cost !== null) rec.cost_usd = cost;
    else if (charged !== null) Object.assign(rec, { cost_charged_usd: charged, cost_source: "budget" });
    spent = cost !== null ? { cost_usd: cost } : { cost: "not reported", ...(charged !== null ? { cost_charged_usd: charged, cost_source: "budget" } : {}) };
  }
  // One ledger line per settled act, whatever the outcome, for stats and
  // the budget's projection. A failed ledger write never fails the settle.
  const outcome = ok ? "done" : (rec.attempts ?? 0) + 1 >= def.caps.attempts ? "deadletter" : "failed";
  try {
    appendAct(root, def.name, {
      id,
      generation: rec.generation ?? null,
      session: rec.session ?? null,
      lane: rec.lane ?? null,
      started: rec.started ?? null,
      settled: rec.finished,
      outcome,
      cost_usd: cost,
      ...(charged !== null ? { cost_charged_usd: charged, cost_source: "budget" } : {}),
      exit: rec.exit,
      signal: rec.signal,
      ...(rec.mode ? { mode: rec.mode } : {}),
      ...(rec.triage ? { triage: { mode: rec.triage.mode, by: rec.triage.by, why: rec.triage.why } } : {}),
      ...(mark ? { mark: path.relative(root, mark.file) } : {}),
      ...(rec.timeout_diag ? { timeout_diag: rec.timeout_diag } : {}),
    });
  } catch {
    /* the ledger is a record, not the outcome */
  }
  if (ok && rec.rerun === true) rec.full_review = rec.generation;
  delete rec.rerun;
  if (ok) {
    Object.assign(rec, { status: "done", reason: null, next_at: null });
    appendEvent(root, def.name, { event: "done", id, lane: rec.lane, generation: rec.generation, session: rec.session, url: rec.url, title: rec.title, ...spent });
    // With done.awaiting, the mark is asked now, in this same write, rather
    // than at the next pass: until then a rendered, unposted result would
    // read `done`, and `pending` and the hold notice would both miss it.
    let aw = null;
    try {
      aw = awaitingFor(root, def, vars);
    } catch {
      aw = null;
    }
    if (aw) {
      const announce = aw.awaiting !== (rec.awaiting ?? null);
      Object.assign(rec, { status: "held", reason: aw.awaiting, awaiting: aw.awaiting, hold_kind: aw.hold_kind });
      if (announce) {
        const n = { id, lane: rec.lane, kind: "hold", hold_kind: aw.hold_kind, text: aw.awaiting, url: rec.url, title: rec.title };
        appendEvent(root, def.name, { event: "hold", ...n });
        if (def.notify?.hold_kinds.includes(aw.hold_kind)) runNotify(root, def.name, def, n);
      }
    }
    return;
  }
  rec.attempts = (rec.attempts ?? 0) + 1;
  const reason = why || "the act ended without its done mark";
  if (rec.attempts >= def.caps.attempts) {
    Object.assign(rec, { status: "deadletter", reason, next_at: null });
    appendEvent(root, def.name, { event: "deadletter", id, lane: rec.lane, generation: rec.generation, session: rec.session, reason, url: rec.url, ...spent });
    if (def.notify?.outcomes?.includes("deadletter")) runNotify(root, def.name, def, { id, url: rec.url, title: rec.title, text: `gave up after ${rec.attempts} attempt(s): ${reason}`, outcome: "deadletter" });
  } else {
    const next = new Date(Date.now() + backoffMs(rec.attempts)).toISOString();
    Object.assign(rec, { status: "failed", reason, next_at: next });
    appendEvent(root, def.name, { event: "failed", id, lane: rec.lane, generation: rec.generation, session: rec.session, reason, retry_at: next, url: rec.url, ...spent });
    if (def.notify?.outcomes?.includes("failed")) runNotify(root, def.name, def, { id, url: rec.url, title: rec.title, text: `failed (attempt ${rec.attempts}), retrying at ${next}: ${reason}`, outcome: "failed" });
  }
}

/**
 * Running items this process did not start are settled from their done mark
 * once their process is gone (a restart, a crash). A pid recorded on another
 * machine or boot is not looked up, and one still alive past the act's
 * timeout is taken for a reused pid rather than waited on forever: the timer
 * that would have stopped the act died with the process that set it.
 */
export function reap(root, def, state, { now = Date.now(), machine = machineId(), isAlive = alive } = {}) {
  for (const [id, rec] of Object.entries(state.items)) {
    if (rec.status !== "running" || children.has(id)) continue;
    let why = "the act's process is gone";
    if (rec.machine && rec.machine !== machine) why = "the act ran on another machine or before a reboot";
    else if (rec.started && now - Date.parse(rec.started) > def.act.timeout) why = `the act outlived its ${def.act.timeout / MIN}m timeout`;
    else if (rec.pid && isAlive(rec.pid)) continue;
    settle(root, def, state, id, why);
  }
}

/**
 * Whether another loop's `running` record still stands for a live act, by the
 * tests reap applies to its own: past the act's timeout it does not; on this
 * machine and boot, only while its pid is alive. A record from another
 * machine cannot have its pid checked here, so it counts only while it is
 * within the timeout. Without this, a stopped or crashed loop's in-flight
 * item would be blocked for every other loop until that loop ran again.
 */
export function stillRunning(rec, timeoutMs, { now = Date.now(), machine = machineId(), isAlive = alive } = {}) {
  if (rec?.status !== "running") return false;
  const started = Date.parse(rec.started ?? "");
  if (!Number.isNaN(started) && now - started > timeoutMs) return false;
  if (rec.machine && rec.machine !== machine) return true;
  return rec.pid ? isAlive(rec.pid) : true;
}

function dispatchOne(root, def, state, { item, lane, oldest = false, mode = null }, onExit, { listProcesses = psList } = {}) {
  const session = crypto.randomUUID();
  // Template values, last wins: the item's own fields, the loop's vars, the
  // lane's vars, then the act's session, lane and root, and the triage's
  // mode when one decided.
  const laneVars = laneVarsFor(item, lane, def.lanes);
  const vars = varsFor(item, { ...def.vars, ...laneVars, session, lane, root, ...(mode ? { mode } : {}) });
  const argv = def.act.cmd.map((a) => fill(a, vars));
  // The generation goes to the act too, so a mark it writes can name the
  // generation it was for (the review skill's follow-up does).
  const env = childEnv(root, { HUD_LOOP_GENERATION: String(item.generation), ...(mode ? { HUD_REVIEW_MODE: mode } : {}) });
  // A leading ~/ is the home directory, as in act.cwd: a loop file copied
  // between people needs no absolute home path.
  for (const [k, v] of Object.entries(def.act.env)) env[k] = expandHome(fill(v, vars));
  // act.env may name a token command itself; a read is every act's default use.
  const actEnv = withGhToken(env);
  delete actEnv.HUD_GH_TOKEN_USE;
  const dir = logDir(root, def.name);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, `${item.id.replace(/[^A-Za-z0-9._-]+/g, "_")}-${session.slice(0, 8)}.log`);
  const fd = fs.openSync(log, "a");
  const child = spawn(argv[0], argv.slice(1), { cwd: expandHome(def.act.cwd) || root, env: actEnv, stdio: ["ignore", fd, fd] });
  fs.closeSync(fd);
  const rec = state.items[item.id];
  Object.assign(rec, {
    status: "running",
    session,
    pid: child.pid,
    machine: machineId(),
    started: new Date().toISOString(),
    finished: null,
    reason: null,
    log: path.relative(root, log),
    vars: Object.fromEntries(Object.entries(vars).filter(([k]) => !["machinery", "root"].includes(k))),
    mode,
    // The --max-budget-usd this act was given, filled with its own vars (a
    // lane's included): what the budget charges it if it reports no cost.
    budget_usd: maxBudgetIn(argv),
    exit: null,
    signal: null,
  });
  if (item.rerun === true) rec.rerun = true;
  else delete rec.rerun;
  appendEvent(root, def.name, { event: "dispatch", id: item.id, lane, ...(oldest ? { oldest: true } : {}), ...(mode ? { mode } : {}), generation: item.generation, session, url: rec.url, title: rec.title });
  children.set(item.id, child);
  const timer = setTimeout(() => {
    child.timedOut = true;
    // What it was doing, taken before the kill ends it. Best effort: a
    // diagnosis that fails is noted on it, never a reason not to kill.
    try {
      child.timeoutDiag = timeoutDiag({ pid: child.pid, log, session, env, listProcesses });
    } catch (e) {
      child.timeoutDiag = { children: null, log_idle_s: null, transcript_idle_s: null, errors: [e.message] };
    }
    child.kill("SIGTERM");
  }, def.act.timeout);
  timer.unref();
  child.on("error", (e) => {
    child.spawnError = e.message;
  });
  child.on("exit", (code, signal) => {
    clearTimeout(timer);
    children.delete(item.id);
    onExit(item.id, child.spawnError ? `could not start: ${child.spawnError}` : child.timedOut ? `timed out after ${def.act.timeout / MIN}m` : code ? `exited ${code}` : signal ? `killed by ${signal}` : null, { exit: code, signal, ...(child.timeoutDiag ? { timeout_diag: child.timeoutDiag } : {}) });
  });
}

// ------------------------------------------------------------------ triage

/** The mode an item names for its own act, or null: a non-empty string `mode`. */
export function itemMode(item) {
  return typeof item?.mode === "string" && item.mode ? item.mode : null;
}

/** How much of an item's text a triage command is shown. */
const TRIAGE_PATHS = 100;

/** An item's changed lines: its own changed_lines, else additions + deletions, else null. */
export function changedLines(item) {
  if (Number.isFinite(item.changed_lines)) return item.changed_lines;
  if (Number.isFinite(item.additions) || Number.isFinite(item.deletions)) return (Number(item.additions) || 0) + (Number(item.deletions) || 0);
  return null;
}

/** What a triage command reads on stdin: what the item has, bounded. */
export function triageInput(item) {
  const paths = strList(item.paths) ? item.paths : [];
  return {
    id: item.id,
    title: item.title ?? null,
    url: item.url ?? null,
    repo: item.repo ?? null,
    author: item.author ?? null,
    body: typeof item.body_excerpt === "string" ? item.body_excerpt : null,
    diffstat: { additions: item.additions ?? null, deletions: item.deletions ?? null, changed_lines: changedLines(item), files: paths.length },
    paths: paths.slice(0, TRIAGE_PATHS),
    reviews: Array.isArray(item.reviews_summary) ? item.reviews_summary.slice(0, 20) : [],
    requested: item.requested === true,
    request_source: item.request_source ?? null,
  };
}

/** Runs a triage command with `input` on stdin; resolves `{code, stdout, stderr}`, code null when it could not run or timed out. */
function execTriage(argv, input, { cwd, env, timeout }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ code: null, stdout: "", stderr: e.message });
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeout);
    child.stdout.on("data", (b) => (stdout = (stdout + b).slice(-64 * 1024)));
    child.stderr.on("data", (b) => (stderr = (stderr + b).slice(-8 * 1024)));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, stdout, stderr: timedOut ? `timed out after ${Math.round(timeout / 1000)}s` : stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * A triage command's answer: the last JSON object it printed with a `mode`,
 * or one inside a `result` string (`claude -p --output-format json` wraps the
 * model's text that way). Null when there is none or the mode is not one of
 * TRIAGE_MODES.
 */
export function parseTriage(stdout) {
  const obj = lastJsonObject(stdout);
  let ans = obj;
  if (isObject(obj) && typeof obj.mode !== "string" && typeof obj.result === "string") {
    const inner = obj.result.replace(/```(?:json)?/g, "").trim();
    ans = lastJsonObject(inner);
  }
  if (!isObject(ans) || !TRIAGE_MODES.includes(ans.mode)) return null;
  return { mode: ans.mode, why: typeof ans.why === "string" ? ans.why.slice(0, 500) : "", report: obj };
}

/**
 * The mode an item's act runs in, decided before it is dispatched, or null
 * when the loop has no act.triage:
 *
 *   small     a Slack-asked request under small_lines changed lines takes
 *             small_mode without running the command
 *   cmd       the triage command's own answer
 *   fallback  the command failed, timed out or printed no mode: "full"
 *   default   no command and not small: "full"
 *
 * A request is never skipped: a person asked, so a "skip" becomes "fast",
 * and says so. Returns `{mode, why, by, cost_usd?}`.
 */
export async function triageFor(root, def, item, { runTriage = execTriage } = {}) {
  const t = def.act.triage;
  if (!t) return null;
  const lines = changedLines(item);
  if (item.requested === true && item.request_source === "slack" && lines !== null && lines < t.small_lines) {
    return { mode: t.small_mode === "skip" ? "fast" : t.small_mode, why: `a Slack ask of ${lines} changed lines, under ${t.small_lines}`, by: "small" };
  }
  if (!t.cmd) return { mode: "full", why: "no triage command", by: "default" };
  let decided;
  let argv;
  try {
    argv = t.cmd.map((a) => fill(a, varsFor(item, { ...def.vars, root })));
  } catch (e) {
    return { mode: "full", why: `triage failed: ${e.message}`, by: "fallback" };
  }
  const r = await runTriage(argv, triageInput(item), { cwd: expandHome(def.act.cwd) || root, env: childEnv(root), timeout: t.timeout });
  const parsed = r.code === 0 ? parseTriage(r.stdout) : null;
  if (!parsed) {
    const why = r.code === 0 ? "printed no {mode, why} line" : String(r.stderr ?? "").trim().split("\n").pop() || `exited ${r.code}`;
    decided = { mode: "full", why: `triage failed: ${why}`, by: "fallback" };
  } else decided = { mode: parsed.mode, why: parsed.why, by: "cmd" };
  // What the triage itself cost, when it reports it in the act's cost field.
  if (def.act.cost_field && parsed?.report) {
    let v = parsed.report;
    for (const k of def.act.cost_field.split(".")) v = isObject(v) ? v[k] : undefined;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) decided.cost_usd = v;
  }
  if (decided.mode === "skip" && item.requested === true) Object.assign(decided, { mode: "fast", why: `triage said skip (${decided.why || "no reason"}); requested, so fast` });
  return decided;
}

/**
 * One pass: reap, discover, plan, dispatch. With dryRun, discover and plan
 * run and nothing is written or started. Returns the plan.
 */
export async function tick(root, name, { dryRun = false, discover = runDiscover, discoverOne, now = new Date(), onSettled, runTriage, listProcesses } = {}) {
  const { def, errors } = loadDef(root, name);
  if (errors.length) throw new Error(`loop ${name} is invalid:\n  ${errors.join("\n  ")}`);
  const state = readState(root, name);
  const startedAt = Date.now();
  // Discover asked to wait (GitHub refused it on a rate limit and said, or
  // was given, until when): this pass asks nothing upstream, requests
  // included, and says why. Acts that ended are still reaped.
  const wait = readDiscoverWait(root, name, now);
  if (!dryRun) {
    reap(root, def, state);
    // A pass's discover and requests can take minutes (a search read page by
    // page, one command per request), and last_tick is written only when
    // the pass ends. Saying a pass is under way lets `status` tell a slow
    // pass from a stopped loop.
    if (!wait) state.tick_in_progress = { at: now.toISOString() };
    // Saved before discover, so the events just written and the state agree
    // even if discover is slow or this process dies before the pass ends.
    writeState(root, name, state);
  }
  if (wait) throw new Error(discoverWaitLine(wait, now));
  let found;
  try {
    found = await discover(root, def);
  } catch (e) {
    if (!dryRun) {
      appendEvent(root, name, { event: "error", reason: e.message });
      writeState(root, name, keepSettled(readState(root, name), withoutTick(state)));
    }
    throw e;
  }
  // Requests: items a person asked for by hand, found through the loop's
  // own one-item command, then planned like any other (holds, caps, done
  // marks), ahead of the rest, outside hours, outside every lane, and without
  // waiting out `quiet`. Each is settled once its item is done, skipped,
  // deadlettered or gone; a dispatch alone does not settle it.
  // requestEnv tells the command the item was asked for, where from, and
  // what the asker waived, so it can drop the rules that only exist to spare
  // reviews nobody asked for, and keep the ones a Slack ask still owes.
  const one = discoverOne ?? ((ref, r) => runDiscover(root, def, def.request, { ref }, requestEnv(r)));
  const requests = def.request ? readRequests(root, name, now) : [];
  const requestedIds = new Map();
  const settledRefs = new Set();
  for (const r of requests) {
    let items;
    try {
      items = await one(r.ref, r);
    } catch (e) {
      if (!dryRun) appendEvent(root, name, { event: "error", reason: `request ${r.ref}: ${e.message}` });
      continue;
    }
    if (!items.length) settledRefs.add(r.ref);
    for (const item of items) {
      if (!isObject(item) || typeof item.id !== "string") continue;
      found = found.filter((f) => f?.id !== item.id);
      found.push({ ...item, requested: true, request_source: r.slack ? "slack" : "hand", ...(r.over_budget === true ? { over_budget: true } : {}) });
      requestedIds.set(item.id, r.ref);
    }
  }
  // Where an item's done mark is, if anywhere: this tree, else (with
  // done.stores) a read-only store such as another machine's synced tree.
  const stores = def.done.stores ? readStores(root).stores : [];
  // A result awaiting the operator, and whether its mark escalates to a full
  // review (the review skill's follow-up: `escalates`, or verdict FULL REVIEW).
  const awaitingOf = (at, vars) => {
    const m = awaitingMark(at, def, vars);
    if (!m) return null;
    const up = isObject(m.data) && (m.data.escalates === true || m.data.verdict === "FULL REVIEW");
    return { awaiting: m.awaiting, hold_kind: m.hold_kind, ...(up ? { escalates: true } : {}) };
  };
  const doneAlready = (item) => {
    try {
      const vars = varsFor(item, { root });
      if (isDone(root, def, vars)) return awaitingOf(root, vars) ?? true;
      const other = stores.find((st) => isDone(st.path, def, vars));
      if (!other) return false;
      return awaitingOf(other.path, vars) ?? other.name;
    } catch {
      return false; // a template the item cannot fill: not provably done
    }
  };
  // What the other loops on this tree are running now, by item id.
  const busy = new Map();
  for (const other of listLoops(root)) {
    if (other === name) continue;
    const timeout = loadDef(root, other).def?.act.timeout ?? 60 * MIN;
    for (const [id, rec] of Object.entries(readState(root, other).items)) if (stillRunning(rec, timeout)) busy.set(id, other);
  }
  const budget = def.caps.usd_per_day ? { projected: projectedCost(root, def) } : null;
  // Discovery's PR snapshot, written by the discover that just ran: which
  // pull requests it saw merged or closed.
  const snap = readSnapshot(root, name);
  const closed = (id) => isFresh(snap, def.every, now) && isClosed(snap, id);
  const p = plan(def, state, found, now, { doneAlready, busy, budget, closed });
  const lastTick = () => {
    const reasons = {};
    for (const s of p.skipped) reasons[s.reason] = (reasons[s.reason] ?? 0) + 1;
    return { at: now.toISOString(), found: found.length, dispatched: p.dispatch.length, skipped: reasons, in_hours: p.open, took_ms: Date.now() - startedAt };
  };
  p.state.last_tick = lastTick();
  delete p.state.tick_in_progress;
  // An item that names its own mode (the pull-request command's follow-up)
  // runs in it: a triage decides how much act a change needs, and such an
  // item has already said. Neither triage nor a `mode` in vars overrides it.
  for (const d of p.dispatch) {
    const own = itemMode(d.item);
    if (own) d.mode = own;
  }
  if (dryRun) return { def, ...p };
  // Triage: each act the plan picked gets its mode before it starts. A
  // "skip" settles the item for this generation without an act and gives
  // back the slot the plan counted for it.
  if (def.act.triage) {
    const day = localDay(now, def.hours?.tz);
    const kept = [];
    for (const d of p.dispatch) {
      if (d.mode) {
        kept.push(d);
        continue;
      }
      const rec = p.state.items[d.item.id];
      const t = await triageFor(root, def, d.item, runTriage ? { runTriage } : {});
      rec.triage = { ...t, generation: d.item.generation, at: new Date().toISOString() };
      // A triage that could not answer runs the act in full: a fallback,
      // recorded in the tree's fallbacks.jsonl (loop/fallbacks.mjs).
      if (t.by === "fallback") appendFallback(root, { at: rec.triage.at, source: `loop:${name}`, kind: "triage_fallback", pr: /^[^/\s]+\/[^#\s]+#\d+$/.test(d.item.id) ? d.item.id : null, head: d.item.vars?.head ?? d.item.head ?? null, from: "triage", to: "full mode", reason: t.why, changed_outcome: false });
      appendEvent(root, name, { event: "triage", id: d.item.id, generation: d.item.generation, mode: t.mode, by: t.by, why: t.why, ...(t.cost_usd !== undefined ? { cost_usd: t.cost_usd } : {}) });
      if (t.cost_usd !== undefined) {
        // Triage spends too; it counts in the day's dollars, not as an act.
        if (p.state.spend?.day !== day) p.state.spend = { day, usd: 0, reported: 0, unreported: 0 };
        p.state.spend.usd = Math.round((p.state.spend.usd + t.cost_usd) * 1e6) / 1e6;
      }
      if (t.mode !== "skip") {
        kept.push({ ...d, mode: t.mode });
        continue;
      }
      p.state.dispatched_today = Math.max(0, p.state.dispatched_today - 1);
      if (rec.attempts === 0 && rec.started_day === day) rec.started_today = Math.max(0, (rec.started_today ?? 1) - 1);
      if (d.oldest) p.state.oldest_today = Math.max(0, (p.state.oldest_today ?? 1) - 1);
      const why = triageSkipReason(t.why);
      Object.assign(rec, { status: "skipped", reason: why, picked: null, finished: new Date().toISOString() });
      p.skipped.push({ id: d.item.id, lane: d.lane, reason: why });
      try {
        appendAct(root, name, { id: d.item.id, generation: d.item.generation, session: null, lane: d.lane, started: null, settled: rec.finished, outcome: "triage-skip", cost_usd: t.cost_usd ?? null, mode: "skip", triage: { mode: t.mode, by: t.by, why: t.why } });
      } catch {
        /* the ledger is a record, not the outcome */
      }
    }
    p.dispatch = kept;
    p.state.last_tick = lastTick();
  }
  // An act that ended while this pass awaited discover (or triage) was
  // settled on disk by its exit handler; this pass's copy still says running.
  // Without this, the write below would put `running` back over its outcome
  // until the next pass reaped it again.
  keepSettled(readState(root, name), p.state);
  for (const d of p.dispatch) {
    dispatchOne(root, def, p.state, d, (id, why, ended) => {
      // A later pass may have written state since this one: settle against
      // what is on disk now, never against this pass's copy.
      const current = readState(root, name);
      settle(root, def, current, id, why, ended);
      writeState(root, name, current);
      onSettled?.(id);
    }, listProcesses ? { listProcesses } : {});
    runOnDispatch(root, name, def, d.item.id, p.state.items[d.item.id]);
  }
  for (const [id, ref] of requestedIds) {
    const status = p.state.items[id]?.status;
    // Settled on done, not on dispatch: a run that ends without its done mark
    // (the head moved mid-run, say) leaves the request standing, so the next
    // generation is still asked for.
    if (["done", "skipped", "deadletter"].includes(status)) settledRefs.add(ref);
  }
  dropRequests(root, name, settledRefs, now);
  for (const n of p.notices) {
    appendEvent(root, name, { event: n.kind === "hold" ? "hold" : n.kind === "budget" ? "budget" : "attention", ...n });
    // The budget is the loop's own limit, said once a day to whatever notify
    // the loop has, whichever kinds it names.
    if (n.kind === "budget" && def.notify) runNotify(root, name, def, n);
    else if (n.kind === "hold" && def.notify?.hold_kinds.includes(n.hold_kind)) runNotify(root, name, def, n);
    else if (n.kind === "attention" && n.attention_kind && def.notify?.attention_kinds.includes(n.attention_kind)) runNotify(root, name, def, n);
  }
  appendEvent(root, name, { event: "tick", found: found.length, dispatched: p.dispatch.length, skipped: p.state.last_tick.skipped, in_hours: p.open });
  writeState(root, name, p.state);
  return { def, ...p };
}

/**
 * Carries onto `state` (this pass's copy) every act that the copy holds as
 * running but `disk` shows settled, for the same session: the exit handler
 * settled it while the pass was busy. The day's spend comes too, since the
 * settle added to it. Returns `state`.
 */
export function keepSettled(disk, state) {
  let took = false;
  for (const [id, rec] of Object.entries(state.items)) {
    const there = disk.items?.[id];
    if (rec.status === "running" && there && there.status !== "running" && there.session === rec.session) {
      state.items[id] = there;
      took = true;
    }
  }
  if (took && disk.spend) state.spend = disk.spend;
  return state;
}

const withoutTick = (state) => {
  delete state.tick_in_progress;
  return state;
};

/**
 * Tells a person about a new hold that waits on them, or new attention of a
 * kind they named: runs notify.cmd, filled with the notice's id, url, title,
 * text, hold_kind and kind (the hold or attention kind). Fire and forget: a
 * failure is an event, never a failed pass.
 */
function runNotify(root, name, def, n) {
  let argv;
  try {
    argv = def.notify.cmd.map((a) => fill(a, { machinery: MACHINERY, root, id: n.id, url: n.url ?? "", title: n.title ?? "", text: n.text, hold_kind: n.hold_kind ?? "", kind: n.hold_kind ?? n.attention_kind ?? n.outcome ?? "" }));
  } catch (e) {
    appendEvent(root, name, { event: "error", reason: `notify ${n.id}: ${e.message}` });
    return;
  }
  const [cmd, ...args] = argv;
  execFile(cmd, args, { cwd: root, env: childEnv(root), timeout: MIN }, (err, _out, stderr) => {
    if (err) appendEvent(root, name, { event: "error", reason: `notify ${n.id}: ${String(stderr).trim().split("\n").pop() || err.message}` });
  });
}

/**
 * act.on_dispatch: a command run once for each act the loop starts, right
 * after it starts, filled with that act's vars (the item's fields, the loop's
 * and lane's vars, its session and lane) plus {machinery} and {root}. It is
 * the hook for whatever should hear that work began, and only then: an item
 * held, skipped, settling or over a cap never reaches it. The review loop
 * uses it to put the start reaction on a Slack ask (`hud loop sources {id}
 * --start`); the loop itself knows nothing of Slack. Fire and forget, like
 * notify: a failure is an event, never a failed pass or act.
 */
function runOnDispatch(root, name, def, id, rec) {
  if (!def.act.on_dispatch || !rec) return;
  let argv;
  try {
    argv = def.act.on_dispatch.map((a) => fill(a, { ...(rec.vars ?? {}), machinery: MACHINERY, root }));
  } catch (e) {
    appendEvent(root, name, { event: "error", reason: `on_dispatch ${id}: ${e.message}` });
    return;
  }
  const [cmd, ...args] = argv;
  execFile(cmd, args, { cwd: root, env: childEnv(root), timeout: 2 * MIN }, (err, _out, stderr) => {
    if (err) appendEvent(root, name, { event: "error", reason: `on_dispatch ${id}: ${String(stderr).trim().split("\n").pop() || err.message}` });
  });
}

/**
 * Pass after pass until killed. Children outlive a pass; the process waits for
 * none of them. `onPass(error, plan)` hears each pass, for a job's heartbeat.
 *
 * Supervised, it returns after a pass once the hud code on disk is not the
 * code it started with (code-change.mjs), so systemd or launchd starts it
 * again on the new code. Only with no act in flight: an act's exit handler
 * lives in this process, and returning with one running would hold the
 * process open, passing nothing, until the act ends.
 */
export async function run(root, name, { once = false, onPass, codeChanged = codeWatcher() } = {}) {
  for (;;) {
    const { def, errors } = loadDef(root, name);
    if (errors.length) throw new Error(`loop ${name} is invalid:\n  ${errors.join("\n  ")}`);
    const began = Date.now();
    try {
      const p = await tick(root, name);
      process.stdout.write(`${new Date().toISOString()} ${name}: ${p.dispatch.length} dispatched, ${p.skipped.length} waiting${p.open ? "" : " (outside hours)"}\n`);
      onPass?.(null, p);
    } catch (e) {
      process.stderr.write(`${new Date().toISOString()} ${name}: ${e.message}\n`);
      onPass?.(e);
    }
    if (once) {
      // Stay until this pass's acts settle, so --once is a whole pass.
      while (children.size) await new Promise((r) => setTimeout(r, 1000));
      return;
    }
    if (!children.size) {
      const why = codeChanged();
      if (why) {
        process.stdout.write(why);
        return;
      }
    }
    await waitOrRequest(root, name, nextWait(def.every, Date.now() - began));
  }
}

/**
 * How long to sleep after a pass that took `took` ms: `every` counts from the
 * start of one pass to the start of the next, as the docs say, so a slow
 * discover does not stretch every interval by its own length. A pass longer
 * than `every` is followed by a short rest (30s, or `every` when shorter)
 * rather than none, so a slow upstream is not asked again back to back.
 *
 * Acts never hold a pass up: dispatch starts them and returns, and their
 * outcomes are settled by their exit handlers whenever they end. So no pass
 * waits on running acts, and the cheap work of a pass (requests, the
 * awaiting re-check of done items, last_tick) runs on time while acts run.
 */
export function nextWait(every, took) {
  return Math.max(every - took, Math.min(every, 30_000));
}

/** Sleeps `ms`, or less when a request lands, so a hand-started item does not wait a whole interval. */
async function waitOrRequest(root, name, ms) {
  const file = requestsFile(root, name);
  const mtime = () => {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  };
  const start = mtime();
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, Math.min(5000, until - Date.now())));
    if (mtime() > start) return;
  }
}
