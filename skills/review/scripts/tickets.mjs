// tickets.mjs — who is calling, and whether they have finished.
//
// A sub-agent hands its work in through record.mjs and says it has finished
// through adapter/ready.mjs. Each of those calls names its caller with a
// ticket: a random string the driver issues when it prepares that agent's
// prompt, for one agent, one phase and one attempt. A name is the caller's
// word. A ticket is in one prompt only.
//
// Two files, both append-only. Nothing here rewrites a line of either.
//   work/tickets.jsonl           one line per ticket issued:
//                                {"ticket", "agent", "phase", "attempt"}
//   work/entries/<agent>.jsonl   the agent's hand-in log. Every line its calls
//                                add carries its ticket and an id of its own
//                                ("call"), and its done call adds
//                                {"done": true, "ticket"}.
//
// The newest ticket issued to an agent is its ticket. Issuing again (a retry,
// a takeover) replaces the one before; the older line stays, so a late call
// can be told what happened to it. Only lines under the agent's ticket are
// read from its log, and only up to its done line: that line closes the log.
// So whatever a replaced attempt still writes, its done line included, lands
// in a log that does not count it, and so does whatever lands after an agent
// said it was done. What was handed in at the done line is what is read, by
// every reader and for good.
//
// There is no lock between a caller and the driver, and no file that one
// attempt could overwrite for another. A call is checked, then written, with
// nothing held between; where its line landed settles whether it is read, so
// a call looks again once its line is in the log and says which (unread).
//
// A ticket is good while it is the newest issued to its agent, its agent has
// not said it is done, and its phase is still running in a run that has not
// ended. A run with a store takes tickets and refuses a name. A run without
// one takes names, as record.mjs always did: nothing drives it, so nothing
// could have issued a ticket.
//
// This guards against slips, not against intent: a sub-agent that can run
// commands can read any file in the run, this store and the other prompts
// included. Nothing here knows what a review is.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const TICKET = /^[0-9a-f]{16}$/;

const storePath = (run) => path.join(run, 'work', 'tickets.jsonl');
/** An agent's hand-in log. */
export const logPath = (run, agent) => path.join(run, 'work', 'entries', `${agent}.jsonl`);

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const parsed = (line) => { try { return JSON.parse(line); } catch { return null; } };
/** Add one line, and give it back. A file a crash left without its last newline gets it first. */
function appendLine(file, record) {
  const text = readText(file) ?? '', line = JSON.stringify(record);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
  return line;
}

// ── the store ──────────────────────────────────────────────────────────────

/** Every ticket issued in this run, oldest first; null when the run has no store. */
function issued(run) {
  const text = readText(storePath(run));
  if (text === null) return null;
  // A line a crash cut short was never handed to anyone.
  return text.split('\n').map(parsed).filter((r) => typeof r?.ticket === 'string' && typeof r.agent === 'string');
}

/** Does this run take tickets? */
export const takesTickets = (run) => fs.existsSync(storePath(run));

/** Start the store, so a run takes tickets from before its first dispatch. */
export function openStore(run) {
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.closeSync(fs.openSync(storePath(run), 'a'));
}

/** Issue a ticket to one agent for one attempt of one phase. It replaces that agent's last. */
export function issue(run, { agent, phase, attempt }) {
  const ticket = randomBytes(8).toString('hex');
  appendLine(storePath(run), { ticket, agent, phase, attempt });
  return ticket;
}

/**
 * The agent's ticket now, as its store line: undefined when the run takes no
 * tickets, null when it takes them and this agent was issued none.
 */
export function current(run, agent) {
  const all = issued(run);
  if (all === null) return undefined;
  return all.findLast((r) => r.agent === agent) ?? null;
}

// ── the hand-in log ───────────────────────────────────────────────────────

/**
 * The holder's log as it is read: the lines written under its ticket, oldest
 * first, up to its done line. That line closes the log, so nothing written
 * after it is read, whoever wrote it. A line that is not JSON carries no
 * ticket and is nobody's: a write cut short was never acknowledged.
 */
function handIn(run, holder) {
  const lines = [], records = [];
  for (const line of (readText(logPath(run, holder.agent)) ?? '').split('\n')) {
    const r = parsed(line);
    if (r?.ticket !== holder.ticket) continue;
    if (r.done === true) return { lines, records, done: true };
    lines.push(line);
    records.push(r);
  }
  return { lines, records, done: false };
}

/** What the holder handed in, as records, oldest first. */
export const handedIn = (run, holder) => handIn(run, holder).records;

/**
 * Add one record to the holder's log, under its ticket, and give back the line
 * as written. Each line carries an id of its own, so the call that wrote it can
 * find it again (unread) even when another call handed in the same entry.
 */
export const handInOne = (run, holder, record) => appendLine(logPath(run, holder.agent), { ...record, ticket: holder.ticket, call: randomBytes(8).toString('hex') });

/** Has the holder of this ticket said it is done? Only a line under its ticket says so. */
export const saidDone = (run, holder) => handIn(run, holder).done;

/** Record that the holder said it is done. adapter/ready.mjs alone calls this. */
export function sayDone(run, holder) {
  if (!saidDone(run, holder)) appendLine(logPath(run, holder.agent), { done: true, ticket: holder.ticket });
}

// ── whose call is this ─────────────────────────────────────────────────────

/** Why nothing more is taken for this phase, or null while it is running. */
function closed(run, phase) {
  const s = parsed(readText(path.join(run, 'state.json')) ?? '');
  if (!s || s.ended != null) return 'the run has ended; nothing more is accepted. Stop here';
  if (s.engine?.tasks?.[phase]?.status !== 'running') return `the ${phase} phase has closed; nothing more is accepted for it. Stop here`;
  return null;
}

/**
 * Resolve a ticket to its holder. A good ticket gives {holder}. Any other
 * gives {refused, why}: `refused` is the sentence for the caller, and `why` is
 * one of
 *   unknown   not a ticket of this run (mistyped, invented, or no store);
 *   replaced  a later attempt was issued a ticket for the same agent;
 *   done      the holder said it is done ({holder} is given too);
 *   closed    the phase is no longer running, or the run has ended.
 */
export function resolve(run, ticket) {
  const all = issued(run);
  if (all === null) return { why: 'unknown', refused: 'this run has issued no tickets' };
  const holder = typeof ticket === 'string' && TICKET.test(ticket) ? all.findLast((r) => r.ticket === ticket) : undefined;
  if (!holder) return { why: 'unknown', refused: 'this is not a ticket this run issued; run the command from your prompt exactly as it is written there' };
  if (all.findLast((r) => r.agent === holder.agent).ticket !== holder.ticket) {
    return { why: 'replaced', refused: `this ticket was ${holder.agent}'s for attempt ${holder.attempt}, and a later attempt replaced it; nothing more is accepted from it. Stop here` };
  }
  if (saidDone(run, holder)) return { holder, why: 'done', refused: `${holder.agent} has said it is done; nothing more is accepted from it. Stop here` };
  const why = closed(run, holder.phase);
  return why ? { why: 'closed', refused: why } : { holder };
}

/**
 * Asked once a call has written its line under this ticket: null when the line
 * is read, or the sentence for the caller when it is not. `line` is what
 * handInOne gave back, which no other line in the log equals. A call's ticket
 * was good when it was checked, and things may have moved while its entry was
 * arriving. The log's own order settles one case exactly: a line before the
 * done line is read and a line after it is not. A line under a ticket that was
 * replaced meanwhile is not read either. A line written as its phase closed
 * without its agent is refused, though the adapter may already have read it.
 */
export function unread(run, ticket, line) {
  const t = resolve(run, ticket);
  if (!t.refused || (t.why === 'done' && handIn(run, t.holder).lines.includes(line))) return null;
  return t.why === 'closed' ? t.refused : `${t.refused}. The entry this call wrote came too late and is not read`;
}
