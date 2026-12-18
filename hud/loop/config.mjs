// hud loop: a loop's definition. The hud.loop/1 schema and its validation,
// loops/_defaults.json and what a loop inherits from it, hours and the
// calendar day, the {key} templates an item's commands are filled from, and
// finding and loading a loop's definition in the tree. Reads files; writes
// none. Imports nothing from the other loop modules.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA = "hud.loop/1";
export const STATE_SCHEMA = "hud.loop-state/1";
// The hud/ directory ({machinery} in a template): this file's parent's parent.
export const MACHINERY = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The lane an item matching no lane goes to, ranked last. */
export const OTHER = "other";
export const MIN = 60_000;
export const DAY_MS = 24 * 60 * MIN;
/** How long a done generation is remembered after its item stops being discovered. */
export const REMEMBER_DAYS = 14;
/** The first retry waits this long; each later one twice as long, up to BACKOFF_MAX. */
export const BACKOFF_BASE = 30 * MIN;
export const BACKOFF_MAX = 4 * 60 * MIN;

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const strList = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");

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
  // A daily dollar budget, optional: left out, the key stays absent.
  if (caps.usd_per_day !== undefined && !(typeof caps.usd_per_day === "number" && Number.isFinite(caps.usd_per_day) && caps.usd_per_day > 0)) {
    errors.push("caps.usd_per_day must be a positive number of dollars, or left out for no budget");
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
    for (const k of ["paths", "tickets", "repos", "authors", "groups", "modes"]) {
      if (match[k] !== undefined && !strList(match[k])) errors.push(`lanes[${i}].match.${k} must be a list of strings`);
    }
    if (l.vars !== undefined && !(isObject(l.vars) && Object.values(l.vars).every((v) => typeof v === "string"))) errors.push(`lanes[${i}].vars must map names to strings`);
    if (l.name === OTHER) errors.push(`lanes[${i}] cannot be named "${OTHER}": that is where items matching no lane go`);
    lanes.push({ name: l.name, match: { paths: match.paths ?? [], tickets: match.tickets ?? [], repos: match.repos ?? [], authors: match.authors ?? [], groups: match.groups ?? [], modes: match.modes ?? [] }, vars: l.vars ?? {} });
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
  const triage = act.triage === undefined ? null : checkTriage(act.triage, errors);
  if (act.on_dispatch !== undefined && !(strList(act.on_dispatch) && act.on_dispatch.length > 0)) errors.push("act.on_dispatch must be a command: a non-empty list of strings, filled like act.cmd");
  const done = isObject(d.done) ? d.done : null;
  if (!done || typeof done.file !== "string" || !done.file) errors.push("done.file must name the file an act leaves behind");
  if (done && done.equals !== undefined && !(isObject(done.equals) && Object.values(done.equals).every((v) => !Array.isArray(v) || v.length > 0))) errors.push("done.equals must be an object of field: value or field: [values]");
  if (done && done.stores !== undefined && typeof done.stores !== "boolean") errors.push("done.stores must be true or false");
  if (done && done.not !== undefined && !isObject(done.not)) errors.push("done.not must be an object of field: value");
  const awaiting = done && done.awaiting !== undefined && done.awaiting !== null ? done.awaiting : undefined;
  if (awaiting !== undefined && !awaitingOk(awaiting)) errors.push("done.awaiting must be { equals: {field: value or [values]}, reason?: string, hold_kind?: string, check?: command }");
  // done.modes: a done test of its own for an act run in a named mode (the
  // pull-request command's follow-up leaves a different mark than a review).
  const modes = {};
  if (done && done.modes !== undefined) {
    if (!isObject(done.modes)) errors.push("done.modes must map a mode to { file?, equals?, not?, awaiting? }");
    else
      for (const [m, o] of Object.entries(done.modes)) {
        const at = `done.modes.${m}`;
        if (!isObject(o)) {
          errors.push(`${at} must be { file?, equals?, not?, awaiting? }`);
          continue;
        }
        if (o.file !== undefined && (typeof o.file !== "string" || !o.file)) errors.push(`${at}.file must name the file the act leaves behind`);
        if (o.equals !== undefined && !(isObject(o.equals) && Object.values(o.equals).every((v) => !Array.isArray(v) || v.length > 0))) errors.push(`${at}.equals must be an object of field: value or field: [values]`);
        if (o.not !== undefined && !isObject(o.not)) errors.push(`${at}.not must be an object of field: value`);
        if (o.awaiting !== undefined && o.awaiting !== null && !awaitingOk(o.awaiting)) errors.push(`${at}.awaiting must be null or { equals, reason?, hold_kind?, check? }`);
        modes[m] = {
          ...(typeof o.file === "string" && o.file ? { file: o.file } : {}),
          ...(isObject(o.equals) ? { equals: o.equals } : {}),
          ...(isObject(o.not) ? { not: o.not } : {}),
          ...(o.awaiting === null ? { awaiting: null } : isObject(o.awaiting) ? { awaiting: normAwaiting(o.awaiting) } : {}),
        };
      }
  }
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
      act: { cmd: act.cmd, cwd: typeof act.cwd === "string" ? act.cwd : null, env: act.env ?? {}, timeout, cost_field: typeof act.cost_field === "string" && act.cost_field ? act.cost_field : null, triage, on_dispatch: strList(act.on_dispatch) && act.on_dispatch.length ? act.on_dispatch : null },
      done: done
        ? {
            file: done.file,
            equals: done.equals ?? {},
            not: done.not ?? {},
            stores: done.stores === true,
            awaiting: isObject(done.awaiting) ? normAwaiting(done.awaiting) : null,
            modes,
          }
        : null,
    },
  };
}

/** Whether a done.awaiting block has the shape the loop reads. */
function awaitingOk(a) {
  return (
    isObject(a) &&
    isObject(a.equals) &&
    Object.keys(a.equals).length > 0 &&
    Object.values(a.equals).every((v) => !Array.isArray(v) || v.length > 0) &&
    (a.reason === undefined || typeof a.reason === "string") &&
    (a.hold_kind === undefined || (typeof a.hold_kind === "string" && a.hold_kind)) &&
    (a.check === undefined || (strList(a.check) && a.check.length > 0))
  );
}

/** A done.awaiting block as the loop keeps it. */
function normAwaiting(a) {
  return {
    equals: a.equals,
    reason: typeof a.reason === "string" ? a.reason : null,
    hold_kind: a.hold_kind || "you",
    check: strList(a.check) && a.check.length ? a.check : null,
  };
}

/**
 * The done test for an act, from its vars: the loop's own, with the parts a
 * `done.modes` entry for the act's mode replaces (an `awaiting` of null
 * there drops the base's). An item that names its own `mode` is tested by
 * its mode's entry; any other mode, or none, by the base.
 */
export function doneFor(def, vars) {
  const modes = def.done?.modes ?? {};
  const m = typeof vars?.mode === "string" && Object.hasOwn(modes, vars.mode) ? modes[vars.mode] : null;
  return m ? { ...def.done, ...m } : def.done;
}

/** Whether any done test of the loop has an awaiting block: the base's or a mode's. */
export function hasAwaiting(def) {
  return Boolean(def.done?.awaiting) || Object.values(def.done?.modes ?? {}).some((m) => Boolean(m.awaiting));
}

/**
 * The mode a full review runs in when the loop must run one at a head whose
 * review mark is already on disk: a follow-up that escalated to FULL REVIEW,
 * or a request for a head the operator already reviewed. It fills `{mode}`
 * and HUD_REVIEW_MODE, so the review skill's act (`/review {url} {mode}`)
 * reads `/review <url> --engage --fresh`: a full review that settles every
 * thread. --fresh because the head is one /review already covered, and
 * /review reuses that run rather than reviewing it again unless told to;
 * --engage alone is reused, the act leaves no new mark, and the loop would
 * count it failed and back off.
 */
export const FULL_REVIEW_MODE = "--engage --fresh";
/** What status and pending say of an escalated follow-up until its full review runs. */
export const NEEDS_FULL_REVIEW = "needs a full review: request it";

/** The modes a triage decides between: no act, a fast act, a full act. */
export const TRIAGE_MODES = ["skip", "fast", "full"];
/** A Slack ask under this many changed lines takes small_mode without the triage command. */
export const TRIAGE_SMALL_LINES = 150;

/**
 * `act.triage` checked: an optional command that prints one JSON line
 * `{mode, why}`, the changed-lines threshold under which a Slack ask is
 * decided without it, the mode such an ask takes, and the command's timeout.
 * Errors are pushed onto `errors`; the value comes back filled in either way.
 */
function checkTriage(raw, errors) {
  const t = isObject(raw) ? raw : {};
  if (!isObject(raw)) errors.push("act.triage must be an object: { cmd?, small_lines?, small_mode?, timeout? }");
  if (t.cmd !== undefined && !(strList(t.cmd) && t.cmd.length > 0)) errors.push("act.triage.cmd must be a command: a non-empty list of strings");
  const small = t.small_lines ?? TRIAGE_SMALL_LINES;
  if (!Number.isInteger(small) || small < 0) errors.push("act.triage.small_lines must be a whole number of changed lines");
  const smallMode = t.small_mode ?? "fast";
  if (!TRIAGE_MODES.includes(smallMode)) errors.push(`act.triage.small_mode must be one of ${TRIAGE_MODES.join(", ")}`);
  const timeout = parseDuration(t.timeout ?? "2m");
  if (timeout === null) errors.push('act.triage.timeout must look like "2m"');
  return { cmd: strList(t.cmd) && t.cmd.length ? t.cmd : null, small_lines: Number.isInteger(small) ? small : TRIAGE_SMALL_LINES, small_mode: TRIAGE_MODES.includes(smallMode) ? smallMode : "fast", timeout: timeout ?? 2 * MIN };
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

/** Fills `{key}` from vars. Throws on a key with no value, so a half-built command never runs. */
export function fill(template, vars) {
  return template.replace(/\{([a-z_]+)\}/g, (_, k) => {
    const v = vars[k];
    if (v === undefined || v === null || v === "") throw new Error(`no value for {${k}}`);
    return String(v);
  });
}

export const expandHome = (p) => (p && p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

/** An item's scalar fields: what a template can name. */
export function itemVars(item) {
  const vars = {};
  for (const [k, v] of Object.entries(item)) if (typeof v === "string" || typeof v === "number") vars[k] = v;
  return vars;
}

/** The template vars for an item: its scalar fields, plus the run's own. */
export function varsFor(item, extra) {
  return { ...itemVars(item), machinery: MACHINERY, ...extra };
}

// Act outcomes a loop may notify on. A done act is the work arriving, which
// the operator sees anyway; a failure or a deadletter is work that may
// otherwise go missing without anyone hearing of it.
const OUTCOMES = ["deadletter", "failed"];

/** Item fields that say who a hold is about, copied onto the record while the hold stands. */
export const HOLD_DETAIL = ["hold_by", "hold_review", "hold_for"];

export const loopsDir = (root) => path.join(root, "loops");
export const defFile = (root, name) => path.join(loopsDir(root), `${name}.json`);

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
