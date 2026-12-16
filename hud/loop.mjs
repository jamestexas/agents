#!/usr/bin/env node
// hud loop — run work on a cycle: find what needs doing, do the most important
// of it, check it got done, and remember, so the next pass only acts on what
// changed.
//
//   hud loop list                      every loop in the tree, with its last tick
//   hud loop tick <name> [--dry-run]   one pass; --dry-run prints the plan and
//                                      changes nothing
//   hud loop run <name> [--once]       pass after pass on the loop's `every`; the
//                                      service runs this
//   hud loop status [<name>] [--json | --rows]
//                                      what the loop knows: every item, its
//                                      lane, its state and why. --rows is one
//                                      JSON row per item, for a card
//   hud loop pending [--audit]         what waits on you, checked now; --audit
//                                      walks every rendered review run and
//                                      exits 1 if pending hides one
//
// A loop is content, not config: $HUD_ROOT/loops/<name>.json (schema
// hud.loop/1, docs/LOOPS.md). It names a `discover` command that prints the
// candidate items, the `lanes` that rank them, an `act` command run once per
// item, a `done` test that says whether the act worked, and the caps. The
// engine knows nothing about what an item is: an item is an id and a
// generation, and the generation is what makes a pass cheap. An item whose
// generation was already done is not acted on again; when the generation
// moves, it is.
//
// Every decision is code, not judgment: whether to keep going, what to pick,
// when to give up. The act may be an agent; the loop around it is not.
//
// State lives beside the definition, in the tree, so it syncs with it:
// loops/<name>/state.json (what the loop knows) and loops/<name>/events.jsonl
// (append-only: one line per dispatch, outcome and tick). An act's output goes
// to .generated/loops/<name>/, which is not content.

import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readStores } from "./server.mjs";
import { addSource, applyBackfill, backfillPlan, closeoutConfig, closeoutFor, normRef, permalinkOf, refsOfSource, runExists, sourcesFor } from "./review-sources.mjs";
import { missedFor, recordClosedByHand, standingMisses } from "./closeout-missed.mjs";

export const SCHEMA = "hud.loop/1";
export const STATE_SCHEMA = "hud.loop-state/1";
const MACHINERY = path.dirname(fileURLToPath(import.meta.url));
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The lane an item matching no lane goes to, ranked last. */
export const OTHER = "other";
const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
/** How long a done generation is remembered after its item stops being discovered. */
export const REMEMBER_DAYS = 14;
/** The first retry waits this long; each later one twice as long, up to BACKOFF_MAX. */
export const BACKOFF_BASE = 30 * MIN;
export const BACKOFF_MAX = 4 * 60 * MIN;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strList = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");

/** "20m", "45s", "2h", "7d" in milliseconds; null for anything else. */
export function parseDuration(v) {
  const m = /^(\d+)(s|m|h|d)$/.exec(String(v ?? ""));
  if (!m || Number(m[1]) === 0) return null;
  return Number(m[1]) * { s: 1000, m: MIN, h: 60 * MIN, d: DAY_MS }[m[2]];
}

/**
 * A definition checked against hud.loop/1, with defaults filled in. Returns
 * { def, errors }: a definition with errors is never run.
 */
export function validateDef(raw, name) {
  const errors = [];
  const d = isObject(raw) ? raw : {};
  if (!isObject(raw)) errors.push("not a JSON object");
  if (d.schema !== SCHEMA) errors.push(`schema must be "${SCHEMA}"`);
  if (!NAME.test(String(name))) errors.push(`name "${name}" must be lowercase letters, digits and dashes`);
  const every = parseDuration(d.every ?? "20m");
  if (every === null) errors.push('every must look like "20m", "45s" or "2h"');
  const caps = { per_day: 20, per_item_per_day: null, concurrent: 2, attempts: 2, ...(isObject(d.caps) ? d.caps : {}) };
  for (const k of ["per_day", "concurrent", "attempts"]) {
    if (!Number.isInteger(caps[k]) || caps[k] < 1) errors.push(`caps.${k} must be a whole number of at least 1`);
  }
  if (caps.per_item_per_day !== null && (!Number.isInteger(caps.per_item_per_day) || caps.per_item_per_day < 1)) {
    errors.push("caps.per_item_per_day must be a whole number of at least 1, or left out for no limit");
  }
  if (d.vars !== undefined && !(isObject(d.vars) && Object.values(d.vars).every((v) => typeof v === "string"))) errors.push("vars must map names to strings");
  const other = d.other ?? "act";
  if (!["act", "hold"].includes(other)) errors.push(`other must be "act" or "hold", not ${JSON.stringify(d.other)}`);
  const quiet = d.quiet === undefined ? 0 : parseDuration(d.quiet);
  if (quiet === null) errors.push('quiet must look like "15m"');
  const hours = d.hours === undefined ? null : checkHours(d.hours, errors);
  const lanes = [];
  for (const [i, l] of (Array.isArray(d.lanes) ? d.lanes : []).entries()) {
    if (!isObject(l) || typeof l.name !== "string" || !l.name) {
      errors.push(`lanes[${i}] needs a name`);
      continue;
    }
    const match = isObject(l.match) ? l.match : {};
    for (const k of ["paths", "tickets", "repos", "authors", "groups"]) {
      if (match[k] !== undefined && !strList(match[k])) errors.push(`lanes[${i}].match.${k} must be a list of strings`);
    }
    if (l.vars !== undefined && !(isObject(l.vars) && Object.values(l.vars).every((v) => typeof v === "string"))) errors.push(`lanes[${i}].vars must map names to strings`);
    if (l.name === OTHER) errors.push(`lanes[${i}] cannot be named "${OTHER}": that is where items matching no lane go`);
    lanes.push({ name: l.name, match: { paths: match.paths ?? [], tickets: match.tickets ?? [], repos: match.repos ?? [], authors: match.authors ?? [], groups: match.groups ?? [] }, vars: l.vars ?? {} });
  }
  if (d.lanes !== undefined && !Array.isArray(d.lanes)) errors.push("lanes must be a list");
  if (!strList(d.discover) || d.discover.length === 0) errors.push("discover must be a command: a non-empty list of strings");
  if (d.request !== undefined && (!strList(d.request) || !d.request.some((a) => a.includes("{ref}")))) errors.push("request must be a command naming {ref}, like discover's for one item");
  // null: no notify, and none inherited from loops/_defaults.json.
  const notify = d.notify === undefined || d.notify === null ? null : isObject(d.notify) ? d.notify : {};
  if (notify && (!strList(notify.cmd) || notify.cmd.length === 0)) errors.push("notify.cmd must be a command: a non-empty list of strings");
  const kindsOk = (k) => k === undefined || (strList(k) && k.length > 0);
  if (notify && notify.outcomes !== undefined && !(strList(notify.outcomes) && notify.outcomes.length > 0 && notify.outcomes.every((o) => OUTCOMES.includes(o)))) {
    errors.push(`notify.outcomes must list act outcomes to notify on, from ${OUTCOMES.join(", ")}`);
  }
  if (notify && (!kindsOk(notify.hold_kinds) || !kindsOk(notify.attention_kinds) || (notify.hold_kinds === undefined && notify.attention_kinds === undefined && notify.outcomes === undefined))) {
    errors.push("notify must list the hold_kinds, attention_kinds and/or outcomes to notify on, like hold_kinds: [\"you\"]");
  }
  let oldest = null;
  if (d.oldest !== undefined) {
    const o = isObject(d.oldest) ? d.oldest : {};
    if (!Number.isInteger(o.per_day) || o.per_day < 1) errors.push("oldest.per_day must be a whole number of at least 1");
    const minAge = o.min_age === undefined ? 0 : parseDuration(o.min_age);
    if (minAge === null) errors.push('oldest.min_age must look like "7d" or "36h"');
    if (o.holds !== undefined && !strList(o.holds)) errors.push("oldest.holds must list hold kinds, like [\"team\"]");
    if (o.only !== undefined && typeof o.only !== "boolean") errors.push("oldest.only must be true or false");
    oldest = { per_day: o.per_day, min_age: minAge ?? 0, holds: strList(o.holds) ? o.holds : [], only: o.only === true };
  }
  const act = isObject(d.act) ? d.act : {};
  if (!strList(act.cmd) || act.cmd.length === 0) errors.push("act.cmd must be a command: a non-empty list of strings");
  const timeout = parseDuration(act.timeout ?? "60m");
  if (timeout === null) errors.push('act.timeout must look like "60m"');
  if (act.env !== undefined && !(isObject(act.env) && Object.values(act.env).every((v) => typeof v === "string"))) errors.push("act.env must map names to strings");
  if (act.cost_field !== undefined && (typeof act.cost_field !== "string" || !act.cost_field)) errors.push('act.cost_field must name the field an act\'s last JSON line reports its cost in, like "total_cost_usd"');
  const done = isObject(d.done) ? d.done : null;
  if (!done || typeof done.file !== "string" || !done.file) errors.push("done.file must name the file an act leaves behind");
  if (done && done.equals !== undefined && !(isObject(done.equals) && Object.values(done.equals).every((v) => !Array.isArray(v) || v.length > 0))) errors.push("done.equals must be an object of field: value or field: [values]");
  if (done && done.stores !== undefined && typeof done.stores !== "boolean") errors.push("done.stores must be true or false");
  if (done && done.not !== undefined && !isObject(done.not)) errors.push("done.not must be an object of field: value");
  const awaiting = done && done.awaiting !== undefined && done.awaiting !== null ? done.awaiting : undefined;
  if (
    awaiting !== undefined &&
    !(
      isObject(awaiting) &&
      isObject(awaiting.equals) &&
      Object.keys(awaiting.equals).length > 0 &&
      Object.values(awaiting.equals).every((v) => !Array.isArray(v) || v.length > 0) &&
      (awaiting.reason === undefined || typeof awaiting.reason === "string") &&
      (awaiting.hold_kind === undefined || (typeof awaiting.hold_kind === "string" && awaiting.hold_kind)) &&
      (awaiting.check === undefined || (strList(awaiting.check) && awaiting.check.length > 0))
    )
  )
    errors.push("done.awaiting must be { equals: {field: value or [values]}, reason?: string, hold_kind?: string, check?: command }");
  return {
    errors,
    def: {
      name,
      title: typeof d.title === "string" ? d.title : name,
      every,
      quiet,
      other,
      vars: isObject(d.vars) ? d.vars : {},
      hours,
      caps,
      oldest,
      lanes,
      discover: d.discover,
      request: strList(d.request) ? d.request : null,
      notify: notify && strList(notify.cmd) && (strList(notify.hold_kinds) || strList(notify.attention_kinds) || strList(notify.outcomes))
        ? { cmd: notify.cmd, hold_kinds: strList(notify.hold_kinds) ? notify.hold_kinds : [], attention_kinds: strList(notify.attention_kinds) ? notify.attention_kinds : [], outcomes: strList(notify.outcomes) ? notify.outcomes : [] }
        : null,
      act: { cmd: act.cmd, cwd: typeof act.cwd === "string" ? act.cwd : null, env: act.env ?? {}, timeout, cost_field: typeof act.cost_field === "string" && act.cost_field ? act.cost_field : null },
      done: done
        ? {
            file: done.file,
            equals: done.equals ?? {},
            not: done.not ?? {},
            stores: done.stores === true,
            awaiting: isObject(done.awaiting)
              ? {
                  equals: done.awaiting.equals,
                  reason: typeof done.awaiting.reason === "string" ? done.awaiting.reason : null,
                  hold_kind: done.awaiting.hold_kind || "you",
                  check: strList(done.awaiting.check) && done.awaiting.check.length ? done.awaiting.check : null,
                }
              : null,
          }
        : null,
    },
  };
}

/**
 * An `hours` table checked: weekdays (default Monday to Friday), a half-open
 * "HH:MM" window and an optional IANA time zone. Errors are pushed onto
 * `errors`; the value comes back filled in either way. A command job reads
 * the same table, so it is checked by the same code.
 */
export function checkHours(raw, errors) {
  const h = isObject(raw) ? raw : {};
  const days = h.days ?? [1, 2, 3, 4, 5];
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!Array.isArray(days) || !days.every((x) => Number.isInteger(x) && x >= 0 && x <= 6)) errors.push("hours.days must list weekdays 0 (Sunday) to 6");
  if (!hhmm.test(h.from ?? "") || !hhmm.test(h.to ?? "")) errors.push('hours.from and hours.to must be "HH:MM"');
  let tz = null;
  if (h.tz !== undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: h.tz });
      tz = h.tz;
    } catch {
      errors.push(`hours.tz "${h.tz}" is not a time zone (an IANA name like "America/Denver")`);
    }
  }
  return { days, from: h.from, to: h.to, tz };
}

/**
 * The wall clock in a time zone: weekday (0 is Sunday), minutes past midnight
 * and calendar day. No zone: this machine's.
 */
export function wallClock(now = new Date(), tz = null) {
  const p = (n) => String(n).padStart(2, "0");
  if (!tz) return { day: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes(), date: `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}` };
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  return { day, minutes: Number(parts.hour) * 60 + Number(parts.minute), date: `${parts.year}-${parts.month}-${parts.day}` };
}

/** Whether `now` falls inside the loop's hours, in its time zone. No hours: always. */
export function inHours(def, now = new Date()) {
  if (!def.hours) return true;
  const c = wallClock(now, def.hours.tz);
  if (!def.hours.days.includes(c.day)) return false;
  const at = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  return c.minutes >= at(def.hours.from) && c.minutes < at(def.hours.to);
}

/** The calendar day the daily cap counts, in the loop's time zone. */
export function localDay(now = new Date(), tz = null) {
  return wallClock(now, tz).date;
}

/** Whether a file path is the prefix path or inside it, by whole segments. */
const under = (file, prefix) => {
  const base = prefix.replace(/\/+$/, "");
  return file === base || file.startsWith(base + "/");
};

/**
 * The lane an item belongs to: its own `lane` when it names one the loop has,
 * else the first lane whose match it meets, else OTHER. Lanes are in priority
 * order, so first match is also highest rank. Within a lane, any one key
 * matching is enough: a repo by equality; a path by prefix, whole segments; a
 * ticket by equality, or by prefix when the pattern ends in `*`; an author by
 * equality; a group when the item lists it in its `groups`.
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
        l.match.groups.some((g) => groups.includes(g)),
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
  return Object.assign({}, ...others.map((n) => byName.get(n)?.vars ?? {}), byName.get(lane)?.vars ?? {});
}

/** Fills `{key}` from vars. Throws on a key with no value, so a half-built command never runs. */
export function fill(template, vars) {
  return template.replace(/\{([a-z_]+)\}/g, (_, k) => {
    const v = vars[k];
    if (v === undefined || v === null || v === "") throw new Error(`no value for {${k}}`);
    return String(v);
  });
}

const expandHome = (p) => (p && p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

/** An item's scalar fields: what a template can name. */
function itemVars(item) {
  const vars = {};
  for (const [k, v] of Object.entries(item)) if (typeof v === "string" || typeof v === "number") vars[k] = v;
  return vars;
}

/** The template vars for an item: its scalar fields, plus the run's own. */
function varsFor(item, extra) {
  return { ...itemVars(item), machinery: MACHINERY, ...extra };
}

/** Item fields that say who a hold is about, copied onto the record while the hold stands. */
const HOLD_DETAIL = ["hold_by", "hold_review", "hold_for"];

/** An empty state for a loop that has never run. */
export function emptyState(name) {
  return { schema: STATE_SCHEMA, name, day: null, dispatched_today: 0, items: {}, last_tick: null };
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
 */
export function plan(def, prev, found, now = new Date(), { doneAlready = () => false, busy = new Map() } = {}) {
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
  for (const item of found) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id || typeof item.generation !== "string" || !item.generation) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const lane = laneOf(item, def.lanes);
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
    const doneBy = rec.status !== "done" || def.done?.awaiting ? doneAlready(item) : false;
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
  for (const e of ordered) {
    let reason = null;
    if (!open && e.item.requested !== true) reason = "outside hours";
    else if (state.dispatched_today >= def.caps.per_day) reason = `daily cap of ${def.caps.per_day} reached`;
    else if (def.caps.per_item_per_day && e.rec.attempts === 0 && e.rec.started_day === day && (e.rec.started_today ?? 0) >= def.caps.per_item_per_day) {
      reason = `already started ${e.rec.started_today} time(s) today (cap ${def.caps.per_item_per_day} per item)`;
    } else if (slots <= 0) reason = `no free slot (${def.caps.concurrent} at once)`;
    if (reason) {
      if (e.hold) Object.assign(e.rec, { status: "held", reason: e.hold });
      skipped.push({ id: e.item.id, lane: e.lane, reason: e.hold ? `held: ${e.hold}` : reason });
      continue;
    }
    slots--;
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
  return { state, dispatch, skipped, notices, open };
}

/**
 * Whether an act left its mark: the first file matching `done.file` (one `*`
 * per path segment allowed, filled from the item first) whose JSON has every
 * `done.equals` field at its filled value (or at one of them, for a list:
 * a mark an operator may move on, as from rendered to posted, stays done) and
 * no `done.not` field at its value. `not` is for a mark that looks finished but is not the work: a
 * preliminary pass, a dry run.
 */
export function isDone(root, def, vars) {
  return doneMark(root, def, vars) !== null;
}

/** The JSON of the first file that satisfies the done test (see isDone), or null. */
export function doneMark(root, def, vars) {
  return doneMarkFile(root, def, vars)?.data ?? null;
}

/** As doneMark, with the file it came from: `{file, data}`, or null. */
export function doneMarkFile(root, def, vars) {
  const pattern = fill(def.done.file, vars);
  const filled = (v) => (typeof v === "string" ? fill(v, vars) : v);
  const want = Object.fromEntries(Object.entries(def.done.equals).map(([k, v]) => [k, Array.isArray(v) ? v.map(filled) : filled(v)]));
  const refuse = Object.fromEntries(Object.entries(def.done.not ?? {}).map(([k, v]) => [k, typeof v === "string" ? fill(v, vars) : v]));
  for (const file of globFiles(root, pattern)) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (Object.entries(want).every(([k, v]) => (Array.isArray(v) ? v.includes(data?.[k]) : data?.[k] === v)) && !Object.entries(refuse).some(([k, v]) => data?.[k] === v)) return { file, data };
  }
  return null;
}

/**
 * With done.awaiting: whether the done mark says the act finished but its
 * result waits on the operator, as `{awaiting: <reason>, hold_kind}`, else
 * null. The reason is filled from the mark's own scalar fields, then the
 * item's, so "rendered {verdict} at {head}, not posted" reads the run.
 */
export function awaitingFor(root, def, vars) {
  const m = awaitingMark(root, def, vars);
  return m ? { awaiting: m.awaiting, hold_kind: m.hold_kind } : null;
}

/** As awaitingFor, with the done mark it read: `{awaiting, hold_kind, file, data}`, or null. */
export function awaitingMark(root, def, vars) {
  const aw = def.done?.awaiting;
  if (!aw) return null;
  const mark = doneMarkFile(root, def, vars);
  const data = mark?.data;
  if (!isObject(data)) return null;
  const filled = (v) => (typeof v === "string" ? fill(v, vars) : v);
  const match = Object.entries(aw.equals).every(([k, v]) => (Array.isArray(v) ? v.map(filled).includes(data[k]) : data[k] === filled(v)));
  if (!match) return null;
  const scalars = Object.fromEntries(Object.entries(data).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v)).map(([k, v]) => [k, String(v)]));
  let reason = "the act finished; its result waits on you";
  if (aw.reason) {
    try {
      reason = fill(aw.reason, { ...vars, ...scalars });
    } catch {
      reason = aw.reason;
    }
  }
  return { awaiting: reason, hold_kind: aw.hold_kind || "you", file: mark.file, data };
}

/** Paths under root matching a pattern whose segments may contain `*`. */
export function globFiles(root, pattern) {
  let dirs = [root];
  const parts = pattern.split("/").filter(Boolean);
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const re = new RegExp("^" + part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
    const next = [];
    for (const dir of dirs) {
      let names;
      try {
        names = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of names) {
        if (!re.test(d.name)) continue;
        if (last ? d.isFile() : d.isDirectory()) next.push(path.join(dir, d.name));
      }
    }
    dirs = next;
  }
  return dirs.sort();
}

// ------------------------------------------------------------------ the tree

export const loopsDir = (root) => path.join(root, "loops");
const defFile = (root, name) => path.join(loopsDir(root), `${name}.json`);
const stateFile = (root, name) => path.join(loopsDir(root), name, "state.json");
const eventsFile = (root, name) => path.join(loopsDir(root), name, "events.jsonl");
const requestsFile = (root, name) => path.join(loopsDir(root), name, "requests.jsonl");

/** How long a request waits for its item to be acted on before it lapses. */
export const REQUEST_TTL_MS = DAY_MS;

/**
 * Asks the loop to act on one item by hand. Appended, never rewritten here,
 * so it cannot race the running loop's own writes; the next pass reads it.
 */
export function addRequest(root, name, ref, now = new Date()) {
  const file = requestsFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ref, at: now.toISOString() })}\n`);
}

/** Pending requests, newest per ref, lapsed ones dropped. */
export function readRequests(root, name, now = new Date()) {
  let text = "";
  try {
    text = fs.readFileSync(requestsFile(root, name), "utf8");
  } catch {
    return [];
  }
  const byRef = new Map();
  for (const line of text.split("\n")) {
    try {
      const r = JSON.parse(line);
      if (typeof r?.ref === "string" && now - Date.parse(r.at) < REQUEST_TTL_MS) byRef.set(r.ref, r);
    } catch {
      /* a torn or foreign line */
    }
  }
  return [...byRef.values()];
}

/**
 * Drops the requests this pass settled, re-reading the file first so a
 * request appended while the pass ran survives.
 */
function dropRequests(root, name, settled, now) {
  if (!settled.size) return;
  const pending = readRequests(root, name, now).filter((r) => !settled.has(r.ref));
  const file = requestsFile(root, name);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, pending.map((r) => JSON.stringify(r)).join("\n") + (pending.length ? "\n" : ""));
  fs.renameSync(tmp, file);
}
const logDir = (root, name) => path.join(root, ".generated", "loops", name);

export function loadDef(root, name) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(defFile(root, name), "utf8"));
  } catch (e) {
    return { def: null, errors: [e.code === "ENOENT" ? `no loop ${name}: ${defFile(root, name)} does not exist` : `${defFile(root, name)}: ${e.message}`] };
  }
  const defaults = loadDefaults(root);
  const { merged, inherited } = applyDefaults(raw, defaults.errors.length ? null : defaults.value);
  const r = validateDef(merged, name);
  if (r.def) r.def.inherited = inherited;
  return { ...r, warnings: defaults.errors };
}

// ------------------------------------------------------------------ defaults

/**
 * loops/_defaults.json: what every loop on the tree gets unless it says
 * otherwise, so a feed every loop shares (its notify, the done.awaiting that
 * turns a finished result into a hold on the operator) is written once
 * instead of copied into each loop. The leading underscore keeps it out of
 * the loop list: it is not a loop. Only these keys are inherited, each whole:
 *
 *   notify          when the loop has no notify; `"notify": null` opts out
 *   done.awaiting   when the loop's done has no awaiting; null opts out
 *
 * A defaults file that does not check out is applied to nothing, and every
 * loop says why (`warnings`), rather than stopping every loop on the tree.
 */
export const DEFAULTS_FILE = "_defaults.json";
const INHERITABLE = ["notify", "done"];
// Settings of the tree, not of any loop, that live in the same file:
//
//   pending_kinds   the hold kinds `hud loop pending` lists by default
//                   (PENDING_KINDS when unset); `--kind` still filters
const TREE_KEYS = ["pending_kinds"];
/** What `pending` lists by default: holds on you, and on a team of yours someone else already reviewed for. */
export const PENDING_KINDS = ["you", "team"];

/** The hold kinds `pending` lists when no `--kind` is given: _defaults.json's pending_kinds, else PENDING_KINDS. */
export function pendingKinds(root) {
  const d = loadDefaults(root).value;
  return strList(d?.pending_kinds) && d.pending_kinds.length ? d.pending_kinds : PENDING_KINDS;
}

export function loadDefaults(root) {
  const file = path.join(loopsDir(root), DEFAULTS_FILE);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return e.code === "ENOENT" ? { value: null, errors: [] } : { value: null, errors: [`${DEFAULTS_FILE}: ${e.message}; not applied`] };
  }
  const errors = [];
  if (!isObject(raw)) return { value: null, errors: [`${DEFAULTS_FILE}: not a JSON object; not applied`] };
  for (const k of Object.keys(raw)) if (!INHERITABLE.includes(k) && !TREE_KEYS.includes(k)) errors.push(`${DEFAULTS_FILE}: ${k} is not inherited (only notify and done.awaiting are)`);
  if (raw.pending_kinds !== undefined && !(strList(raw.pending_kinds) && raw.pending_kinds.length > 0)) errors.push(`${DEFAULTS_FILE}: pending_kinds must list hold kinds, like ["you"]`);
  if (raw.done !== undefined && !(isObject(raw.done) && Object.keys(raw.done).every((k) => k === "awaiting"))) errors.push(`${DEFAULTS_FILE}: done may hold only awaiting`);
  // Checked by the loop validator itself, on a loop that is otherwise
  // minimal, so a default is held to exactly what a loop's own block is.
  const probe = { schema: SCHEMA, discover: ["true"], act: { cmd: ["true"] }, done: { file: "x", ...(isObject(raw.done) && raw.done.awaiting !== undefined ? { awaiting: raw.done.awaiting } : {}) } };
  if (raw.notify !== undefined) probe.notify = raw.notify;
  errors.push(...validateDef(probe, "defaults").errors.map((e) => `${DEFAULTS_FILE}: ${e}`));
  return errors.length ? { value: null, errors: [...errors.slice(0, -1), `${errors.at(-1)}; not applied`] } : { value: raw, errors: [] };
}

/** A loop's raw definition with the defaults it does not set filled in, and which ones were. */
export function applyDefaults(raw, defaults) {
  if (!isObject(raw) || !isObject(defaults)) return { merged: raw, inherited: [] };
  const merged = { ...raw };
  const inherited = [];
  if (defaults.notify !== undefined && raw.notify === undefined) {
    merged.notify = defaults.notify;
    inherited.push("notify");
  }
  if (isObject(defaults.done) && defaults.done.awaiting !== undefined && isObject(raw.done) && raw.done.awaiting === undefined) {
    merged.done = { ...raw.done, awaiting: defaults.done.awaiting };
    inherited.push("done.awaiting");
  }
  return { merged, inherited };
}

export function listLoops(root) {
  try {
    return fs
      .readdirSync(loopsDir(root))
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .filter((n) => NAME.test(n))
      .sort();
  } catch {
    return [];
  }
}

export function readState(root, name) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(root, name), "utf8"));
    return isObject(s) && isObject(s.items) ? s : emptyState(name);
  } catch {
    return emptyState(name);
  }
}

function writeState(root, name, state) {
  const file = stateFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...state, updated: new Date().toISOString() }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function appendEvent(root, name, event) {
  const file = eventsFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), loop: name, ...event }) + "\n");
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

function runDiscover(root, def, argv = def.discover, extra = {}, env = {}) {
  const [cmd, ...args] = argv.map((a) => fill(a, { machinery: MACHINERY, root, ...extra }));
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: root, env: { ...process.env, HUD_ROOT: root, ...env }, maxBuffer: 16 * 1024 * 1024, timeout: 5 * MIN }, (err, stdout, stderr) => {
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
 * Adds one settled act to the day's spend: its cost when it reported one,
 * else one more act that did not. `usd` sums only what was reported, and a
 * day with nothing reported is shown as not reported, never as $0.
 */
function addSpend(state, def, cost) {
  const day = localDay(new Date(), def.hours?.tz);
  if (state.spend?.day !== day) state.spend = { day, usd: 0, reported: 0, unreported: 0 };
  if (cost === null) state.spend.unreported++;
  else {
    state.spend.usd = Math.round((state.spend.usd + cost) * 1e6) / 1e6;
    state.spend.reported++;
  }
}

/**
 * Settles a running item from its done test: done, else failed with backoff
 * or deadletter. With act.cost_field, the act's log is read for what it cost,
 * whichever process settles it (the one that started it, or reap after a
 * restart), and the cost goes on the event and into the day's spend.
 */
// Act outcomes a loop may notify on. A done act is the work arriving, which
// the operator sees anyway; a failure or a deadletter is work that may
// otherwise go missing without anyone hearing of it.
const OUTCOMES = ["deadletter", "failed"];

function settle(root, def, state, id, why) {
  const rec = state.items[id];
  if (!rec || rec.status !== "running") return;
  const vars = { ...(rec.vars ?? {}), session: rec.session };
  let ok = false;
  try {
    ok = isDone(root, def, vars);
  } catch {
    ok = false;
  }
  rec.finished = new Date().toISOString();
  delete rec.pid;
  delete rec.machine;
  let spent = {};
  if (def.act.cost_field) {
    const cost = costOf(root, def, rec);
    addSpend(state, def, cost);
    if (cost === null) delete rec.cost_usd;
    else rec.cost_usd = cost;
    spent = cost === null ? { cost: "not reported" } : { cost_usd: cost };
  }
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

function dispatchOne(root, def, state, { item, lane, oldest = false }, onExit) {
  const session = crypto.randomUUID();
  // Template values, last wins: the item's own fields, the loop's vars, the
  // lane's vars, then the act's session, lane and root.
  const laneVars = laneVarsFor(item, lane, def.lanes);
  const vars = varsFor(item, { ...def.vars, ...laneVars, session, lane, root });
  const argv = def.act.cmd.map((a) => fill(a, vars));
  const env = { ...process.env, HUD_ROOT: root };
  for (const [k, v] of Object.entries(def.act.env)) env[k] = fill(v, vars);
  const dir = logDir(root, def.name);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, `${item.id.replace(/[^A-Za-z0-9._-]+/g, "_")}-${session.slice(0, 8)}.log`);
  const fd = fs.openSync(log, "a");
  const child = spawn(argv[0], argv.slice(1), { cwd: expandHome(def.act.cwd) || root, env, stdio: ["ignore", fd, fd] });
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
  });
  appendEvent(root, def.name, { event: "dispatch", id: item.id, lane, ...(oldest ? { oldest: true } : {}), generation: item.generation, session, url: rec.url, title: rec.title });
  children.set(item.id, child);
  const timer = setTimeout(() => {
    child.timedOut = true;
    child.kill("SIGTERM");
  }, def.act.timeout);
  timer.unref();
  child.on("error", (e) => {
    child.spawnError = e.message;
  });
  child.on("exit", (code, signal) => {
    clearTimeout(timer);
    children.delete(item.id);
    onExit(item.id, child.spawnError ? `could not start: ${child.spawnError}` : child.timedOut ? `timed out after ${def.act.timeout / MIN}m` : code ? `exited ${code}` : signal ? `killed by ${signal}` : null);
  });
}

/**
 * One pass: reap, discover, plan, dispatch. With dryRun, discover and plan
 * run and nothing is written or started. Returns the plan.
 */
export async function tick(root, name, { dryRun = false, discover = runDiscover, discoverOne, now = new Date(), onSettled } = {}) {
  const { def, errors } = loadDef(root, name);
  if (errors.length) throw new Error(`loop ${name} is invalid:\n  ${errors.join("\n  ")}`);
  const state = readState(root, name);
  const startedAt = Date.now();
  if (!dryRun) {
    reap(root, def, state);
    // A pass's discover and requests can take minutes (a search read page by
    // page, one command per request), and last_tick is written only when
    // the pass ends. Saying a pass is under way lets `status` tell a slow
    // pass from a stopped loop.
    state.tick_in_progress = { at: now.toISOString() };
    // Saved before discover, so the events just written and the state agree
    // even if discover is slow or this process dies before the pass ends.
    writeState(root, name, state);
  }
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
  // HUD_LOOP_REQUEST=1 tells the command the item was asked for, so it can
  // drop the rules that only exist to spare reviews nobody asked for.
  const one = discoverOne ?? ((ref) => runDiscover(root, def, def.request, { ref }, { HUD_LOOP_REQUEST: "1" }));
  const requests = def.request ? readRequests(root, name, now) : [];
  const requestedIds = new Map();
  const settledRefs = new Set();
  for (const r of requests) {
    let items;
    try {
      items = await one(r.ref);
    } catch (e) {
      if (!dryRun) appendEvent(root, name, { event: "error", reason: `request ${r.ref}: ${e.message}` });
      continue;
    }
    if (!items.length) settledRefs.add(r.ref);
    for (const item of items) {
      if (!isObject(item) || typeof item.id !== "string") continue;
      found = found.filter((f) => f?.id !== item.id);
      found.push({ ...item, requested: true });
      requestedIds.set(item.id, r.ref);
    }
  }
  // Where an item's done mark is, if anywhere: this tree, else (with
  // done.stores) a read-only store such as another machine's synced tree.
  const stores = def.done.stores ? readStores(root).stores : [];
  const doneAlready = (item) => {
    try {
      const vars = varsFor(item, { root });
      if (isDone(root, def, vars)) return awaitingFor(root, def, vars) ?? true;
      const other = stores.find((st) => isDone(st.path, def, vars));
      if (!other) return false;
      return awaitingFor(other.path, def, vars) ?? other.name;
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
  const p = plan(def, state, found, now, { doneAlready, busy });
  const reasons = {};
  for (const s of p.skipped) reasons[s.reason] = (reasons[s.reason] ?? 0) + 1;
  p.state.last_tick = { at: now.toISOString(), found: found.length, dispatched: p.dispatch.length, skipped: reasons, in_hours: p.open, took_ms: Date.now() - startedAt };
  delete p.state.tick_in_progress;
  if (dryRun) return { def, ...p };
  // An act that ended while this pass awaited discover was settled on disk
  // by its exit handler; this pass's copy still says running. Without this,
  // the write below would put `running` back over its outcome until the
  // next pass reaped it again.
  keepSettled(readState(root, name), p.state);
  for (const d of p.dispatch) {
    dispatchOne(root, def, p.state, d, (id, why) => {
      // A later pass may have written state since this one: settle against
      // what is on disk now, never against this pass's copy.
      const current = readState(root, name);
      settle(root, def, current, id, why);
      writeState(root, name, current);
      onSettled?.(id);
    });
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
    appendEvent(root, name, { event: n.kind === "hold" ? "hold" : "attention", ...n });
    if (n.kind === "hold" && def.notify?.hold_kinds.includes(n.hold_kind)) runNotify(root, name, def, n);
    else if (n.kind === "attention" && n.attention_kind && def.notify?.attention_kinds.includes(n.attention_kind)) runNotify(root, name, def, n);
  }
  appendEvent(root, name, { event: "tick", found: found.length, dispatched: p.dispatch.length, skipped: reasons, in_hours: p.open });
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
  execFile(cmd, args, { cwd: root, env: { ...process.env, HUD_ROOT: root }, timeout: MIN }, (err, _out, stderr) => {
    if (err) appendEvent(root, name, { event: "error", reason: `notify ${n.id}: ${String(stderr).trim().split("\n").pop() || err.message}` });
  });
}

/**
 * Pass after pass until killed. Children outlive a pass; the process waits for
 * none of them. `onPass(error, plan)` hears each pass, for a job's heartbeat.
 */
export async function run(root, name, { once = false, onPass } = {}) {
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

export function tickNotes(s, def, now = new Date()) {
  const out = [];
  const ago = (iso) => Math.round((now.getTime() - Date.parse(iso)) / MIN);
  const running = Object.values(s.items ?? {}).filter((r) => r.status === "running").length;
  const inProgress = s.tick_in_progress?.at;
  // Discover is stopped at 5m; a pass far past that is one whose process died.
  if (inProgress && ago(inProgress) <= STALE_PASS_MIN) out.push(`a pass is under way, started ${inProgress} (${ago(inProgress)}m ago): its discover and requests are still running`);
  else if (inProgress) out.push(`a pass started ${inProgress} (${ago(inProgress)}m ago) never finished: the loop may have stopped (hud job status ${def?.name ?? s.name})`);
  if (running) out.push(`${running} act${running === 1 ? "" : "s"} running; a pass never waits on them`);
  const t = s.last_tick;
  if (def && t?.at && !inProgress) {
    const late = now.getTime() - Date.parse(t.at) - def.every - (t.took_ms ?? 0);
    if (late > Math.max(def.every, 5 * MIN)) out.push(`the last pass is ${ago(t.at)}m old, past its every of ${def.every / MIN}m, and none is under way: is the loop's job running? (hud job status ${def.name})`);
  }
  return out;
}

function statusText(root, name, store = null, now = new Date()) {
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
  const t = s.last_tick;
  out.push(t ? `last tick ${t.at}: found ${t.found}, dispatched ${t.dispatched}${t.in_hours ? "" : " (outside hours)"}${typeof t.took_ms === "number" ? `, took ${Math.round(t.took_ms / 1000)}s` : ""}` : "never ticked");
  out.push(...tickNotes(s, def, now));
  const lanes = def ? [...def.lanes.map((l) => l.name), OTHER] : [];
  const items = Object.entries(s.items);
  for (const lane of [...lanes, ...new Set(items.map(([, r]) => r.lane).filter((l) => !lanes.includes(l)))]) {
    const inLane = items.filter(([, r]) => (r.lane ?? OTHER) === lane);
    if (!inLane.length) continue;
    out.push("", `## ${lane} (${inLane.length})`);
    for (const [id, r] of inLane) out.push(`- ${r.status.padEnd(10)} ${id}${r.title ? `  ${r.title}` : ""}${r.picked === "oldest" && r.status === "running" ? "  [oldest slot]" : ""}${r.done_by ? `  (done on ${r.done_by})` : ""}${r.reason ? `  — ${r.reason}` : ""}${r.attention ? `  [${r.attention}]` : ""}`);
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
 *               result handled since (posted by hand, say) drops off
 *   held        held for one of `kinds` by discover's own hold; a team hold
 *               is labelled with who reviewed and which team it waits on
 *   deadletter  the act gave up; nothing retries it until it changes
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
  kinds ??= pendingKinds(root);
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
  for (const [name, { tree, state }] of [...live].sort(([a], [b]) => a.localeCompare(b))) {
    const { def } = loadDef(tree.root, name);
    for (const [id, rec] of Object.entries(state.items)) {
      const base = { loop: name, store: tree.store, id, url: rec.url ?? null, title: rec.title ?? null, head: rec.vars?.head ?? null, verdict: null, since: rec.finished ?? null, reason: rec.reason ?? null, hold_kind: rec.hold_kind ?? null, checked: null, unverified: null };
      // The done mark is asked first, whatever the record says. The record
      // is the last pass's (or the last settle's) view: an act that ended
      // since, a state written before the settle marked holds, or an item
      // discover holds for another reason (a team hold, checks running) all
      // leave a rendered, unposted result behind a status that is not
      // `held`+`awaiting`. Read-only: the record is not changed here.
      const mark = def?.done?.awaiting ? findAwaiting(trees, tree, def, rec, id) : null;
      if (mark && kinds.includes(mark.hold_kind)) {
        const row = { ...base, kind: "awaiting", hold_kind: mark.hold_kind, reason: mark.awaiting, verdict: typeof mark.data.verdict === "string" ? mark.data.verdict : null, head: base.head ?? (typeof mark.data.head === "string" ? mark.data.head : null), since: fileTime(mark.file) ?? base.since };
        items.push(row);
        queueCheck(row, mark, rec, tree, def);
        continue;
      }
      if (rec.status === "deadletter") {
        items.push({ ...base, kind: "deadletter" });
        continue;
      }
      // A record held as awaiting whose mark no longer says so: the mark
      // moved on (posted through the review tools), so nothing waits.
      if (rec.status !== "held" || rec.awaiting || !kinds.includes(rec.hold_kind ?? "")) continue;
      // discover's own words for the hold, not a later reason (outside the
      // lanes, say) laid over it, and who it is about when discover said.
      const detail = Object.fromEntries(HOLD_DETAIL.map((k) => [k, typeof rec[k] === "string" ? rec[k] : null]));
      items.push({ ...base, kind: "held", reason: rec.hold ?? rec.reason ?? null, ...detail, label: holdLabel(rec) });
    }
  }
  // With done.awaiting.check, the command confirms the row still waits now:
  // exit 0 yes, HANDLED no (it drops), anything else keeps it unverified.
  function queueCheck(row, mark, rec, tree, def) {
    if (!check || !def.done.awaiting.check) return;
    let argv;
    try {
      argv = def.done.awaiting.check.map((a) => fill(a, { ...recVars(rec, row.id), machinery: MACHINERY, root: tree.root, mark: mark.file, run: path.dirname(mark.file) }));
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
  const RANK = { awaiting: 0, deadletter: 1, held: 2 };
  const byId = new Map();
  for (const r of items.filter((r) => !r.handled)) {
    const prev = byId.get(r.id);
    const where = `${r.loop}${r.store ? ` on ${r.store}` : ""}`;
    if (!prev) byId.set(r.id, { ...r, loops: [where] });
    else if (RANK[r.kind] < RANK[prev.kind]) byId.set(r.id, { ...r, loops: [where, ...prev.loops] });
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
    const what = r.kind === "awaiting" ? `${r.verdict ?? "result"}${r.head ? ` at ${short(r.head)}` : ""}, ${r.since ? `since ${r.since}` : "rendered"}` : r.kind === "deadletter" ? "gave up" : r.kind === "closeout" ? `posted${r.head ? ` at ${short(r.head)}` : ""}, not closed out` : r.hold_kind && r.hold_kind !== "you" ? `held (${r.hold_kind})` : "held";
    const why = r.kind === "awaiting" ? null : r.label ?? r.reason;
    out.push(`  ${r.id}  ${what}${r.loops.length ? `  [${r.loops.join(", ")}]` : ""}${why ? `  ${why}` : ""}${r.unverified ? `  (unverified: ${r.unverified})` : ""}`);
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
  const aw = def?.done?.awaiting;
  if (!aw || aw.check || def.inherited?.includes("done.awaiting")) return [];
  const dflt = loadDefaults(root).value?.done?.awaiting;
  return isObject(dflt) && strList(dflt.check) && dflt.check.length
    ? [`its own done.awaiting has no check, while ${DEFAULTS_FILE}'s has one: hud loop pending lists its results unchecked; add the check, or drop the block to inherit the default`]
    : [];
}

/** Pulls "--flag value" pairs out of argv; the rest, minus bare flags, is positional. */
function valueFlags(argv, names) {
  const values = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (names.includes(argv[i])) values[argv[i]] = argv[++i] ?? "";
    else if (!argv[i].startsWith("--")) positional.push(argv[i]);
  }
  return { values, positional };
}

const USAGE = `usage: hud loop list
       hud loop tick <name> [--dry-run]
       hud loop run <name> [--once]
       hud loop status [<name>] [--json | --rows] [--stores]
       hud loop request <name> <ref> [--slack-channel <id> --slack-ts <ts> [--permalink <url>] [--from <id>]]
       hud loop pending [--json] [--no-check] [--kind <hold kind>]...
       hud loop pending --audit [--json]
       hud loop sources <ref> [--json | --closed]
       hud loop sources --backfill [--dry-run | --write]`;

export async function main(argv, root = process.env.HUD_ROOT || path.join(os.homedir(), "hud")) {
  const [verb, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const [name] = rest.filter((a) => !a.startsWith("--"));
  const need = () => {
    if (!name) throw new Error(USAGE);
    return name;
  };
  switch (verb) {
    case "list": {
      for (const w of loadDefaults(root).errors) process.stderr.write(`hud: ${w}\n`);
      for (const n of listLoops(root)) {
        const { errors } = loadDef(root, n);
        const t = readState(root, n).last_tick;
        process.stdout.write(`${n.padEnd(20)} ${errors.length ? "INVALID" : "ok     "} ${t ? `last tick ${t.at}, dispatched ${t.dispatched}` : "never ticked"}\n`);
        // What the loop's discover could not resolve (a group, a mapping):
        // the loop stays valid, and this is where a person hears about it.
        for (const w of discoverWarnings(root, n)) process.stdout.write(`  warning: ${w}\n`);
        for (const w of configWarnings(root, n)) process.stdout.write(`  warning: ${w}\n`);
      }
      return 0;
    }
    case "tick": {
      const p = await tick(root, need(), { dryRun: flags.has("--dry-run") });
      const w = (s) => process.stdout.write(s + "\n");
      w(`${flags.has("--dry-run") ? "would dispatch" : "dispatched"} ${p.dispatch.length}${p.open ? "" : " (outside hours)"}:`);
      for (const d of p.dispatch) w(`  ${d.lane.padEnd(14)} ${d.item.id}${d.oldest ? "  [oldest slot]" : ""}${d.item.title ? `  ${d.item.title}` : ""}`);
      for (const n of p.notices) w(`  attention ${n.id}: ${n.text}`);
      w(`waiting ${p.skipped.length}:`);
      for (const s of p.skipped) w(`  ${s.lane.padEnd(14)} ${s.id}  — ${s.reason}`);
      return 0;
    }
    case "run":
      await run(root, need(), { once: flags.has("--once") });
      return 0;
    case "request": {
      const { values, positional } = valueFlags(rest, ["--slack-channel", "--slack-ts", "--permalink", "--from"]);
      const ref = positional[1];
      if (!ref) throw new Error(USAGE);
      const slack = values["--slack-channel"] !== undefined || values["--slack-ts"] !== undefined;
      if (slack && (!values["--slack-channel"] || !values["--slack-ts"])) throw new Error("a Slack source needs both --slack-channel and --slack-ts");
      const { def, errors } = loadDef(root, need());
      if (errors.length) throw new Error(`loop ${name} is invalid:\n  ${errors.join("\n  ")}`);
      if (!def.request) throw new Error(`loop ${name} has no "request" command, so it cannot take an item by hand`);
      // The source goes in before the request, so a run the loop starts at
      // once already finds where it was asked for; a bad one refuses both.
      if (slack) {
        const raw = { kind: "slack", channel: values["--slack-channel"], ts: values["--slack-ts"], ...(values["--permalink"] ? { permalink: values["--permalink"] } : {}), ...(values["--from"] ? { from: values["--from"] } : {}) };
        const added = addSource(root, ref, raw, { roots: treesFor(root, { stores: true }).map((t) => t.root) });
        if (added.error) throw new Error(`source not recorded: ${added.error}`);
      }
      addRequest(root, name, ref);
      process.stdout.write(`requested ${ref} on ${name}${slack ? ` (asked in Slack ${values["--slack-channel"]} ${values["--slack-ts"]})` : ""}; the running loop picks it up within seconds, through its checks (holds, caps), and the request stands until the review is done\n`);
      return 0;
    }
    case "sources": {
      const roots = treesFor(root, { stores: true }).map((t) => t.root);
      if (flags.has("--backfill")) {
        if (flags.has("--write") && flags.has("--dry-run")) throw new Error("--write and --dry-run together: pick one");
        const { plan, unmatched } = backfillPlan(root, { hasRun: (ref) => roots.some((r) => runExists(r, ref)), roots });
        const w = (x) => process.stdout.write(x + "\n");
        // Read-only unless --write: the plan is shown, nothing appended.
        const write = flags.has("--write");
        w(`${write ? "attaching" : "would attach"} ${plan.length} source${plan.length === 1 ? "" : "s"}${write ? "" : " (dry run; --write appends them)"}:`);
        for (const p of plan) w(`  ${p.ref}  slack ${p.source.channel} ${p.source.ts}  from ${p.mark}`);
        if (unmatched.length) w(`not matched ${unmatched.length}:`);
        for (const u of unmatched) w(`  ${u.mark}${u.ref ? ` ${u.ref}` : ""}  — ${u.reason}`);
        if (write) w(`attached ${applyBackfill(root, plan, { roots })}`);
        return 0;
      }
      const ref = rest.filter((a) => !a.startsWith("--"))[0];
      if (!ref) throw new Error(USAGE);
      // --closed: the operator reacted by hand; record it so a missed
      // close-out stops waiting on them.
      if (flags.has("--closed")) {
        const rec = recordClosedByHand(root, ref);
        process.stdout.write(`${rec.ref}: recorded as closed out by hand at ${rec.closed_at}\n`);
        return 0;
      }
      const config = closeoutConfig(root);
      const doc = { ref, sources: sourcesFor(roots, ref).map((s) => ({ ...s, permalink: permalinkOf(s, config) })), closeout: closeoutFor(roots, ref), closeout_missed: missedFor(roots, ref) };
      if (flags.has("--json")) process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
      else {
        process.stdout.write(`${ref}: ${doc.sources.length} source${doc.sources.length === 1 ? "" : "s"}${doc.closeout ? `, closed out ${doc.closeout.closed_at}` : ""}\n`);
        if (doc.closeout_missed) process.stdout.write(`  close-out did not run (${doc.closeout_missed.at}): ${doc.closeout_missed.reason}\n`);
        for (const s of doc.sources) process.stdout.write(`  slack ${s.channel} ${s.ts}${s.permalink ? `  ${s.permalink}` : ""}\n`);
      }
      return 0;
    }
    case "pending": {
      if (flags.has("--audit")) {
        const doc = await audit(root);
        process.stdout.write((flags.has("--json") ? JSON.stringify(doc, null, 2) : auditText(doc)) + "\n");
        return doc.hidden.length || doc.unknown.length ? 1 : 0;
      }
      const kinds = rest.flatMap((a, i) => (rest[i - 1] === "--kind" ? [a] : []));
      const doc = await pending(root, { kinds: kinds.length ? kinds : undefined, check: !flags.has("--no-check") });
      process.stdout.write((flags.has("--json") ? JSON.stringify(doc, null, 2) : pendingText(doc)) + "\n");
      return 0;
    }
    case "status": {
      const stores = flags.has("--stores");
      if (flags.has("--rows")) {
        process.stdout.write(JSON.stringify(rows(root, name ? [name] : undefined, { stores })) + "\n");
        return 0;
      }
      const found = treesFor(root, { stores }).flatMap((t) => (name ? [name] : listLoops(t.root)).filter((n) => fs.existsSync(path.join(loopsDir(t.root), `${n}.json`))).map((n) => ({ ...t, name: n })));
      if (flags.has("--json")) {
        process.stdout.write(JSON.stringify(found.map((f) => ({ name: f.name, store: f.store, ...readState(f.root, f.name) })), null, 2) + "\n");
        return 0;
      }
      process.stdout.write((found.length ? found.map((f) => statusText(f.root, f.name, f.store)).join("\n\n") : "no loops: add one at loops/<name>.json") + "\n");
      return 0;
    }
    default:
      process.stderr.write(USAGE + "\n");
      return 2;
  }
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      process.stderr.write(e.message + "\n");
      process.exitCode = 1;
    },
  );
}
