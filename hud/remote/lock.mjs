// One push per host and one pull per cache at a time, across processes: a
// `hud sync` in one shell and the `hud remote run` loop must not both be
// halfway through the same prefix.
//
// The lock is a file created with O_EXCL holding the owner's pid and a random
// token. A lock whose pid is gone is taken over; one held by a live process is
// waited for, then refused, naming that pid. Release removes the file only if
// the token is still ours.

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function readLock(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export async function withLock(file, fn, { waitMs = 120_000, pollMs = 100 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), { flag: "wx" });
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    const held = readLock(file);
    if (held && Number.isInteger(held.pid) && !alive(held.pid)) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`lock ${file} is held by pid ${held?.pid ?? "unknown"} since ${held?.at ?? "unknown"}; is another push or pull running?`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  try {
    return await fn();
  } finally {
    if (readLock(file)?.token === token) fs.rmSync(file, { force: true });
  }
}
