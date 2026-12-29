// entries.mjs — structured entries: what each agent records, how a call is
// validated against the run, what is still open, and how today's files are
// rendered from the entries. Used by record.mjs (the agent-facing command)
// and render-entries.mjs (the renderer). No I/O beyond reading the run.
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
// Roles come from the agent id: `questions`, `refute` and `triage` are fixed;
// a reader is any id work/assignments.json lists under `readers`, with the
// ledger rows it was assigned: {"version": 1, "readers": {"<id>": [rows]}}.
// The orchestrator writes that file when it groups the rows; no agent does.
//
//   role       verbs                                   renders
//   questions  ledger-row                              work/ledger.md
//   reader     decide, claim                           work/decisions/<id>.md, work/claims/<id>.jsonl
//   refute     refute, claim                           work/refutations.md, work/claims/refute.jsonl
//   triage     disposition, finding, dimension, shape  work/triage.md, findings.json, dimensions.json, shape.json
//
// Every role also has `withdraw` ({verb, key}). Prose outputs (explain,
// teach's files) stay files written directly.
import fs from 'node:fs';
import path from 'node:path';
import { splitCells } from './cells.mjs';
import { parseCandidates } from './passthrough.mjs';
import { reviewRefutations } from './runstate.mjs';
import { DIMENSIONS, SHAPES, SWEEP_RESULTS } from './taxonomy.mjs';
import { current, handedIn, logPath } from './tickets.mjs';

export const AGENT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const VERBS = Object.freeze({
  questions: ['ledger-row'],
  reader: ['decide', 'claim'],
  refute: ['refute', 'claim'],
  triage: ['disposition', 'finding', 'dimension', 'shape'],
});
export const ALL_VERBS = new Set([...Object.values(VERBS).flat(), 'withdraw']);

// The fields each verb takes. JSON-shaped outputs (claims, findings) keep the
// field order the agent recorded, as the files they replace did.
const FIELDS = {
  'ledger-row': ['row', 'question', 'sources', 'settled_by'],
  decide: ['row', 'decision', 'candidate'],
  claim: ['id', 'class', 'kind', 'text', 'source', 'row', 'unobservable', 'unavailable'],
  refute: ['finding', 'verdict', 'why'],
  disposition: ['candidate', 'disposition', 'reason'],
  finding: ['tag', 'title', 'file_line', 'blast', 'rows', 'claims', 'could_block', 'dimension', 'audience', 'raised_in', 'not_raised_in'],
  dimension: ['dimension', 'result', 'evidence'],
  shape: ['shape'],
  withdraw: ['verb', 'key'],
};

// The vocabularies check.mjs gates on; the same lists, so the two cannot drift
// unnoticed (taxonomy.mjs exports the sweep's; these three are check.mjs's).
const CLASSES = ['RAN', 'READ', 'ASSUMED'];
const KINDS = ['behavior', 'text', 'history'];
const TAGS = ['Blocking', 'Non-blocking', 'Question', 'Observation'];
const DISPOSITIONS = ['confirmed', 'dropped', 'already-raised', 'already-addressed', 'revised', 'question'];
const MUST_RAISE = new Set(['confirmed', 'revised', 'question']);
const MAY_RAISE = new Set([...MUST_RAISE, 'already-raised']);

// A citation of a file the run holds (as runstate.mjs's RUN_PATH); any other
// path is a worktree file, which the run cannot check.
const RUN_PATH = /^(?:evidence\/|work\/|git\/|probes\/|pr\/|rules\/|prior\/)/;

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJSON = (p) => { const t = readText(p); if (t === null) return undefined; try { return JSON.parse(t); } catch { return null; } };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRowNum = (v) => Number.isInteger(v) && v >= 1;

/** "1", "1 and 3", "1, 2 and 3". */
export const list = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const counted = (n, one, many) => (n === 1 ? one : many);

export const entriesPath = logPath;

// ── the run's inputs ───────────────────────────────────────────────────────

function assignments(run) {
  const doc = readJSON(path.join(run, 'work', 'assignments.json'));
  if (doc === undefined) return {};
  if (!isObj(doc) || !isObj(doc.readers)) throw new Error('work/assignments.json is not {"version": 1, "readers": {"<id>": [rows]}}');
  return doc.readers;
}

/** The agent's role in this run, or null. */
export function roleOf(run, agent) {
  if (agent === 'questions' || agent === 'refute' || agent === 'triage') return agent;
  return Object.hasOwn(assignments(run), agent) ? 'reader' : null;
}

function assignedRows(run, agent) {
  const rows = assignments(run)[agent];
  if (!Array.isArray(rows) || !rows.every(isRowNum)) throw new Error(`work/assignments.json: ${agent}'s rows are not a list of row numbers`);
  return [...new Set(rows)].sort((a, b) => a - b);
}

function manifest(run) {
  const doc = readJSON(path.join(run, 'work', 'questions-manifest.json'));
  if (doc === undefined) return { error: 'work/questions-manifest.json is missing; questions-manifest.mjs writes it before phase 2' };
  if (!isObj(doc) || !Array.isArray(doc.rows)) return { error: 'work/questions-manifest.json is not a manifest (no rows array)' };
  return { doc, known: new Map(doc.rows.map((r) => [r.source_id, r])) };
}

function candidates(run) {
  const text = readText(path.join(run, 'work', 'candidates.md'));
  if (text === null) return { error: 'work/candidates.md is missing; merge-decisions.mjs writes it after the readers' };
  try { return { list: parseCandidates(text) }; } catch (e) { return { error: `work/candidates.md: ${e.message}` }; }
}

function ledgerRows(run) {
  const text = readText(path.join(run, 'work', 'ledger.md'));
  if (text === null) return null;
  return new Set(text.split('\n').filter((l) => /^\|\s*\d+\s*\|/.test(l)).map((l) => Number(splitCells(l)[0])));
}

function claimIds(run) {
  const text = readText(path.join(run, 'work', 'claims.jsonl')) ?? '';
  const ids = new Set();
  for (const l of text.split('\n')) { try { const c = JSON.parse(l); if (c?.id) ids.add(c.id); } catch { /* not a claim */ } }
  return ids;
}

function probeFiles(run) {
  const m = readJSON(path.join(run, 'evidence', 'manifest.json'));
  const out = new Set();
  for (const p of Array.isArray(m?.probes) ? m.probes : []) for (const f of [p?.file, p?.err]) if (typeof f === 'string') out.add(f);
  return out;
}

/**
 * Why a cited path is not held by the run, or '' when it is (or is not a run
 * path at all). A probe file evidence/manifest.json lists counts as held: an
 * UNAVAILABLE probe's output may be absent and is still the right citation.
 */
function unheld(run, cited, probes) {
  const rel = cited.replace(/[.,;)]+$/, '').replace(/:\d+(?:-\d+)?$/, '');
  if (!RUN_PATH.test(rel) || /[*<>{}]/.test(rel)) return '';
  const inRun = /^(work|evidence)\//.test(rel);
  const segs = rel.split('/');
  const held = !segs.includes('..') && !segs.includes('.')
    && (probes.has(rel) || fs.existsSync(inRun ? path.join(run, rel) : path.join(run, 'evidence', rel)));
  if (held) return '';
  return `cites ${rel}, which ${rel.startsWith('work/') ? 'the run does not hold' : 'is not under evidence/'}`;
}

/** Backticked run paths in a table cell, each checked. */
function citedInText(run, text, probes) {
  return [...String(text).matchAll(/`([^`]+)`/g)].map((m) => unheld(run, m[1].trim().split(/\s+/)[0], probes)).filter(Boolean);
}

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
const live = (state, verb) => [...(state.get(verb)?.values() ?? [])];
const byKey = (a, b) => a.key - b.key;

export function describeKey(verb, key) {
  if (verb === 'ledger-row' || verb === 'decide') return `row ${key}`;
  if (verb === 'refute' || verb === 'disposition') return `candidate ${key}`;
  if (verb === 'finding') return `"${key}"`;
  if (verb === 'shape') return '';
  return String(key);
}

// ── validation ─────────────────────────────────────────────────────────────

/**
 * Validate one call. Returns {errors: [...]} or {key}. Reads only the run's
 * shared inputs and this agent's own entries, and never puts another agent's
 * content in a message.
 */
export function validate(run, agent, role, verb, entry) {
  const errors = [];
  const no = (m) => errors.push(m);
  for (const k of Object.keys(entry)) if (!FIELDS[verb].includes(k)) no(`unknown field "${k}"; ${verb} takes ${FIELDS[verb].join(', ')}`);
  const line = (name, { optional = false, empty = false } = {}) => {
    const v = entry[name];
    if (v === undefined && optional) return;
    if (typeof v !== 'string' || (!empty && !v.trim())) no(`${name} must be a non-empty string`);
    else if (/[\r\n]/.test(v)) no(`${name} must be one line`);
  };
  const row = () => { if (!isRowNum(entry.row)) no('row must be a whole number from 1'); };
  const probes = probeFiles(run);
  const cites = (name) => { if (typeof entry[name] === 'string') for (const m of citedInText(run, entry[name], probes)) no(`${name} ${m}`); };
  const state = load(run, agent);
  let key;

  if (verb === 'withdraw') {
    if (!VERBS[role].includes(entry.verb)) return { errors: [`withdraw takes the verb of an entry you recorded: ${VERBS[role].join(', ')}`] };
    if (!state.get(entry.verb)?.has(String(entry.key))) return { errors: [`nothing recorded for ${entry.verb} ${describeKey(entry.verb, entry.key)} to withdraw`] };
    return errors.length ? { errors } : { key: entry.key };
  }

  if (verb === 'ledger-row') {
    row(); line('question'); line('settled_by'); cites('settled_by');
    if (typeof entry.question === 'string' && /\[`[^`]+`\]/.test(entry.question)) no('the question cites a [`source`]; put the source in "sources" and the renderer appends the mark');
    const m = manifest(run);
    if (m.error) no(m.error);
    const sources = entry.sources ?? [];
    if (!Array.isArray(sources) || !sources.every((s) => typeof s === 'string' && s)) no('sources must be a list of source_id strings');
    else if (m.known) for (const s of sources) if (!m.known.has(s)) no(`source ${s} is not in work/questions-manifest.json; tag only a row the manifest requires`);
    if (!errors.length) {
      const isOp = (e) => /^\(operator\)/i.test(e.question.trim());
      const exempt = (e) => isOp(e) || ((e.sources ?? []).length > 0 && e.sources.every((s) => m.known.get(s)?.budget_exempt === true));
      const rows = new Map(live(state, 'ledger-row').map((x) => [x.key, x.entry]));
      const before = [...rows.values()].filter((e) => !exempt(e)).length;
      rows.set(entry.row, entry);
      const after = [...rows.values()].filter((e) => !exempt(e)).length;
      const { budget, mode, overflow } = m.doc;
      const limit = overflow?.over === true ? Number(overflow.counted) : budget;
      if (budget != null && after > limit && after > before) {
        no(overflow?.over === true
          ? `the manifest reports overflow, so only its ${limit} required rows may count; ${after} would`
          : `${after} rows would count against the ${mode} budget of ${budget}`);
      }
    }
    key = entry.row;
  } else if (verb === 'decide') {
    row(); line('decision'); line('candidate', { optional: true }); cites('decision'); cites('candidate');
    if (isRowNum(entry.row) && !assignedRows(run, agent).includes(entry.row)) no(`row ${entry.row} is not assigned to ${agent}`);
    if (typeof entry.decision === 'string' && /(→|->)\s*candidate\s*:/i.test(entry.decision)) no('the decision carries a "→ candidate:" clause; put the candidate in "candidate"');
    if (typeof entry.candidate === 'string' && /^(none|n\/a|na|no|-+)\.?$/i.test(entry.candidate.trim())) no('a row that settles clean has no candidate: leave "candidate" out');
    key = entry.row;
  } else if (verb === 'claim') {
    if (typeof entry.id !== 'string' || !new RegExp(`^${agent}-[1-9]\\d*$`).test(entry.id)) no(`claim ids are ${agent}-<n>, numbered from 1`);
    if (!CLASSES.includes(entry.class)) no(`class must be one of ${CLASSES.join(', ')}`);
    if (!KINDS.includes(entry.kind)) no(`kind must be one of ${KINDS.join(', ')}: what the claim is about`);
    if (typeof entry.text !== 'string' || !entry.text.trim()) no('text must be a non-empty string');
    const sources = Array.isArray(entry.source) ? entry.source : [entry.source];
    if (!sources.length || !sources.every((s) => typeof s === 'string' && s.trim())) no('source must be a path, or a list of paths');
    else for (const s of sources) { const m = unheld(run, s.trim().split(/\s+/)[0], probes); if (m) no(`source ${m}`); }
    row();
    if (isRowNum(entry.row)) {
      // A reader's claims, like its decisions, stay on its assigned rows: the
      // prompt forbids widening scope to a question nobody assigned it.
      if (role === 'reader' && !assignedRows(run, agent).includes(entry.row)) no(`row ${entry.row} is not assigned to ${agent}`);
      if (role === 'refute') {
        const c = candidates(run);
        if (c.error) no(c.error);
        else if (!c.list.some((x) => x.row === entry.row)) no(`row ${entry.row} is no candidate's row in work/candidates.md`);
      }
    }
    for (const f of ['unobservable', 'unavailable']) {
      if (entry[f] === undefined) continue;
      line(f);
      if (entry.class !== 'READ' || entry.kind !== 'behavior') no(`${f} goes only on a READ behavior claim`);
    }
    key = entry.id;
  } else if (verb === 'refute') {
    line('finding'); line('verdict'); line('why'); cites('why');
    const c = candidates(run);
    if (c.error) no(c.error);
    if (!errors.length) {
      const cell = (s) => s.replace(/(?<!\\)\|/g, '\\|');
      const exists = (rel) => fs.existsSync(path.join(run, /^(work|evidence)\//.test(rel) ? rel : path.join('evidence', rel)));
      const { accepted, rejected } = reviewRefutations(`| ${cell(entry.finding)} | ${cell(entry.verdict)} | ${cell(entry.why)} |`, c.list, { exists });
      if (rejected.length) no(rejected[0].reason);
      else key = accepted[0].candidate;
    }
  } else if (verb === 'disposition') {
    line('reason'); cites('reason');
    const c = candidates(run);
    if (c.error) no(c.error);
    else if (!isRowNum(entry.candidate) || entry.candidate > c.list.length) no(`candidate ${entry.candidate} is not in work/candidates.md (${c.list.length} candidates)`);
    if (!DISPOSITIONS.includes(entry.disposition)) no(`disposition must be one of ${DISPOSITIONS.join(', ')}`);
    key = entry.candidate;
  } else if (verb === 'finding') {
    if (!TAGS.includes(entry.tag)) no(`tag must be one of ${TAGS.join(', ')}`);
    line('title');
    for (const f of ['file_line', 'blast']) if (typeof entry[f] !== 'string') no(`${f} must be a string`);
    const rows = ledgerRows(run);
    if (!Array.isArray(entry.rows) || !entry.rows.length || !entry.rows.every(isRowNum)) no('rows must be a non-empty list of ledger row numbers');
    else if (rows === null) no('work/ledger.md is missing');
    else for (const n of entry.rows) if (!rows.has(n)) no(`row ${n} is not a ledger row`);
    if (!Array.isArray(entry.claims) || !entry.claims.every((x) => typeof x === 'string')) no('claims must be a list of claim ids');
    else { const ids = claimIds(run); for (const id of entry.claims) if (!ids.has(id)) no(`claim ${id} is not in work/claims.jsonl`); }
    if (entry.tag === 'Question' && typeof entry.could_block !== 'boolean') no('a Question carries could_block: true or false');
    if (entry.tag !== 'Question' && entry.could_block !== undefined) no('could_block belongs on a Question only');
    if (entry.dimension !== undefined && !DIMENSIONS.includes(entry.dimension)) no(`dimension must be one of ${DIMENSIONS.join(', ')}`);
    if (entry.audience !== undefined && entry.audience !== 'reviewer') no('audience is "reviewer" or absent');
    if (entry.audience === 'reviewer' && entry.tag === 'Blocking') no('a reviewer-only finding is never Blocking');
    if (entry.raised_in !== undefined && entry.raised_in !== false && (typeof entry.raised_in !== 'string' || !entry.raised_in)) no('raised_in is a thread url or false');
    if (entry.not_raised_in !== undefined) {
      if (entry.raised_in !== false) no('not_raised_in goes with raised_in: false');
      if (!Array.isArray(entry.not_raised_in) || !entry.not_raised_in.every((x) => typeof x === 'string' && x)) no('not_raised_in must be a list of thread urls');
    }
    key = entry.title;
  } else if (verb === 'dimension') {
    if (!DIMENSIONS.includes(entry.dimension)) no(`dimension must be one of ${DIMENSIONS.join(', ')}`);
    if (!SWEEP_RESULTS.includes(entry.result)) no(`result must be one of ${SWEEP_RESULTS.join(', ')}`);
    line('evidence');
    key = entry.dimension;
  } else if (verb === 'shape') {
    if (!SHAPES.includes(entry.shape)) no(`shape must be one of ${SHAPES.join(', ')}`);
    key = 'shape';
  }
  return errors.length ? { errors } : { key };
}

// ── open work ──────────────────────────────────────────────────────────────

/** What the agent still owes before its phase is complete; [] when done. */
export function openWork(run, agent, role) {
  const state = load(run, agent);
  const open = [];
  if (role === 'reader') {
    const done = new Set(live(state, 'decide').map((x) => x.key));
    const left = assignedRows(run, agent).filter((n) => !done.has(n));
    if (left.length) open.push(`${counted(left.length, 'row', 'rows')} ${list(left)} still ${counted(left.length, 'needs', 'need')} a decision`);
  } else if (role === 'questions') {
    const rows = live(state, 'ledger-row').sort(byKey);
    if (!rows.length) open.push('no ledger row yet');
    const have = new Set(rows.map((x) => x.key));
    const max = Math.max(0, ...have);
    const gaps = Array.from({ length: max }, (_, i) => i + 1).filter((n) => !have.has(n));
    if (gaps.length) open.push(`${counted(gaps.length, 'row', 'rows')} ${list(gaps)} ${counted(gaps.length, 'is', 'are')} missing; rows run 1..N`);
    const isOp = (x) => /^\(operator\)/i.test(x.entry.question.trim());
    const m = manifest(run);
    if (m.error) open.push(m.error);
    else {
      for (const r of m.doc.rows) {
        const covered = rows.some((x) => (x.entry.sources ?? []).includes(r.source_id)) || (r.source_id === 'operator' && rows.some(isOp));
        if (!covered) open.push(`no row cites [\`${r.source_id}\`] (${r.kind})`);
      }
    }
    const op = (readText(path.join(run, 'operator.md')) ?? '').trim();
    if (op && op !== '(none)' && !rows.some(isOp)) open.push('operator.md has input but no row starts (operator)');
  } else if (role === 'refute') {
    const c = candidates(run);
    if (c.error) return [c.error];
    const done = new Set(live(state, 'refute').map((x) => x.key));
    const left = c.list.map((_, i) => i + 1).filter((k) => !done.has(k));
    if (left.length) open.push(`${counted(left.length, 'candidate', 'candidates')} ${list(left)} still ${counted(left.length, 'needs', 'need')} a verdict`);
  } else if (role === 'triage') {
    const c = candidates(run);
    if (c.error) return [c.error];
    const disp = new Map(live(state, 'disposition').map((x) => [x.key, x.entry.disposition]));
    const findings = live(state, 'finding').map((x) => x.entry);
    const left = c.list.map((_, i) => i + 1).filter((k) => !disp.has(k));
    if (left.length) open.push(`${counted(left.length, 'candidate', 'candidates')} ${list(left)} still ${counted(left.length, 'needs', 'need')} a disposition`);
    for (const [k, d] of [...disp].sort((a, b) => a[0] - b[0])) {
      const r = c.list[k - 1]?.row;
      if (MUST_RAISE.has(d) && !findings.some((f) => f.rows.includes(r))) open.push(`candidate ${k} (row ${r}) is ${d}, but no finding cites row ${r}`);
    }
    const raised = new Set([...disp].filter(([, d]) => MAY_RAISE.has(d)).map(([k]) => c.list[k - 1]?.row));
    for (const f of findings) if (!f.rows.some((n) => raised.has(n))) open.push(`finding "${f.title}" rests on no confirmed, revised or already-raised candidate`);
    const dims = new Set(live(state, 'dimension').map((x) => x.key));
    const missing = DIMENSIONS.filter((d) => !dims.has(d));
    if (missing.length === DIMENSIONS.length) open.push(`${DIMENSIONS.length} dimensions still need a result`);
    else if (missing.length) open.push(`${counted(missing.length, 'dimension', 'dimensions')} ${list(missing)} still ${counted(missing.length, 'needs', 'need')} a result`);
    if (!state.get('shape')?.size) open.push('shape still needs a value');
  }
  return open;
}

// ── rendering ──────────────────────────────────────────────────────────────

const cell = (s) => String(s).replace(/(?<!\\)\|/g, '\\|');

/** One claims.jsonl line in the layout the readers' files use: `{"k": v, ...}`. */
function claimLine(v) {
  if (Array.isArray(v)) return `[${v.map(claimLine).join(', ')}]`;
  if (isObj(v)) return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${claimLine(x)}`).join(', ')}}`;
  return JSON.stringify(v);
}
const claimsFile = (state) => live(state, 'claim').map((x) => `${claimLine(x.entry)}\n`).join('');
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;

/** The files an agent's entries render to: [[run-relative path, contents]].
 * A null content removes an optional artifact withdrawn from the live entries. */
export function render(run, agent, role) {
  const state = load(run, agent);
  if (role === 'questions') {
    const rows = live(state, 'ledger-row').sort(byKey).map(({ entry: e }) =>
      `| ${e.row} | ${cell(e.question)}${(e.sources ?? []).map((s) => ` [\`${s}\`]`).join('')} | ${cell(e.settled_by)} | |\n`);
    const table = '## Decision ledger\n\n| # | Question | Settled by | Decision |\n|---|---|---|---|\n';
    return [['work/ledger.md', `${table}${rows.join('')}\nQuestions asked: ${rows.length}.\n`]];
  }
  if (role === 'reader') {
    const lines = live(state, 'decide').sort(byKey).map(({ entry: e }) =>
      `| ${e.row} | ${cell(e.decision)}${e.candidate ? ` → candidate: ${cell(e.candidate)}` : ''} |\n`);
    return [[`work/decisions/${agent}.md`, lines.join('')], [`work/claims/${agent}.jsonl`, claimsFile(state)]];
  }
  if (role === 'refute') {
    const lines = live(state, 'refute').sort(byKey).map(({ entry: e }) => `| ${cell(e.finding)} | ${cell(e.verdict)} | ${cell(e.why)} |\n`);
    return [['work/refutations.md', `| Finding | Verdict | Why |\n|---|---|---|\n${lines.join('')}`], ['work/claims/refute.jsonl', claimsFile(state)]];
  }
  if (role === 'triage') {
    const c = candidates(run);
    if (c.error) throw new Error(c.error);
    const disp = live(state, 'disposition').sort(byKey);
    const tally = { confirmed: 0, dropped: 0, 'already-raised': 0, 'already-addressed': 0, revised: 0 };
    for (const { entry: e } of disp) tally[e.disposition === 'question' ? 'confirmed' : e.disposition]++;
    const rows = disp.map(({ entry: e }) => `| ${e.candidate} | ${cell(c.list[e.candidate - 1].text)} | ${e.disposition} | ${cell(e.reason)} |\n`);
    const triage = `## Triage — ${c.list.length} candidates in, ${disp.length} dispositions out\n\n`
      + '| # | Candidate (one line) | Disposition | Evidence / reason |\n|---|---|---|---|\n'
      + `${rows.join('')}\n`
      + `**Confirmed: ${tally.confirmed}. Dropped: ${tally.dropped}. Already raised: ${tally['already-raised']}. Already addressed: ${tally['already-addressed']}. Revised: ${tally.revised}.**\n`;
    const dims = new Map(live(state, 'dimension').map((x) => [x.key, x.entry]));
    const dimensions = DIMENSIONS.filter((d) => dims.has(d)).map((d) => ({ dimension: d, result: dims.get(d).result, evidence: dims.get(d).evidence }));
    const shape = live(state, 'shape')[0]?.entry.shape;
    return [
      ['work/triage.md', triage],
      ['work/findings.json', json(live(state, 'finding').map((x) => x.entry))],
      ['work/dimensions.json', json(dimensions)],
      ['work/shape.json', shape ? json({ shape }) : null],
    ];
  }
  throw new Error(`no renderer for role ${role}`);
}
