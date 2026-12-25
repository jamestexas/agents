// What every job is doing, as one document: `hud job status --json` prints it
// and `/api/job` serves it, so the page and a script read the same thing.
//
// Not `hud loop status --rows`: that has a row per item and so nothing for an
// empty loop, and no caps, heartbeat or unit state. A summary has one entry
// per job whatever it holds. The server builds it without a service manager
// (it never asks systemd or launchd anything); the CLI adds the unit's state.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SAFE_ERROR, loadJobs, readHeartbeat } from "./jobs-config.mjs";
import { OTHER, loadDef, localDay } from "./loop/config.mjs";
import { machineId, readState } from "./loop/state.mjs";
import { loadConfig, readStores } from "./tree.mjs";
import { loadCards } from "./cards/registry.mjs";
import { collectRows, listReviews } from "./cards/serve.mjs";
import { joinRows } from "./cards/join.mjs";
import { prUrl } from "./cards/keys.mjs";
import { forJoin } from "./cards/normalize/review-state.mjs";

export const STATUS_SCHEMA = "hud.job-status/1";
const MIN = 60_000;

/** A loop's state, read from the tree and from each read-only store that has the same loop. */
function loopTrees(root, name, stores) {
  const out = [{ store: null, root }];
  for (const st of stores) if (fs.existsSync(path.join(st.path, "loops", name, "state.json"))) out.push({ store: st.name, root: st.path });
  return out;
}

/** Today's count, or 0 when the state's day is not today. */
const today = (s, day, key) => (s.day === day ? s[key] ?? 0 : 0);

/**
 * Spend from a loop's state: what reporting acts cost today. Null `usd` is
 * "not reported" (no act reported a cost today), which is not the same claim
 * as zero, and the page says so.
 */
export function spendOf(state, day) {
  const s = state.spend;
  if (!s || s.day !== day) return { day, usd: null, reported: 0, unreported: 0 };
  return { day, usd: s.reported ? s.usd : null, reported: s.reported ?? 0, unreported: s.unreported ?? 0 };
}

/** How a loop in another machine's store looks from here: its last tick and whether that is recent. */
function elsewhere(tree, def, now) {
  const s = readState(tree.root, tree.name);
  const at = Date.parse(s.last_tick?.at ?? "");
  return { store: tree.store, last_tick: s.last_tick?.at ?? null, ticking: !Number.isNaN(at) && now - at <= (def?.every ?? 20 * MIN) };
}

function loopPart(root, name, stores, now) {
  const { def, errors } = loadDef(root, name);
  const s = readState(root, name);
  const day = localDay(new Date(now), def?.hours?.tz);
  const counts = {};
  for (const r of Object.values(s.items)) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return {
    title: def?.title ?? name,
    ...(errors.length ? { invalid: errors } : {}),
    every_s: def ? def.every / 1000 : null,
    hours: def?.hours ?? null,
    caps: def
      ? {
          per_day: def.caps.per_day,
          dispatched_today: today(s, day, "dispatched_today"),
          concurrent: def.caps.concurrent,
          running: counts.running ?? 0,
          ...(def.oldest ? { oldest_per_day: def.oldest.per_day, oldest_today: today(s, day, "oldest_today") } : {}),
          ...(def.caps.usd_per_day ? { usd_per_day: def.caps.usd_per_day } : {}),
        }
      : null,
    last_tick: s.last_tick ?? null,
    counts,
    spend: spendOf(s, day),
    elsewhere: loopTrees(root, name, stores)
      .filter((t) => t.store)
      .map((t) => elsewhere({ ...t, name }, def, now)),
  };
}

/**
 * One entry per job.
 *
 * @param {string} root
 * @param {{now?: number, states?: Record<string, string>, unitOf?: (name: string) => string}} [opts]
 *   `states` is each job's unit state, by name, when the caller asked a
 *   service manager; without it `unit` is null.
 */
export function summarize(root, { now = Date.now(), states = null, unitOf = null } = {}) {
  const reg = loadJobs(root);
  const stores = readStores(root).stores;
  const jobs = [...reg.jobs.values()]
    .sort((a, b) => Number(reg.run.includes(b.name)) - Number(reg.run.includes(a.name)) || a.name.localeCompare(b.name))
    .map((job) => jobEntry(root, job, { reg, stores, now, states, unitOf }));
  return { schema: STATUS_SCHEMA, generated: new Date(now).toISOString(), host: os.hostname(), jobs, errors: reg.errors, warnings: reg.warnings };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/**
 * A heartbeat as it may be shown. Only known fields of the last run are
 * kept, and an error only in the form the runner writes (a command's name and
 * how it ended): a heartbeat from an older runner could carry a command line,
 * and this document is served. A heartbeat that says running for a pid that
 * is gone from this machine says dead: the runner was killed without the
 * chance to say so.
 */
function shownHeartbeat(hb, machine = machineId()) {
  if (!hb) return null;
  const out = { ...hb };
  if (hb.last_run && typeof hb.last_run === "object") {
    const l = hb.last_run;
    out.last_run = {};
    for (const k of ["at", "exit", "signal", "ok", "board"]) if (l[k] !== undefined) out.last_run[k] = l[k];
    if (typeof l.error === "string") out.last_run.error = SAFE_ERROR.test(l.error) ? l.error : `failed; see hud job logs ${hb.name ?? ""}`.trim();
  }
  if (hb.state === "running" && hb.machine === machine && Number.isInteger(hb.pid) && !alive(hb.pid)) out.state = "dead";
  return out;
}

function jobEntry(root, job, { reg, stores, now, states, unitOf }) {
  const e = {
    name: job.name,
    kind: job.kind ?? null,
    run_here: reg.run.includes(job.name),
    error: job.error ?? null,
    unit: states && unitOf ? { name: unitOf(job.name), state: states[job.name] ?? "unknown" } : null,
    heartbeat: shownHeartbeat(readHeartbeat(root, job.name)),
  };
  if (job.kind === "loop") e.loop = loopPart(root, job.name, stores, now);
  if (job.kind === "command" && !job.error) e.command = { every_s: job.every / 1000, hours: job.hours, board: job.board ? `${job.board.project}/${job.board.name}` : null };
  return e;
}

/** The order a loop page shows its groups in. */
export const GROUPS = Object.freeze(["running", "queued", "held", "failed", "deadletter", "done_today", "waiting"]);

/**
 * One job with its items: for a loop, every item from this tree and each
 * read-only store, grouped by what it is doing, each with its latest review
 * run joined on the pull request it names (the join the reviews card does).
 * A row from another machine's store carries `store` and `readonly`.
 *
 * @returns {object|null} null when there is no such job
 */
export function jobDetail(root, name, { now = Date.now(), states = null, unitOf = null } = {}) {
  const reg = loadJobs(root);
  const job = reg.jobs.get(name);
  if (!job) return null;
  const stores = readStores(root).stores;
  const entry = jobEntry(root, job, { reg, stores, now, states, unitOf });
  if (job.kind !== "loop") return entry;
  const { def } = loadDef(root, name);
  const day = localDay(new Date(now), def?.hours?.tz);
  const rows = [];
  for (const t of loopTrees(root, name, stores)) {
    for (const [id, r] of Object.entries(readState(t.root, name).items)) {
      rows.push({
        id,
        store: t.store,
        readonly: Boolean(t.store),
        lane: r.lane ?? OTHER,
        status: r.status,
        title: r.title ?? null,
        url: r.url ?? null,
        reason: r.reason ?? null,
        hold_kind: r.hold_kind ?? null,
        attention: r.attention ?? null,
        attempts: r.attempts ?? 0,
        session: r.session ?? null,
        started: r.started ?? null,
        finished: r.finished ?? null,
        next_at: r.next_at ?? null,
        picked: r.picked ?? null,
        cost_usd: typeof r.cost_usd === "number" ? r.cost_usd : null,
        done_by: r.done_by ?? null,
        pr_url: prUrl({ url: r.url }) ?? prUrlOfId(id),
      });
    }
  }
  const joined = joinRows(rows, reviewRuns(root, now), { key: "pr_url", into: "review", latest: "started", project: forJoin });
  const groups = Object.fromEntries(GROUPS.map((g) => [g, []]));
  const finishedToday = (r) => r.finished && localDay(new Date(r.finished), def?.hours?.tz) === day;
  for (const r of joined.rows) {
    if (r.status === "running") groups.running.push(r);
    else if (r.status === "queued") groups.queued.push(r);
    else if (r.status === "held") groups.held.push(r);
    else if (r.status === "failed") groups.failed.push(r);
    else if (r.status === "deadletter") groups.deadletter.push(r);
    else if (r.status === "done") {
      if (finishedToday(r)) groups.done_today.push(r);
    } else groups.waiting.push(r);
  }
  // Held, by its kind: the page shows "held: you", "held: team" apart.
  const heldBy = {};
  for (const r of groups.held) (heldBy[r.hold_kind ?? (r.reason?.startsWith("other:") ? "other" : "unspecified")] ??= []).push(r);
  return { ...entry, items: { ...groups, held_by_kind: heldBy }, join: joined.status };
}

/** `owner/repo#N`, the canonical id a pull-request discover emits, as its pull URL. */
function prUrlOfId(id) {
  const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(id);
  return m ? prUrl({ repo: m[1], number: m[2] }) : null;
}

/** The review runs the reviews card reads: its own stanza when it has one, else the default glob. */
function reviewRuns(root, now) {
  try {
    const { cards } = loadCards(loadConfig(root), { hudRoot: root });
    const card = cards.get("reviews");
    if (card && !card.error && card.kind === "fs" && card.shape === "review-state") return collectRows(card, { hudRoot: root, now }).items;
    return listReviews(root, { now }).items;
  } catch {
    return [];
  }
}

/** The summary as text, for `hud job status`. */
export function statusText(doc) {
  const out = [];
  for (const j of doc.jobs) {
    const head = `${j.name.padEnd(20)} ${(j.error ? "INVALID" : j.kind).padEnd(8)} ${j.run_here ? "runs here" : "-"}`;
    out.push(head);
    if (j.error) out.push(`  ${j.error}`);
    if (j.unit) out.push(`  unit ${j.unit.name}: ${j.unit.state}`);
    const hb = j.heartbeat;
    if (hb) {
      out.push(`  ${hb.state ?? "?"}${hb.pid ? ` (pid ${hb.pid}${hb.machine ? ` on ${String(hb.machine).split("/")[0]}` : ""})` : ""} since ${hb.started ?? "?"}`);
      if (hb.state === "dead") out.push("  dead: the runner's pid is gone without saying it stopped");
      if (hb.last_run) out.push(`  last run ${hb.last_run.at}: ${hb.last_run.signal ? `killed by ${hb.last_run.signal}` : `exit ${hb.last_run.exit}`}${hb.last_run.error ? ` — ${hb.last_run.error}` : ""}${hb.last_run.board ? ` — wrote board ${hb.last_run.board}` : ""}`);
    } else if (j.run_here) out.push("  no heartbeat yet");
    const l = j.loop;
    if (l) {
      if (l.invalid) out.push(`  invalid loop: ${l.invalid.join("; ")}`);
      if (l.caps) out.push(`  caps: ${l.caps.dispatched_today}/${l.caps.per_day} today, ${l.caps.running}/${l.caps.concurrent} running${l.caps.oldest_per_day ? `, ${l.caps.oldest_today}/${l.caps.oldest_per_day} oldest slots` : ""}`);
      const budget = typeof l.caps?.usd_per_day === "number" ? l.caps.usd_per_day : null;
      out.push(`  spend today: ${l.spend.usd === null ? `not reported${budget !== null ? ` (budget $${budget.toFixed(2)})` : ""}` : `$${l.spend.usd.toFixed(2)}${budget !== null ? ` of $${budget.toFixed(2)}` : ""} from ${l.spend.reported} act(s)${l.spend.unreported ? `, ${l.spend.unreported} not reported` : ""}`}`);
      out.push(`  ${l.last_tick ? `last tick ${l.last_tick.at}: found ${l.last_tick.found}, dispatched ${l.last_tick.dispatched}` : "never ticked"}`);
      for (const o of l.elsewhere) out.push(`  on ${o.store}: ${o.last_tick ? `last tick ${o.last_tick}` : "never ticked"}${o.ticking ? " (ticking: that machine runs it)" : ""}`);
    }
    if (j.command) out.push(`  every ${j.command.every_s}s${j.command.board ? `, writes board ${j.command.board}` : ""}`);
  }
  for (const e of doc.errors.filter((e) => !doc.jobs.some((j) => j.error === e))) out.push(`error: ${e}`);
  for (const w of doc.warnings) out.push(`warning: ${w}`);
  return out.join("\n");
}
