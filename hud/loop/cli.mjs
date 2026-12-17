// hud loop: the command line. Argument parsing, the usage text, and `main`,
// which dispatches each verb (list, tick, run, request, stats, sources,
// pending, status) to the other loop modules and prints the result.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ackStart, addSource, applyBackfill, backfillPlan, closeoutConfig, closeoutFor, permalinkOf, runExists, sourcesFor } from "../review-sources.mjs";
import { missedFor, recordClosedByHand } from "../closeout-missed.mjs";
import { defFile, listLoops, loadDef, loadDefaults, loopsDir } from "./config.mjs";
import { addRequest, readState } from "./state.mjs";
import { run, tick } from "./tick.mjs";
import { audit, auditText, configWarnings, discoverWarnings, pending, pendingText, rows, stats, statsText, statusText, treesFor } from "./report.mjs";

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
                        [--over-budget] [--despite-changes-requested]
       hud loop stats <name> [--json]
       hud loop pending [--json] [--no-check] [--kind <hold kind>]...
       hud loop pending --audit [--json]
       hud loop sources <ref> [--json | --closed | --start]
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
      for (const d of p.dispatch) w(`  ${d.lane.padEnd(14)} ${d.item.id}${d.oldest ? "  [oldest slot]" : ""}${d.mode ? `  [${d.mode}]` : ""}${d.item.title ? `  ${d.item.title}` : ""}${d.item.attention ? `  [${d.item.attention}]` : ""}`);
      for (const n of p.notices) w(n.kind === "budget" ? `  budget: ${n.text}` : `  attention ${n.id}: ${n.text}`);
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
      const overBudget = flags.has("--over-budget");
      const despiteCr = flags.has("--despite-changes-requested");
      addRequest(root, name, ref, new Date(), {
        ...(slack ? { slack: { channel: values["--slack-channel"], ts: values["--slack-ts"] } } : {}),
        ...(overBudget ? { over_budget: true } : {}),
        ...(despiteCr ? { despite_changes_requested: true } : {}),
      });
      const waived = [overBudget && "past the daily budget", despiteCr && "past another reviewer's changes-requested at the head"].filter(Boolean);
      process.stdout.write(`requested ${ref} on ${name}${slack ? ` (asked in Slack ${values["--slack-channel"]} ${values["--slack-ts"]})` : ""}${waived.length ? `, ${waived.join(" and ")}` : ""}; the running loop picks it up within seconds, through its checks (holds, caps), and the request stands until the review is done\n`);
      return 0;
    }
    case "stats": {
      const n = need();
      if (!fs.existsSync(defFile(root, n))) throw new Error(`no loop ${n}: ${defFile(root, n)} does not exist`);
      const doc = stats(root, n);
      process.stdout.write((flags.has("--json") ? JSON.stringify(doc, null, 2) : statsText(doc)) + "\n");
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
      // --start: the reviews loop has just dispatched the review (its
      // act.on_dispatch runs this). Each asking message gets the start
      // reaction now, not when the ask was queued.
      if (flags.has("--start")) {
        const run = (argv) => {
          const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: "utf8", timeout: 2 * 60 * 1000 });
          return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
        };
        const acks = await ackStart({ root, roots, ref, run });
        for (const a of acks) process.stdout.write(`${a.ok ? "reacted" : "reaction FAILED"} :${a.emoji}: on ${a.channel} ${a.ts}${a.ok ? "" : `: ${a.detail}`}\n`);
        if (!acks.length) process.stdout.write(`${ref}: no Slack ask waiting on a start reaction\n`);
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
