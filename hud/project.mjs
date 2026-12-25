#!/usr/bin/env node
// hud project [<project>] [--json] — everything one project holds, in one
// place, and the loose ends in it.
//
// The page arranges the tree by kind (a card per kind, the notes tree on the
// left), and a project's work is spread across all of them. This puts it back
// together: the project's CONTEXT.md, its rows from every card the config
// declares, its notes and specs, and its PR folders. The page at /p/<project>
// and this command read the same function, so what a reader sees and what an
// agent is told cannot disagree.
//
// That function, and the rules it reads by, are in project-inventory.mjs.
// This file reads the command line and prints the report.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { RECENT_NOTES, checkPrs, projectInventory, projectSummaries } from "./project-inventory.mjs";
import { defaultRoot } from "./tree.mjs";

// The inventory stays exported from here, for the tests that take it from
// project.mjs.
export { CONTEXT_LAG_DAYS, PROJECT_NAME, RECENT_NOTES, STALE_DAYS, allCardRows, checkPrs, listProjects, projectInventory, projectSummaries } from "./project-inventory.mjs";

function textReport(inv) {
  const out = [`# ${inv.project}${inv.status ? ` (${inv.status})` : ""}`, ""];
  out.push(inv.context ? `Context: ${inv.context.path} — ${inv.context.title}` : "Context: none");
  for (const c of inv.cards) {
    out.push("", `## ${c.title} (${c.items.length})`, "");
    for (const i of c.items) out.push(`- ${i.title ?? i.pr_url ?? i.path}  ${i.path ?? ""}${i.updated ? `  (${i.updated.slice(0, 10)})` : ""}`);
  }
  if (inv.specs.length) {
    out.push("", `## Specs (${inv.specs.length})`, "");
    for (const s of inv.specs) out.push(`- ${s.title}  ${s.path}`);
  }
  const recent = inv.notes.slice(0, RECENT_NOTES);
  out.push("", `## Notes (${inv.notes_total}${inv.notes_total > recent.length ? `, newest ${recent.length}` : ""})`, "");
  for (const n of recent) out.push(`- ${n.title}  ${n.path}`);
  if (inv.prs.length) {
    const as = inv.pr_state_as_of ? `state as of the --check at ${inv.pr_state_as_of}` : `state unchecked: hud project ${inv.project} --check`;
    out.push("", `## PR folders (${inv.prs.length}; ${as})`, "");
    for (const p of inv.prs) out.push(`- PR-${p.number}  ${p.state}${p.why ? `  (${p.why})` : ""}`);
  }
  out.push("", `## Loose ends (${inv.loose_ends.length})`, "");
  if (!inv.loose_ends.length) out.push("none");
  for (const l of inv.loose_ends) out.push(`- [${l.kind}] ${l.path} — ${l.why}`);
  out.push("", "Nothing has been moved or deleted. Each loose end is for the reader to decide.");
  return out.join("\n");
}

async function main(argv) {
  const json = argv.includes("--json");
  const check = argv.includes("--check");
  const rest = argv.filter((a) => a !== "--json" && a !== "--check");
  if (rest.some((a) => a.startsWith("-")) || rest.length > 1 || (check && !rest.length)) {
    process.stderr.write("usage: hud project [<project> [--check]] [--json]\n");
    return 2;
  }
  const root = process.env.HUD_ROOT || defaultRoot();
  if (!rest.length) {
    const all = projectSummaries(root);
    if (json) process.stdout.write(JSON.stringify(all, null, 2) + "\n");
    else for (const s of all) process.stdout.write(`${s.project.padEnd(28)} ${(s.status ?? "-").padEnd(8)} ${String(s.notes).padStart(4)} notes  ${s.loose_ends} loose end(s)\n`);
    return 0;
  }
  let inv;
  try {
    projectInventory(root, rest[0]);
    if (check) {
      try {
        await checkPrs(root, rest[0]);
      } catch (err) {
        process.stderr.write(`hud project: --check could not ask GitHub: ${err.message}\n`);
        return 1;
      }
    }
    inv = projectInventory(root, rest[0]);
  } catch (err) {
    if (err.code !== "ENOPROJECT") throw err;
    process.stderr.write(`hud project: ${err.message}; hud project lists them\n`);
    return 1;
  }
  process.stdout.write((json ? JSON.stringify(inv, null, 2) : textReport(inv)) + "\n");
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
