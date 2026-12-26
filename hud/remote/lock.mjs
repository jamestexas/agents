// One push per host and one pull per cache at a time, across processes: a
// `hud sync` in one shell and the `hud remote run` loop must not both be
// halfway through the same prefix.
//
// The lock is a file holding the owner's pid and a random token. A lock whose
// pid is gone is taken over; one held by a live process is waited for, then
// refused, naming that pid. Release removes the file only if the token is
// still ours.
//
// Two processes can want the lock at the same moment, so it is made, and a
// dead owner's lock is replaced, in steps that nothing can get between:
//
// - Made: the lock's text goes into a file of this call's own, and that file
//   is hard-linked into place. link() refuses a name that is taken, and the
//   name appears with its text already in it. Creating the file and then
//   writing it would leave it empty for a moment, and for good if the process
//   died in that moment: a lock that names nobody is never taken over.
// - Replaced: by rename, and only by the process that holds the right to,
//   which is itself a lock, on the name plus ".takeover". Removing the dead
//   lock and then making a new one would let a second process remove the
//   first one's new lock and make its own, with both of them then inside.
//
// mail.mjs claims a session's one watch by the same steps.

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

/** What the lock `file` holds: undefined when there is no such file, null when what is there is not a lock. */
function readLock(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return err.code === "ENOENT" ? undefined : null;
  }
  try {
    const held = JSON.parse(text);
    return held !== null && typeof held === "object" && !Array.isArray(held) ? held : null;
  } catch {
    return null;
  }
}

/** Whether a lock that holds `held` was left by a process that is gone, and so is nobody's. */
function abandoned(held) {
  return Boolean(held) && Number.isInteger(held.pid) && !alive(held.pid);
}

/** Whom to name when a lock that holds `held` is in the way. Never null, whatever the file holds. */
function owner(held) {
  return { pid: held?.pid ?? "unknown", at: held?.at ?? "unknown" };
}

/** What link() fails with on a filesystem that has no hard links. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** Put `mine`, a file holding `text`, at `file`, unless something is there: whether it did. */
function place(mine, file, text) {
  try {
    fs.linkSync(mine, file);
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    if (!NO_HARD_LINKS.has(err.code)) throw err;
  }
  // No hard links here. Create the file and then write it, which is all this
  // did before: a process that dies between the two leaves an empty lock, and
  // that one is waited for and refused until someone removes it.
  try {
    fs.writeFileSync(file, text, { flag: "wx" });
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

/**
 * One go at the lock `file` for the call that made `token`, whose lock reads
 * `text`. Returns null when `file` now holds it, else the owner in the way:
 * the live process that holds the lock, or that is replacing a dead owner's.
 */
function take(file, text, token) {
  const mine = `${file}.${token}.tmp`;
  let written = false;
  try {
    // Another look is needed only when the lock changed hands between two of
    // these steps, so a few are plenty.
    for (let i = 0; i < 5; i++) {
      // Looked at before anything is written, so that waiting for a live
      // owner is one read each time and leaves the folder alone.
      const held = readLock(file);
      if (held !== undefined && !abandoned(held)) return owner(held);
      if (!written) {
        written = true;
        fs.writeFileSync(mine, text);
      }
      if (held === undefined) {
        if (place(mine, file, text)) return null;
        continue; // made by another since the look
      }
      // A dead owner's lock is replaced, by one process at a time. A process
      // that died holding the right left a lock like any other, and the same
      // steps replace that.
      const right = `${file}.takeover`;
      const ahead = take(right, text, token);
      if (ahead) return ahead;
      try {
        // Looked at again now that nothing else may replace it: another
        // process may have, before this one had the right.
        if (abandoned(readLock(file))) {
          fs.renameSync(mine, file);
          return null;
        }
      } finally {
        fs.rmSync(right, { force: true });
      }
    }
    // Still changing hands: for the caller that is a lock to wait for.
    return owner(null);
  } finally {
    if (written) fs.rmSync(mine, { force: true });
  }
}

export async function withLock(file, fn, { waitMs = 120_000, pollMs = 100 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + waitMs;
  for (;;) {
    const held = take(file, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), token);
    if (!held) break;
    if (Date.now() >= deadline) {
      throw new Error(`lock ${file} is held by pid ${held.pid} since ${held.at}; is another push or pull running?`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  try {
    return await fn();
  } finally {
    if (readLock(file)?.token === token) fs.rmSync(file, { force: true });
  }
}
