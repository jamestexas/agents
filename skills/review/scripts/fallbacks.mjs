// fallbacks.mjs — one JSON line per fallback the review skill takes, appended
// to $HUD_ROOT/fallbacks.jsonl, so a fallback is never silent and how often
// each kind happens can be counted. The HUD reads the file (`hud loop status`
// counts it, `hud loop pending` lists the ones that changed what was posted);
// the two sides share only this plain file, never code.
//
// A record:
//
//   { "at": ISO, "source": "review", "kind": "gate_held", "pr": "o/r#123",
//     "head": "<sha>", "from": "APPROVE", "to": "held",
//     "reason": "<the real error: an HTTP status, ENOBUFS, ...>",
//     "changed_outcome": true }
//
// changed_outcome is true when what got posted, or whether anything got
// posted, differs from the path without the fallback.
//
// Kinds the skill writes:
//   gate_downgrade             an APPROVE posted as a COMMENT by the approval gate
//   gate_held                  a read error held the post: nothing went out
//   request_changes_downgrade  a REQUEST_CHANGES posted as a COMMENT by policy
//                              (intended, still counted)
//   render_fallback            the policy's render command failed; the plain
//                              body was staged
//   rest_recheck               the recheck or send read over REST because
//                              GraphQL refused (changed_outcome false)
//
// Writing is best effort: a record that cannot be written never stops the
// caller. It is dropped with one line on stderr.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FALLBACKS_FILE = 'fallbacks.jsonl';

/** The HUD tree the skill writes to: $HUD_ROOT, else ~/hud. */
export const hudRoot = () => process.env.HUD_ROOT || path.join(os.homedir(), 'hud');

const str = (v) => (v === undefined || v === null || v === '' ? null : String(v));

/**
 * Appends one record. Never throws: a failed write is reported through
 * `warn` (stderr by default) and otherwise ignored.
 */
export function recordFallback(rec, { root = hudRoot(), now = new Date(), warn = (m) => process.stderr.write(`${m}\n`) } = {}) {
  const line = {
    at: now.toISOString(),
    source: 'review',
    kind: String(rec.kind),
    pr: str(rec.pr),
    head: str(rec.head),
    from: str(rec.from),
    to: str(rec.to),
    reason: str(rec.reason),
    changed_outcome: rec.changed_outcome === true,
  };
  try {
    fs.appendFileSync(path.join(root, FALLBACKS_FILE), `${JSON.stringify(line)}\n`);
  } catch (e) {
    try { warn(`fallbacks: could not record ${line.kind} in ${path.join(root, FALLBACKS_FILE)}: ${e.code ?? e.message}`); } catch { /* nothing more to do */ }
  }
}
