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
//   hud loop stats <name> [--json]     the last 24h and 7d: acts started,
//                                      done, posted, verdicts, spend, spend
//                                      per item, median time to done
//   hud loop request <name> <ref>      one item by hand; --over-budget goes
//                                      past caps.usd_per_day, and
//                                      --despite-changes-requested past
//                                      another reviewer's block at the head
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
//
// The code lives in loop/, one module per concern, each depending only on the
// ones before it:
//
//   loop/config.mjs   the definition: schema, validation, _defaults.json, hours, templates
//   loop/state.mjs    the files beside it: state, events, requests, the act ledger, done marks
//   loop/timeout-diag.mjs  what an act was doing when its timeout killed it (no deps)
//   loop/tick.mjs     a pass: lanes, plan, discover, triage, dispatch, settle, run
//   loop/report.mjs   reading: status, stats, pending, audit, warnings
//   loop/cli.mjs      the command line: main
//
// This file is the entry point (`hud loop` runs it). It also re-exports what
// the tests take from it. Every other module imports the loop/ module that
// defines a name, so that reading a loop's definition or state does not load
// the command line and the runner with it; test/imports.test.mjs holds that.

import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { main } from "./loop/cli.mjs";

export {
  applyDefaults,
  BACKOFF_BASE,
  BACKOFF_MAX,
  checkHours,
  DEFAULTS_FILE,
  doneFor,
  fill,
  hasAwaiting,
  inHours,
  listLoops,
  loadDef,
  loadDefaults,
  localDay,
  loopsDir,
  OTHER,
  parseDuration,
  PENDING_KINDS,
  pendingKinds,
  REMEMBER_DAYS,
  SCHEMA,
  STATE_SCHEMA,
  TRIAGE_MODES,
  TRIAGE_SMALL_LINES,
  validateDef,
  wallClock,
} from "./loop/config.mjs";
export {
  ACTS_KEEP_DAYS,
  addRequest,
  appendAct,
  appendEvent,
  awaitingFor,
  awaitingMark,
  doneMark,
  doneMarkFile,
  emptyState,
  globFiles,
  isDone,
  machineId,
  maxBudgetOf,
  PROJECT_FROM,
  projectedCost,
  readActs,
  readRequests,
  readState,
  REQUEST_TTL_MS,
  requestEnv,
} from "./loop/state.mjs";
export {
  descendants,
  diagLine,
  listProcesses,
  parsePs,
  timeoutDiag,
  transcriptFile,
} from "./loop/timeout-diag.mjs";
export {
  changedLines,
  costOf,
  itemMode,
  keepSettled,
  laneOf,
  lanesMatching,
  laneVarsFor,
  lastJsonObject,
  nextWait,
  parseItems,
  parseTriage,
  plan,
  reap,
  run,
  stillRunning,
  tick,
  triageFor,
  triageInput,
} from "./loop/tick.mjs";
export {
  audit,
  AUDIT_SCHEMA,
  auditText,
  configWarnings,
  costWarnings,
  discoverWarnings,
  HANDLED,
  holdLabel,
  pending,
  PENDING_SCHEMA,
  pendingText,
  REVIEW_RUNS,
  rows,
  spendLine,
  stats,
  STATS_SCHEMA,
  statsText,
  statusText,
  tickNotes,
  treesFor,
  unpostedAsks,
  UNREPORTED_RUN,
} from "./loop/report.mjs";
export {
  main,
} from "./loop/cli.mjs";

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
