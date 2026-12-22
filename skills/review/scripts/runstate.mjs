// runstate.mjs — the run's state model, with no I/O.
// events.jsonl is the truth and state.json is fold(events): the same split
// rosary keeps between its append-only run events and the status derived
// from them. Every function here is pure, so the fold can be replayed and
// tested without a run directory.
import { createHash } from 'node:crypto';
import { splitCells } from './cells.mjs';

export const PHASES = Object.freeze(['pending', 'evidence', 'questions', 'settle', 'refute', 'triage', 'teach', 'rendered', 'posted']);
export const TERMINAL = Object.freeze(['abandoned', 'failed']);
// Phases a mode does not run. A jump over them is legal and recorded as a skip.
const MODE_SKIPS = { light: ['refute', 'triage'], fast: ['refute', 'triage', 'teach'] };
const ZERO_SKIPS = ['refute', 'triage'];

const canonical = (v) => (Array.isArray(v) ? v.map(canonical)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v);

/** `<op>/<12 hex>` over the op and its data; timestamps are never part of data. */
export function eventId(op, data) {
  return `${op}/${createHash('sha256').update(JSON.stringify([op, canonical(data ?? {})])).digest('hex').slice(0, 12)}`;
}

/**
 * Events that overwrite the same slot of state share a key. A call is a
 * replay when the latest event under its key has its id; an id seen only
 * further back is a change back to an earlier value, not a replay.
 */
export function eventKey(op, data) {
  return op === 'output' ? `output:${data?.phase}` : op;
}

const blank = () => ({
  version: 1, repo: null, pr: null, title: null, author: null, mode: 'default', head: null, base: null,
  phase: null, phases: {}, started: null, ended: null, verdict: null,
  gates: { ledger: null, triage: null, blocking: null },
  probes: { total: 0, ran: 0, failed: 0, unavailable: 0 },
  findings: { blocking: 0, non_blocking: 0, question: 0, observation: 0 },
  note: null, posted: null, viewer: null,
});
const closeOpen = (s, at) => { for (const p of Object.values(s.phases)) if (p.ended === null) p.ended = at; };
const open = (s, name, at) => { closeOpen(s, at); s.phases[name] = { started: at, ended: null }; s.phase = name; };
const addSkipped = (s, list) => { if (list?.length) s.skipped = [...(s.skipped ?? []), ...list]; };

const apply = {
  'engine-start'(s, d) { s.engine_config = d; },
  engine(s, d) { s.engine = d; },
  'init-pending'(s, d, at) {
    Object.assign(s, { repo: d.repo ?? null, pr: d.pr ?? null, mode: d.mode ?? 'default', started: at });
    if (d.owner) s.owner = d.owner;
    if (d.pinned) s.pinned = d.pinned;
    open(s, 'pending', at);
  },
  init(s, d, at) {
    for (const k of ['title', 'author', 'mode', 'mode_reason', 'mode_auto', 'mode_flags', 'head', 'base', 'probes', 'viewer', 'pinned', 'live_head', 'models', 'fresh', 'fresh_reason']) if (d[k] !== undefined) s[k] = d[k];
    if (d.repo !== undefined && s.repo === null) s.repo = d.repo;
    if (d.pr !== undefined && s.pr === null) s.pr = d.pr;
    if (d.review_state) s.review_state = d.review_state;
    const ev = d.evidence_started ?? at;
    if (s.started === null) s.started = ev;
    closeOpen(s, ev);
    s.phases.evidence = { started: ev, ended: at };
    s.phase = 'evidence';
  },
  phase(s, d, at) {
    addSkipped(s, d.skipped);
    open(s, d.name, at);
  },
  // Phases a jump straight to finish passed over; finish's own data stays
  // free of them, so a re-run finish with the same result is a replay.
  skip(s, d) { addSkipped(s, d.skipped); },
  output(s, d) { s.outputs = { ...(s.outputs ?? {}), [d.phase]: { file: d.file, rows: d.rows } }; },
  early(s, d) { s.early = d.early; },
  finish(s, d, at) {
    closeOpen(s, at);
    s.ended = at; s.phase = 'rendered';
    for (const k of ['note', 'verdict', 'findings', 'gates', 'shape', 'size']) if (d[k] !== undefined) s[k] = d[k];
    if (d.review_state) s.review_state = d.review_state;
  },
  posted(s, d, at) { closeOpen(s, at); s.phase = 'posted'; s.posted = { url: d.url, state: d.state, at }; },
  // An earlier version of the skill wrote `verdict` and `post` where it now
  // writes `finish` and `posted`, with no `finish` before them. Those runs
  // did end, so they fold as ended instead of reading as open forever, which
  // would refuse the next review of the same PR.
  verdict(s, d) { if (d.verdict !== undefined) s.verdict = d.verdict; },
  post(s, d, at) {
    closeOpen(s, at); s.phase = 'posted';
    if (s.ended === null) s.ended = at;
    s.posted = { url: d.url ?? null, state: d.state ?? null, at };
  },
  // A new orchestrator took over an open run whose orchestrator died. The
  // phase is unchanged: the run carries on from where it stopped.
  resume(s, d, at) {
    if (d.owner) s.owner = d.owner;
    s.resumed = [...(s.resumed ?? []), { at, phase: d.phase ?? s.phase, idle_m: d.idle_m ?? null }];
  },
  abandon(s, d, at) { closeOpen(s, at); s.phase = 'abandoned'; s.ended = at; s.abandoned = d.reason ?? 'unknown'; },
  fail(s, d, at) { closeOpen(s, at); s.phase = 'failed'; s.ended = at; s.failed = d.reason ?? 'unknown'; },
};

/** state.json is this, over every event in file order. An unknown op is ignored, not fatal. */
export function fold(events) {
  const s = blank();
  for (const e of events) apply[e.op]?.(s, e.data ?? {}, e.at);
  return s;
}

/**
 * May the run move from s.phase to `target`? Returns {ok, skipped, noop?, reason?}.
 * Forward only; a jump is legal only over phases this mode skips, or over
 * refute+triage when settle recorded zero candidates.
 */
export function checkTransition(s, target) {
  const allowed = () => PHASES.slice(PHASES.indexOf(s.phase) + 1).concat(TERMINAL).join(', ');
  if (TERMINAL.includes(s.phase) || s.phase === 'posted') return { ok: false, skipped: [], reason: `run is ${s.phase}; nothing follows it` };
  if (TERMINAL.includes(target)) return { ok: true, skipped: [] };
  const from = PHASES.indexOf(s.phase ?? 'pending');
  const to = PHASES.indexOf(target);
  if (to === -1) return { ok: false, skipped: [], reason: `unknown phase ${target}; allowed next: ${allowed()}` };
  if (to === from) return { ok: true, noop: true, skipped: [] };
  if (to < from) return { ok: false, skipped: [], reason: `${target} is behind ${s.phase}; allowed next: ${allowed()}` };
  const zero = s.outputs?.settle?.rows === 0;
  if (zero && ZERO_SKIPS.includes(target)) {
    return { ok: false, skipped: [], reason: `zero candidates after settle: go to teach (refute and triage are skipped by rule)` };
  }
  const already = new Set((s.skipped ?? []).map((x) => x.phase));
  const skipped = [];
  for (const p of PHASES.slice(from + 1, to)) {
    if (already.has(p)) continue;
    if (MODE_SKIPS[s.mode]?.includes(p)) skipped.push({ phase: p, reason: `mode:${s.mode}` });
    else if (zero && ZERO_SKIPS.includes(p)) skipped.push({ phase: p, reason: 'zero-candidates' });
    else return { ok: false, skipped: [], reason: `cannot jump ${s.phase} → ${target}: ${p} has not run; allowed next: ${allowed()}` };
  }
  return { ok: true, skipped };
}

// A row of a markdown table body: a `|` line that is neither the header (the
// line above a separator) nor the separator itself.
const bodyRows = (t) => {
  const lines = t.split('\n');
  const sep = (l) => /^\|[\s:|-]+\|?\s*$/.test(l ?? '');
  return lines.filter((l, i) => l.startsWith('|') && !sep(l) && !sep(lines[i + 1])).length;
};

/**
 * What each model phase leaves behind, and how to count it: the one source of
 * the phase → output mapping. A phase is complete when `file` exists under the
 * run directory; `count(text)` is the row count `state.mjs output` records and
 * the next phase is gated on. Key order is phase order.
 */
export const PHASE_OUTPUTS = Object.freeze({
  questions: Object.freeze({ file: 'work/ledger.md', count: (t) => t.split('\n').filter((l) => /^\|\s*\d+\s*\|/.test(l)).length }),
  settle: Object.freeze({ file: 'work/candidates.md', count: (t) => t.split('\n').filter((l) => l.trim()).length }),
  refute: Object.freeze({ file: 'work/refutations.md', count: bodyRows }),
  triage: Object.freeze({ file: 'work/findings.json', count: (t) => { try { const a = JSON.parse(t); return Array.isArray(a) ? a.length : 0; } catch { return 0; } } }),
  teach: Object.freeze({ file: 'work/summary.md', count: (t) => (t.trim() ? 1 : 0) }),
});
const REF_VERDICT = /^(stands|falls|narrows\s*\(\s*to:[^)]*\S[^)]*\))/;
// What a refutation's Why cell may cite: a path with a directory
// (`git/diff.patch`, `probes/core/x.out`, `svc/a.go`), a `file:line`, or a
// diff hunk.
const CITATION = /(?:[\w.-]+\/)+[\w.-]+|[\w-]+\.[A-Za-z0-9]{1,6}:\d+|\bhunk\s+\d+/gi;
// Citations of this shape name a file of the run, so they can be resolved;
// any other path is a worktree file, which the run does not hold.
const RUN_PATH = /^(?:evidence\/|work\/|git\/|probes\/|pr\/|rules\/|prior\/)/;
const norm = (s) => String(s ?? '').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** The 1-based position in `candidates` a refutation's Finding cell names, 0 for none, -1 when ambiguous. */
function candidateOf(cell, candidates) {
  const n = norm(cell);
  if (!n) return 0;
  const exact = candidates.findIndex((c) => norm(c.text) === n);
  if (exact >= 0) return exact + 1;
  // A bare number is read as a ledger row when one matches, since
  // candidates.md lists each candidate as "- row N:". Read as a position too,
  // the two could name different candidates; that is refused (-1) rather
  // than guessed, which once attached a verdict to the wrong candidate.
  const bare = n.match(/^(#?)(\d+)\.?$/);
  if (bare) {
    const k = Number(bare[2]);
    const byRow = candidates.findIndex((c) => c.row === k) + 1;
    const byPos = k >= 1 && k <= candidates.length ? k : 0;
    if (byRow && byPos && byRow !== byPos && !bare[1]) return -1;
    if (bare[1] && byPos) return byPos; // "#2" is a position
    return byRow || byPos;
  }
  const row = n.match(/\brow\s*(\d+)\b/);
  if (row) { const i = candidates.findIndex((c) => c.row === Number(row[1])); if (i >= 0) return i + 1; }
  if (n.length >= 8) { const i = candidates.findIndex((c) => { const t = norm(c.text); return t.length >= 8 && (t.includes(n) || n.includes(t)); }); if (i >= 0) return i + 1; }
  return 0;
}

/**
 * refutations.md, sorted into the rows triage may read and the rows it may
 * not. A row is accepted when its verdict is `stands`, `falls` or `narrows
 * (to: ...)`, its Finding cell names a candidate (its text, `row N`, or its
 * position), and, for `falls`, its Why cell cites the evidence it rests on.
 * `exists(rel)` resolves a citation of a run file (evidence or work); when
 * given, a `falls` whose every citation is a run file that does not exist
 * is rejected too. Pure apart from `exists`.
 * @param {string} text refutations.md
 * @param {{row: number, text: string}[]} candidates passthrough.mjs parseCandidates()
 * @returns {{accepted: object[], rejected: object[]}} rows keep their source `line`
 */
export function reviewRefutations(text, candidates = [], { exists } = {}) {
  const accepted = []; const rejected = [];
  const lines = String(text ?? '').split('\n');
  const sep = (l) => /^\|[\s:|-]+\|?\s*$/.test(l ?? '');
  lines.forEach((line, i) => {
    if (!line.startsWith('|') || sep(line) || sep(lines[i + 1])) return;
    const cells = splitCells(line);
    const finding = cells[0] ?? '';
    const verdictCell = (cells[1] ?? '').trim();
    const why = cells.slice(2).join(' | ');
    const out = { line, finding: finding.trim(), verdict: verdictCell };
    const v = norm(verdictCell).match(REF_VERDICT)?.[1];
    if (!v) return rejected.push({ ...out, reason: `verdict "${verdictCell}" is not stands, falls or narrows (to: ...)` });
    const candidate = candidateOf(finding, candidates);
    if (candidate < 0) return rejected.push({ ...out, reason: `"${finding.trim()}" is both ledger row ${finding.trim()} and a different candidate's position; write "row N" as candidates.md lists it` });
    if (!candidate) return rejected.push({ ...out, reason: 'names no candidate in work/candidates.md' });
    if (v === 'falls') {
      const cites = [...why.matchAll(CITATION)].map((m) => m[0]);
      if (!cites.length) return rejected.push({ ...out, reason: 'falls with no citation: a refutation cites the file and line or hunk it rests on' });
      const runFiles = cites.filter((c) => RUN_PATH.test(c)).map((c) => c.replace(/:\d+$/, ''));
      if (exists && runFiles.length === cites.length && !runFiles.some((c) => exists(c))) {
        return rejected.push({ ...out, reason: `falls citing ${runFiles.join(', ')}, which the run does not hold` });
      }
    }
    accepted.push({ ...out, verdict: v, candidate, row: candidates[candidate - 1].row });
  });
  return { accepted, rejected };
}

/** The phases that leave an output, in phase order. */
export const OUTPUT_PHASES = Object.freeze(Object.keys(PHASE_OUTPUTS));
/** phase → file only, derived from PHASE_OUTPUTS. */
export const PHASE_FILES = Object.freeze(Object.fromEntries(OUTPUT_PHASES.map((p) => [p, PHASE_OUTPUTS[p].file])));

/**
 * Where a resumed run picks up. `exists(rel)` says whether a file exists under
 * the run directory. Returns {resumable, reason?, backfill, phase, step}:
 * backfill lists earlier phases whose file exists but whose `output` was never
 * recorded (entering a later phase proves they finished); step is `closing`
 * when the open phase's sub-agent wrote its file and only the orchestrator's
 * closing steps are left, `dispatch` when its sub-agent must run again, and
 * `start` when the open phase is evidence and phase 2 has not begun.
 */
export function resumePlan(s, exists) {
  if (s.ended != null) return { resumable: false, reason: `run ended at ${s.phase}`, backfill: [] };
  if (!s.head || s.phase === 'pending') return { resumable: false, reason: 'evidence never finished', backfill: [] };
  if (s.mode === 'fast') return { resumable: false, reason: 'a --fast run is cheaper to rerun', backfill: [] };
  const backfill = Object.keys(PHASE_FILES).filter((p) => p !== s.phase && s.phases[p]
    && !s.outputs?.[p] && !(s.skipped ?? []).some((x) => x.phase === p) && exists(PHASE_FILES[p]));
  if (s.phase === 'evidence') return { resumable: true, backfill, phase: 'evidence', step: 'start' };
  const file = PHASE_FILES[s.phase];
  const done = s.outputs?.[s.phase] != null || (file && exists(file) && (s.phase !== 'triage' || exists('work/triage.md')));
  return { resumable: true, backfill, phase: s.phase, step: done ? 'closing' : 'dispatch' };
}
