// hand-in.mjs — the recorder's library: an agent's hand-in log as it is read,
// the one verb every role has (`withdraw`), and the contract a run's entries
// are held to. Used by record.mjs (the agent-facing command) and
// render-entries.mjs (the renderer), and by a contract to read the calling
// agent's own entries. Nothing here knows what a review is.
//
// Storage: one append-only file per agent, work/entries/<agent>.jsonl, one
// line per accepted call: {"verb", "key", "entry"}. A newer line for the same
// verb and key replaces the older one in the render (it keeps the older one's
// position); a `withdraw` line removes the key. Nothing rewrites a line. In a
// run that issues tickets (tickets.mjs) each line also carries the "ticket"
// its call was made under, and only the agent's current ticket's lines are
// read: what a replaced attempt wrote is not this attempt's work. The agent's
// done call adds one more line there, {"done": true}, which is not an entry:
// it closes the log, and nothing written after it is read.
//
// A contract says what one pipeline's agents hand in. It is one module:
//
//   VERBS                                    {role: [verb, ...]}: what each role may record
//   roleOf(run, agent)                       the agent's role in this run, or null
//   validate(run, agent, role, verb, entry)  the check for one entry: {errors: [...]} or {key}
//   openWork(run, agent, role)               what the agent still owes: one line each, [] for nothing
//   render(run, agent, role)                 the files its entries render to: [[run-relative path,
//                                            contents]], a null content removing the file
//
// and, when it has them, describeKey(verb, key), how a key reads in an answer
// (the key itself otherwise), and ROLES, one line on who has a role. Every
// role can also `withdraw` ({verb, key}) an entry it recorded: that verb is
// checked here, so no contract lists it, nor `status`, which is record.mjs's
// own word.
//
// Which contract: a skill's definition names its own, in the skill's
// adapter/definition.json ("contract", a file in that directory). A run is
// held to this skill's unless its driver named another skill (nameContract),
// which work/contract.json then records by that skill's name. The named skill
// is looked for beside this one: next to the directory this skill's own files
// are in. For a skill linked into place that is next to where the link
// points, not next to the link. The file holds a name and never a path: a run
// directory travels with the tree it lives in, so nothing in one says which
// file to load. All a run can select is a contract that a skill beside this
// one names for itself, in that skill's own adapter directory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { current, handedIn, logPath } from './tickets.mjs';

export const AGENT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const entriesPath = logPath;

// ── stored entries ─────────────────────────────────────────────────────────

/**
 * The agent's live entries: verb → Map(String(key) → {key, entry}).
 *
 * A run that issues tickets reads the log as the agent's current ticket handed
 * it in (tickets.mjs): the lines under that ticket, up to its done line. So a
 * finished agent's entries are the same for every reader, whenever it reads.
 * A run without tickets reads every line: all of them are this agent's.
 */
export function load(run, agent) {
  const state = new Map();
  const of = (verb) => { if (!state.has(verb)) state.set(verb, new Map()); return state.get(verb); };
  const take = (rec) => {
    if (rec.verb === 'withdraw') of(rec.entry.verb).delete(String(rec.entry.key));
    else of(rec.verb).set(String(rec.key), { key: rec.key, entry: rec.entry });
  };
  const holder = current(run, agent);
  if (holder !== undefined) {
    // null: the run issues tickets and this agent holds none, so nothing is its.
    for (const rec of holder ? handedIn(run, holder) : []) take(rec);
    return state;
  }
  (readText(entriesPath(run, agent)) ?? '').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let rec;
    try { rec = JSON.parse(line); } catch { throw new Error(`work/entries/${agent}.jsonl line ${i + 1} is not JSON`); }
    take(rec);
  });
  return state;
}
/** The live entries under one verb, in the order their keys were first recorded. */
export const live = (state, verb) => [...(state.get(verb)?.values() ?? [])];

// ── the contract ───────────────────────────────────────────────────────────

const SKILL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFINITION = path.join('adapter', 'definition.json');
const NAMED = 'work/contract.json';
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHAPE = `${NAMED} is not {"version": 1, "skill": "<the name of a skill beside this one>"}`;
// The recorder's own words: a call's verb is one of these or one of the contract's.
const OWN_WORDS = ['withdraw', 'status'];
const isFn = (v) => typeof v === 'function';
const isVerbs = (v) => isObj(v) && Object.values(v).every((list) => Array.isArray(list) && list.every((verb) => typeof verb === 'string' && verb && !OWN_WORDS.includes(verb)));
const NEEDS = [['VERBS', isVerbs, `as {role: [verb, ...]}, without ${OWN_WORDS.join(' or ')}`], ['roleOf', isFn], ['validate', isFn], ['openWork', isFn], ['render', isFn]];

/** Where the definition of a skill beside this one is. */
const definitionOf = (skill) => path.join(SKILL, '..', skill, DEFINITION);

/**
 * The contract module a definition names, as an absolute path. It is a file
 * in the definition's own directory or below it, so a skill's contract is
 * part of that skill wherever its definition says to look.
 */
export function contractFile(definition) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(definition, 'utf8')); } catch (e) { throw new Error(`the definition ${definition} cannot be read: ${e.message}`); }
  if (typeof doc?.contract !== 'string' || !doc.contract) throw new Error(`the definition ${definition} names no contract`);
  const home = path.dirname(definition), file = path.resolve(home, doc.contract), within = path.relative(home, file);
  if (path.isAbsolute(doc.contract) || !within || within === '..' || within.startsWith(`..${path.sep}`) || path.isAbsolute(within)) {
    throw new Error(`the definition ${definition} names a contract that is not a file in its own directory: ${doc.contract}`);
  }
  return file;
}

/** A contract module, loaded and checked for what the recorder calls. */
async function loadContract(file) {
  let contract;
  try { contract = await import(pathToFileURL(file).href); } catch (e) { throw new Error(`the contract ${file} cannot be loaded: ${e.message}`); }
  for (const [name, ok, how = 'as a function'] of NEEDS) if (!ok(contract[name])) throw new Error(`the contract ${file} does not export ${name} ${how}`);
  return contract;
}

/** The contract a definition names. */
export async function contractOf(definition) {
  return loadContract(contractFile(definition));
}

/**
 * A driver says which skill's contract its run's entries are held to. The
 * skill is one beside this one, by the name of its directory, and one that is
 * not there, or whose definition names no contract of its own, is refused.
 */
export function nameContract(run, skill) {
  if (typeof skill !== 'string' || !SKILL_NAME.test(skill)) throw new Error(`a run names a skill by the name of its directory, and ${JSON.stringify(skill)} is not one`);
  contractFile(definitionOf(skill));
  const out = path.join(run, NAMED), tmp = `${out}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, skill })}\n`);
  fs.renameSync(tmp, out);
}

/**
 * What the run's file naming a skill holds, or null when there is no such
 * file. Anything else there that cannot be read is not a run that names none.
 */
function named(run) {
  try { return fs.readFileSync(path.join(run, NAMED), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new Error(`${NAMED} cannot be read (${e.code ?? e.message})`);
  }
}

/**
 * Whether a run names a contract, well or badly. A driver whose runs name
 * none asks this before it dispatches, because the recorder obeys the file.
 */
export function namesContract(run) {
  try { return named(run) !== null; } catch { return true; }
}

/** The contract this run's entries are held to: that of the skill it names, or this skill's own. */
export async function contractFor(run) {
  const text = named(run);
  if (text === null) return contractOf(path.join(SKILL, DEFINITION));
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error(SHAPE); }
  // A name and nothing else: no key here is ever read as a path.
  if (!isObj(doc) || Object.keys(doc).length !== 2 || doc.version !== 1 || typeof doc.skill !== 'string' || !SKILL_NAME.test(doc.skill)) throw new Error(SHAPE);
  return contractOf(definitionOf(doc.skill));
}

/** Every verb a call may name under this contract. */
export const allVerbs = (contract) => new Set([...Object.values(contract.VERBS).flat(), 'withdraw']);

/** How a key reads in an answer: as the contract says it, or as it is. */
export const describeKey = (contract, verb, key) => (contract.describeKey ? contract.describeKey(verb, key) : String(key));

// ── withdraw ───────────────────────────────────────────────────────────────

const WITHDRAW = ['verb', 'key'];

/**
 * The check for a withdrawal, as a contract's check answers: {errors} or {key}.
 * It takes the verb and key of an entry this agent recorded and still has.
 */
export function validateWithdrawal(contract, run, agent, role, entry) {
  const errors = Object.keys(entry).filter((k) => !WITHDRAW.includes(k)).map((k) => `unknown field "${k}"; withdraw takes ${WITHDRAW.join(', ')}`);
  const state = load(run, agent);
  const verbs = contract.VERBS[role];
  if (!verbs.includes(entry.verb)) return { errors: [`withdraw takes the verb of an entry you recorded: ${verbs.join(', ')}`] };
  if (!state.get(entry.verb)?.has(String(entry.key))) return { errors: [`nothing recorded for ${entry.verb} ${describeKey(contract, entry.verb, entry.key)} to withdraw`] };
  return errors.length ? { errors } : { key: entry.key };
}
