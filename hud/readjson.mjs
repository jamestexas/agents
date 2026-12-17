// Reading a JSON file the HUD keeps on disk (a cache, a cursor, a thread, a
// review run's state), where a missing or unreadable file is an answer, not
// an error: the caller decides what its absence means.

import fs from "node:fs";

/** The parsed contents of the JSON file at `p`, or undefined when it is missing or not JSON. */
export function readJSON(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}
