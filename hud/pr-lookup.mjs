// A PR folder's pull request: which repository it belongs to, and whether
// GitHub says it is open, merged or closed. `hud tidy` decides by it what
// leaves the tree, and `hud project` lists a project's PR folders by it.
// These were in hud-tidy.mjs, which needed them first, and project.mjs
// imported the tidy command to get them.
//
// Node builtins only: this imports nothing else of the HUD's.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BATCH = 50;

/** The PR folder's repository: the run's state.json, else the folder's own `owner/repo#N`. */
export function repoOf(dir, number) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, "raw", "state.json"), "utf8"));
    if (typeof st.repo === "string" && REPO.test(st.repo)) return st.repo;
  } catch {
    /* no run state; fall through to the markdown */
  }
  const ref = new RegExp(`\\b([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#${number}\\b`);
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const m = fs.readFileSync(path.join(dir, f), "utf8").match(ref);
    if (m) return m[1];
  }
  return null;
}

export function graphqlQuery(repo, numbers) {
  if (!REPO.test(repo)) throw new Error(`${repo} is not an owner/name`);
  const [owner, name] = repo.split("/");
  const fields = numbers.map((n) => `pr${Number(n)}: pullRequest(number: ${Number(n)}) { state }`).join(" ");
  return `query { repository(owner: "${owner}", name: "${name}") { ${fields} } }`;
}

function gh(args) {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { maxBuffer: 16 << 20, timeout: 60_000 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const e = new Error((stderr || err.message).trim().split("\n")[0]);
      e.stdout = stdout;
      reject(e);
    });
  });
}

/**
 * The default lookup: `repo#N` → "OPEN" | "MERGED" | "CLOSED", by GraphQL,
 * batched per repository. A PR GitHub does not know is simply absent.
 */
export async function ghLookup(prs, { run = gh } = {}) {
  const byRepo = new Map();
  for (const { repo, number } of prs) byRepo.set(repo, [...(byRepo.get(repo) || []), number]);
  const out = new Map();
  for (const [repo, numbers] of byRepo) {
    for (let i = 0; i < numbers.length; i += BATCH) {
      const chunk = numbers.slice(i, i + BATCH);
      let body;
      try {
        body = JSON.parse(await run(["api", "graphql", "-f", `query=${graphqlQuery(repo, chunk)}`]));
      } catch (err) {
        // One PR GitHub cannot find fails the query, but gh still prints the
        // data it got; keep it, so the rest of the batch is not lost.
        try {
          body = JSON.parse(err.stdout || "");
        } catch {
          throw err;
        }
        if (!body || !body.data) throw err;
      }
      const r = (body && body.data && body.data.repository) || {};
      for (const n of chunk) if (r[`pr${n}`] && r[`pr${n}`].state) out.set(`${repo}#${n}`, r[`pr${n}`].state);
    }
  }
  return out;
}
