#!/usr/bin/env node
// state.mjs <run> <op> [k=v ...] — the one writer of <run>/state.json, the
// file the HUD reviews panel reads. Each phase of /review calls it once, so a
// panel can show where a run is without opening the work files. Nothing here
// judges the review; check.mjs does that, and `finish` only records its
// verdict per gate.
//
//   init --pending [--new] pr=<owner/repo#N> [mode=<m>] [pinned=<sha>]
//          before evidence runs: phase pending, the PR, and the owner
//          (session id, pid, transcript) when run under Claude Code, so the
//          HUD shows the run at dispatch and can tell when its session died.
//          --new starts the next review of a PR whose last run ended, even
//          with the same arguments; without it the same call is a replay.
//          An open run quiet past REVIEW_STALE_MINUTES is resumed (same PR,
//          mode and head, worktree present): a `resume` event, and a
//          `RESUME phase=... step=...` plan on stdout. Otherwise it is
//          abandoned. --fresh (after --new) always abandons it.
//          Either way, starting over packs the ended run's log, evidence/,
//          work/ and note into runs/<stamp>.tar.gz and adds a line to
//          runs/history.jsonl.
//   init   [mode=<fast|light|default|deep|prior-only>] [flags=<--flag>] [viewer=<login>]
//          flags= is the invocation's mode flags (none: auto-light applies).
//          The mode must be the one mode.mjs resolves from those flags and
//          the evidence, or exit 1; with no mode= it is that one (or an open
//          run's non-default `init --pending` mode, checked the same way).
//          state.json records mode_reason, mode_auto and mode_flags.
//          fresh=<reason> marks a /review --fresh (or --deep) run at a head an
//          ended run already covered: state.json gets fresh: true and
//          fresh_reason, the `no reuse:` line prior-context.mjs reuse printed.
//          (Not init --pending's --fresh, which is about a stale open run.)
//          prior-only is held to prior-context.mjs's plan by check.mjs.
//          evidence/target.json + evidence/manifest.json (+ core/pr-shas.out,
//          pr/context.json for title and author) -> a fresh state.json.
//          viewer is the operator's login (`gh api user` when not given);
//          with pr/context.json present, init and finish also write
//          review_state: who has reviewed, and who is waiting on whom.
//          It also records `models`, each phase's model and effort as
//          stage-models.mjs resolves them, so runs can be compared; a bad
//          REVIEW_MODEL_*/REVIEW_EFFORT_* value exits 2 before the run starts.
//          A target.json with `pinned` (review-evidence.sh --at) makes a
//          pinned run: state.json carries `pinned` and `live_head`, `posted`
//          is refused, a stale run resumes against the pinned head, and its
//          note gets no index.md line (a replay is not a HUD note).
//   phase  <name>        close the open phase, open <name>; only forward, and
//                        a jump only over phases the mode skips
//   finish note=<rel> [gates=-] [worktree=keep]
//          ended=now, phase "rendered", verdict from work/summary.md (APPROVE,
//          REQUEST_CHANGES, COMMENT, or PRELIMINARY for a --fast run), finding
//          counts from work/findings.json, shape from work/shape.json and
//          size (files, additions, deletions) from evidence/git/diff.patch, gates from check.mjs output: read
//          from stdin when gates=- (pipe `check.mjs <run> | state.mjs ...`),
//          otherwise check.mjs is re-run here. Explicit rather than "stdin if
//          not a TTY", so a harness with an open-but-silent stdin cannot hang.
//          A note under HUD_ROOT also gets its index.md line, once per path.
//   early                copy work/early.json (early-signal.mjs's list) to
//                        `early`; an absent or unreadable file is []
//   output <phase>       record that questions|settle|refute|triage|teach left
//                        its file (ledger.md, candidates.md, refutations.md,
//                        findings.json, summary.md) and how many rows it has;
//                        zero candidates makes refute and triage skipped.
//                        For refute, rows with no valid verdict, no candidate,
//                        or a `falls` with no citation are moved out of
//                        refutations.md (kept in refutations.raw.md and listed
//                        in refutations.json) before they are counted
//   posted url=<u> state=<s>   phase "posted"
//   abandon|fail [reason=<r>]  end the run from any open phase; the SessionEnd
//                        hook (abandon-session.mjs) abandons a dead session's
//                        open runs
//
// Every op appends one event to <run>/events.jsonl and rebuilds state.json
// as runstate.mjs's fold of the whole log, so state.json is never edited in
// place. Calling an op again with the same result is a replay and adds
// nothing; an illegal transition exits 1 and writes nothing. An init over a
// run that ended sets the old log aside and starts a new one.
//
// The schema is the HUD's contract (hud/server.mjs REVIEW_FIELDS):
//   {version, repo, pr, title, author, mode, head, base, phase,
//    phases{<name>:{started,ended}}, started, ended, verdict,
//    gates{ledger,triage,blocking}, probes{total,ran,failed,unavailable},
//    findings{blocking,non_blocking,question,observation}, note,
//    posted{url,state,at}|null, early[{row,title,basis}] (from phase 3 on)}
// plus two keys the HUD ignores today: viewer, and (only when
// evidence/pr/context.json exists) review_state:
//   {authorship: own|peer|null, mine{state,at,head_matches},
//    humans[{login,state,at}], bots[{login,state,findings,at}],
//    threads{total,unresolved,awaiting_me,awaiting_author}}
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { eventId, eventKey, fold, checkTransition, resumePlan, PHASE_FILES, PHASE_OUTPUTS, reviewRefutations } from './runstate.mjs';
import { resolveMode, readEvidence } from './mode.mjs';
import { parseCandidates } from './passthrough.mjs';
import { removeRunWorktree, slotGivenAway } from './worktree.mjs';
import { SHAPES, diffStat } from './taxonomy.mjs';
import { isBot } from './bots.mjs';
import { resolveAll } from './stage-models.mjs';
import { expectedVerdict, parseVerdict, runInputs } from './verdict.mjs';
import { parsePolicy } from './post.mjs';

const [run, op, ...rest] = process.argv.slice(2);
const usage = () => { console.error('usage: state.mjs <run> init [--pending pr=<owner/repo#N>]|phase <name>|output <phase>|early|finish|posted|abandon|fail [k=v ...]'); process.exit(2); };
if (!run || !op) usage();

const statePath = path.join(run, 'state.json');
const ev = (f) => path.join(run, 'evidence', f);
const work = (f) => path.join(run, 'work', f);
const readIf = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
/**
 * Whether the PR's head has moved since the evidence was taken, asked of
 * GitHub at each phase boundary. A push during a review makes every later
 * phase a review of the wrong commit, and only the post step would notice,
 * after the whole run was paid for. One cheap call per phase stops it early.
 * Anything that cannot be checked (no gh, no network, not a PR run) is "not
 * moved": the check saves work, it never blocks it. REVIEW_HEAD_CHECK=0 turns
 * it off.
 */
function headMoved(s) {
  if (process.env.REVIEW_HEAD_CHECK === '0') return null;
  const target = jsonIf(ev('target.json'));
  const then = s?.head ?? target?.head ?? null;
  if (target?.kind !== 'pr' || !target.repo || !target.pr || !then) return null;
  const r = spawnSync('gh', ['pr', 'view', String(target.pr), '-R', target.repo, '--json', 'headRefOid', '-q', '.headRefOid'], { encoding: 'utf8', timeout: 30000 });
  const now = r.status === 0 ? String(r.stdout).trim() : '';
  return now && now !== then ? { then, now } : null;
}

const jsonIf = (p) => { const t = readIf(p); if (t === null) return null; try { return JSON.parse(t); } catch { return null; } };
const now = () => new Date().toISOString();

// k=v arguments; a key the op does not know is a typo, not an extension.
const kv = (allowed) => {
  const out = {};
  for (const a of rest) {
    const i = a.indexOf('=');
    if (i === -1) { console.error(`state.mjs: expected k=v, got ${a}`); process.exit(2); }
    const k = a.slice(0, i);
    if (!allowed.includes(k)) { console.error(`state.mjs ${op}: unknown key ${k}`); process.exit(2); }
    out[k] = a.slice(i + 1);
  }
  return out;
};

const eventsPath = path.join(run, 'events.jsonl');
const readEvents = () => (fs.existsSync(eventsPath)
  ? fs.readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const writeState = (events) => {
  const tmp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(fold(events), null, 2) + '\n');
  fs.renameSync(tmp, statePath);
};
// A call is a replay when the latest event under its key already has its id:
// state.json is rewritten from the log (the same bytes) and nothing is added.
const replayed = (opName, data) => {
  const key = eventKey(opName, data);
  const last = readEvents().filter((e) => eventKey(e.op, e.data) === key).at(-1);
  if (last?.id !== eventId(opName, data)) return false;
  writeState(readEvents());
  return true;
};
// The one way state changes: append the event unless it is a replay, then
// rebuild state.json from the whole log.
const append = (opName, data) => {
  if (replayed(opName, data)) return;
  const e = { id: eventId(opName, data), at: now(), op: opName, data };
  fs.appendFileSync(eventsPath, JSON.stringify(e) + '\n');
  writeState(readEvents());
};
// The current folded state; refuses a run that predates the log rather than
// overwriting a state.json nothing can rebuild.
const current = () => {
  const events = readEvents();
  if (events.length === 0) {
    const legacy = fs.existsSync(statePath) ? ' (it has a state.json but no events.jsonl; it predates the event log and is left as is)' : '';
    console.error(`state.mjs: ${run} has no events.jsonl; run init first${legacy}`);
    process.exit(1);
  }
  return fold(events);
};
const transition = (s, target) => {
  const t = checkTransition(s, target);
  if (!t.ok) { console.error(`state.mjs ${op}: ${t.reason}`); process.exit(1); }
  return t;
};
// abandon and fail end a run from any open phase; the same call again is a
// replay, and nothing follows either.
const terminal = (opName, target) => {
  const { reason = 'unknown' } = kv(['reason']);
  const s = current();
  if (replayed(opName, { reason })) return;
  transition(s, target);
  append(opName, { reason });
  // A dead or failed run has no join coming to clean up after it.
  removeRunWorktree(run);
};
// A run directory is per PR (prs/PR-N/raw), so a second review of the same PR
// starts in the first one's directory. A run that ended is packed into one
// runs/<stamp>.tar.gz, which the HUD's state.json glob does not match, and the
// new run gets a fresh log; a run still open is refused, since two writers on
// one log is the corruption the log exists to prevent. Packing rather than
// renaming keeps a PR reviewed five times at one run's file count.
//
// With `dirs`, the ended run's evidence/, work/, recheck/ and rendered note go
// into the archive with its log. Only `init --pending` passes it: it runs
// before the new run's evidence, so those dirs can only be the old run's, and a
// reader would otherwise merge the old run's decision files into the new
// ledger. The evidence-time `init` must not: by then evidence/ is the new run's.
//
// Each archive also gets one line in runs/history.jsonl, which render.mjs
// turns into the note's History section, so the current note says what the
// earlier rounds concluded without anyone opening a tarball.
const RUNS = 'runs';
const startOver = ({ dirs = false } = {}) => {
  const stamp = now().replace(/[:.]/g, '-');
  const events = readEvents();
  let prior = events.length > 0 ? fold(events) : null;
  if (prior && prior.ended == null) {
    console.error(`state.mjs ${op}: ${run} holds a run still open at ${prior.phase}, last active ${Math.round(idleMs(events) / 60_000)}m ago; init --pending takes it over once quiet for ${STALE_MS / 60_000}m, or \`state.mjs ${run} abandon\` it now if its orchestrator is gone`);
    process.exit(1);
  }
  const members = [];
  if (prior) members.push('events.jsonl');
  if (fs.existsSync(statePath)) {
    members.push('state.json');
    // A state.json from before the log is the only record of that run.
    if (!prior) { try { prior = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { prior = {}; } }
  }
  if (members.length === 0) return;
  if (dirs) for (const d of ['evidence', 'work', 'recheck', 'evidence.log', 'evidence.exit', 'operator.md', '.await']) if (fs.existsSync(path.join(run, d))) members.push(d);
  // The note sits outside the run directory, so it goes in under its own -C.
  const hud = process.env.HUD_ROOT || path.join(os.homedir(), 'hud');
  const note = dirs && typeof prior?.note === 'string' && !path.isAbsolute(prior.note) && fs.existsSync(path.join(hud, prior.note))
    ? prior.note : null;
  // explain.md and focus.md sit beside the note and are rewritten by the next
  // run, so the archive is the only place the earlier round's copies survive.
  const notes = note ? [note, ...['explain.md', 'focus.md'].map((f) => path.join(path.dirname(note), f)).filter((f) => fs.existsSync(path.join(hud, f)))] : [];
  fs.mkdirSync(path.join(run, RUNS), { recursive: true });
  const archive = `${RUNS}/${stamp}.tar.gz`;
  // PATH first; the fixed locations cover a caller that narrowed PATH to keep
  // gh out, which is every test here.
  const tarBin = ['tar', '/usr/bin/tar', '/bin/tar'].find((b) => !spawnSync(b, ['--version']).error) ?? 'tar';
  const tar = spawnSync(tarBin, ['-czf', path.join(run, archive), '-C', run, ...members, ...(notes.length ? ['-C', hud, ...notes] : [])], { encoding: 'utf8' });
  if (tar.status !== 0) {
    console.error(`state.mjs ${op}: could not pack the ended run into ${archive}: ${(tar.stderr || tar.error?.message || '').trim()}`);
    process.exit(1);
  }
  for (const m of members) fs.rmSync(path.join(run, m), { recursive: true, force: true });
  const line = { archive, started: prior?.started ?? null, ended: prior?.ended ?? null, mode: prior?.mode ?? null, verdict: prior?.verdict ?? null, head: prior?.head ?? null, posted: prior?.posted ?? null };
  fs.appendFileSync(path.join(run, RUNS, 'history.jsonl'), `${JSON.stringify(line)}\n`);
};
// An orchestrator shows its run is alive by writing: every op here appends an
// event, and await.mjs touches <run>/heartbeat while it waits. The recorded
// owner cannot tell a dead run from a live one when both are forks of one
// session (same session id, same pid), but quiet time can. init --pending
// abandons an open run quiet for REVIEW_STALE_MINUTES (default 20), so the
// next /review takes the directory over instead of standing down.
const STALE_MS = (Number(process.env.REVIEW_STALE_MINUTES) || 20) * 60_000;
const idleMs = (events) => {
  const hb = path.join(run, 'heartbeat');
  const last = Math.max(Date.parse(events.at(-1)?.at) || 0, fs.existsSync(hb) ? fs.statSync(hb).mtimeMs : 0);
  return Date.now() - last;
};
// A stale run of the same PR at the same head is resumed rather than thrown
// away: everything up to the phase it died in is kept, and the new
// orchestrator carries on from there (SKILL.md, Resume). It is abandoned
// instead when the head moved, the worktree is gone, the mode differs, the
// caller passed --fresh, or the current head cannot be read.
// Returns the plan when it resumed, else null.
const takeOverStale = ({ repo, pr, mode, fresh }) => {
  const events = readEvents();
  if (events.length === 0) return null;
  const s = fold(events);
  if (s.ended != null) return null;
  const idle = idleMs(events);
  if (idle < STALE_MS) return null;
  const idle_m = Math.round(idle / 60_000);
  const plan = resumePlan(s, (rel) => fs.existsSync(path.join(run, rel)));
  const wtFile = path.join(run, 'evidence', 'git', 'worktree-path');
  const why = fresh ? '--fresh'
    : !plan.resumable ? plan.reason
    : s.repo !== repo || s.pr !== pr ? `it reviews ${s.repo}#${s.pr}`
    : s.mode !== mode ? `it ran in mode ${s.mode}`
    : fs.existsSync(wtFile) && !fs.existsSync(fs.readFileSync(wtFile, 'utf8').trim()) ? 'its worktree is gone'
    : slotGivenAway(run) ? 'its worktree slot went to another review'
    : s.pinned ? null
    : (() => { const h = ghHead(repo, pr); return h === null ? 'the current head could not be read' : h !== s.head ? `the head moved from ${s.head.slice(0, 8)} to ${h.slice(0, 8)}` : null; })();
  if (why === null) {
    for (const p of plan.backfill) {
      const { file, count } = PHASE_OUTPUTS[p];
      append('output', { phase: p, file, rows: count(fs.readFileSync(path.join(run, file), 'utf8')) });
    }
    const o = owner();
    // An engine run acts on a takeover through this event: the adapter hands
    // the latest resume id to the planner, which restarts missing work once per
    // id. Ids hash the data, so a second takeover in the same phase with the
    // same idle minutes and owner would be dropped as a replay and re-dispatch
    // nothing. `n`, the run's takeover count, makes each one its own event. A
    // pre-engine run acts on the plan printed below and keeps its event shape.
    const n = s.engine_config ? { n: (s.resumed?.length ?? 0) + 1 } : {};
    append('resume', { phase: s.phase, idle_m, ...(o ? { owner: o } : {}), ...n });
    return { ...plan, idle_m };
  }
  const reason = `stale: no activity for ${idle_m}m`;
  transition(s, 'abandoned');
  append('abandon', { reason });
  removeRunWorktree(run);
  console.error(`state.mjs init: ${run} held a run open at ${s.phase}; ${reason}, and it cannot be resumed (${why}), so it is abandoned and this run takes over`);
  return null;
};
// The PR's head now; null when gh is absent or the call fails.
function ghHead(repo, pr) {
  const r = spawnSync('gh', ['pr', 'view', String(pr), '-R', repo, '--json', 'headRefOid', '--jq', '.headRefOid'], { encoding: 'utf8' });
  const h = (r.stdout ?? '').trim();
  return r.status === 0 && /^[0-9a-f]{40}$/.test(h) ? h : null;
}
const priorEnded = () => { const es = readEvents(); return es.length > 0 && fold(es).ended != null; };

// A file of the run a citation names: evidence-relative unless it starts
// with work/ or evidence/.
const runFileExists = (rel) => fs.existsSync(path.join(run, /^(work|evidence)\//.test(rel) ? rel : path.join('evidence', rel)));

// The refutations triage may read. Refute's own file is kept as
// work/refutations.raw.md; rows that carry no verdict from the set, name no
// candidate, or say `falls` with no citation are listed in
// work/refutations.json's `rejected` (with the accepted ones), and
// refutations.md is rewritten without them, so a citation-free `falls` never
// reaches triage as a successful refutation. A re-run reads the raw file
// again while refutations.md is still the one written here; a refutations.md
// refute wrote since replaces it. Without candidates.md there is nothing to
// check a row against, so the file is left as it is.
function sortRefutations(text) {
  const candidatesText = readIf(work('candidates.md'));
  if (candidatesText === null) { console.error('state.mjs output refute: work/candidates.md missing; refutations.md is not checked'); return text; }
  let candidates;
  try { candidates = parseCandidates(candidatesText); } catch (err) { console.error(`state.mjs output refute: ${err.message}`); process.exit(1); }
  const prev = jsonIf(work('refutations.json'));
  const raw = prev?.written === text && readIf(work('refutations.raw.md')) !== null ? readIf(work('refutations.raw.md')) : text;
  fs.writeFileSync(work('refutations.raw.md'), raw);
  const { accepted, rejected } = reviewRefutations(raw, candidates, { exists: runFileExists });
  for (const r of rejected) console.error(`state.mjs output refute: discarded "${r.finding}": ${r.reason}`);
  const drop = new Set(rejected.map((r) => r.line));
  const kept = raw.split('\n').filter((l) => !drop.has(l)).join('\n');
  fs.writeFileSync(work('refutations.md'), kept);
  fs.writeFileSync(work('refutations.json'), `${JSON.stringify({ accepted, rejected, written: kept }, null, 2)}\n`);
  return kept;
}

// The run's mode, checked against what mode.mjs resolves from the
// invocation's mode flags (flags=, e.g. `flags=--light`; none means none
// were given) and the phase-1 evidence. A mode= that differs is refused, so
// a caller cannot pick a mode the rules do not give: auto-light applies
// unless a flag says otherwise. With no mode=, an open run's non-default
// mode from `init --pending` is kept and checked the same way, else the
// resolved mode is taken. prior-only comes from prior-context.mjs's plan,
// not from flags; check.mjs's prior-only gate holds it to that plan.
// Returns {mode, reason, auto, flags}; exits 2 on flags mode.mjs refuses and
// 1 on a mode it does not give.
function chooseMode({ mode, flagsArg, prior }) {
  const flags = String(flagsArg ?? '').split(/[\s,]+/).filter(Boolean);
  let resolved;
  try { resolved = resolveMode({ flags, evidence: readEvidence(run) }); } catch (err) { console.error(`state.mjs init: ${err.message}`); process.exit(2); }
  const pending = prior && prior.ended == null && prior.mode !== 'default' ? prior.mode : null;
  const want = mode ?? pending ?? resolved.mode;
  if (want === 'prior-only') return { mode: want, reason: 'prior-only: prior-context.mjs plan', auto: false, flags };
  if (want !== resolved.mode) {
    console.error(`state.mjs init: mode ${want} is not what mode.mjs resolves (${resolved.mode}: ${resolved.reason}); pass the invocation's mode flags as flags=--<flag>, or the mode mode.mjs prints`);
    process.exit(1);
  }
  return { mode: want, reason: resolved.reason, auto: resolved.auto, flags };
}

// The resume plan, on stdout, for the orchestrator that took the run over.
const printResume = (p) => {
  console.log(`RESUME phase=${p.phase} step=${p.step} idle=${p.idle_m}m`);
  if (p.backfill.length) console.log(`backfilled output: ${p.backfill.join(' ')}`);
  const file = PHASE_FILES[p.phase];
  console.log(p.step === 'start' ? 'next: evidence is recorded; start phase 2'
    : p.step === 'closing' ? `next: ${file} exists; run ${p.phase}'s steps that follow its wait, then the next phase`
    : `next: ${file} is missing; dispatch ${p.phase}'s sub-agent again`);
};

const ops = {
  // Adapter metadata and planner checkpoints use the existing event writer.
  // No launch receipts, locks or new journal format.
  'engine-start'() {
    kv([]); const s = current();
    const data = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (s.phase !== 'pending' || data?.version !== 1 || typeof data.run_id !== 'string'
        || typeof data.pr !== 'string' || !path.isAbsolute(data.note ?? '')) {
      console.error('state.mjs engine-start: invalid configuration or phase'); process.exit(2);
    }
    if (s.engine_config && JSON.stringify(s.engine_config) !== JSON.stringify(data)) {
      console.error('state.mjs engine-start: configuration already recorded'); process.exit(1);
    }
    append('engine-start', data);
  },
  engine() {
    kv([]); const s = current();
    const data = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (!s.engine_config || data?.version !== 1 || data.recovery !== 'phase-boundaries'
        || data.run_id !== s.engine_config.run_id || !Number.isInteger(data.cursor) || data.cursor < 0) {
      console.error('state.mjs engine: invalid checkpoint'); process.exit(2);
    }
    append('engine', data);
  },
  init() {
    if (rest[0] === '--pending') {
      rest.shift();
      // --new: this is the next review of the PR, not a replay of the last
      // one. The arguments alone cannot tell the two apart once a run has
      // ended, and replay must stay a no-op, so the new review says so.
      const fresh = rest[0] === '--new' ? (rest.shift(), true) : false;
      // --fresh: abandon a stale run even where it could be resumed.
      const noResume = rest[0] === '--fresh' ? (rest.shift(), true) : false;
      const { pr: ref, mode = 'default', pinned } = kv(['pr', 'mode', 'pinned']);
      const m = String(ref ?? '').match(/^([^/#\s]+\/[^#\s]+)#(\d+)$/);
      if (!m) { console.error('state.mjs init --pending: need pr=<owner/repo#N>'); process.exit(2); }
      fs.mkdirSync(run, { recursive: true });
      const o = owner();
      const data = { repo: m[1], pr: Number(m[2]), mode, ...(o ? { owner: o } : {}), ...(pinned ? { pinned } : {}) };
      const resumed = takeOverStale({ repo: m[1], pr: Number(m[2]), mode, fresh: noResume });
      if (resumed) { printResume(resumed); return; }
      if (!(fresh && priorEnded()) && replayed('init-pending', data)) return;
      startOver({ dirs: true });
      append('init-pending', data);
      return;
    }
    const { mode, viewer: viewerArg, flags: flagsArg, fresh } = kv(['mode', 'viewer', 'flags', 'fresh']);
    if (fresh !== undefined && !fresh.trim()) { console.error('state.mjs init: fresh= needs a reason (the `no reuse:` line prior-context.mjs reuse printed)'); process.exit(2); }
    let models;
    try { models = resolveAll(); } catch (err) { console.error(`state.mjs init: ${err.message}`); process.exit(2); }
    const target = jsonIf(ev('target.json'));
    if (!target) { console.error(`state.mjs init: ${ev('target.json')} missing or not JSON`); process.exit(1); }
    const manifest = jsonIf(ev('manifest.json'));
    const probes = Array.isArray(manifest?.probes) ? manifest.probes : [];
    const count = (st) => probes.filter((p) => p.status === st).length;
    const shas = jsonIf(ev('probes/core/pr-shas.out'))?.data?.repository?.pullRequest ?? null;
    const context = jsonIf(ev('pr/context.json'));
    const ctx = context?.pr ?? null;
    let prior = readEvents().length ? fold(readEvents()) : null;
    const chosen = chooseMode({ mode, flagsArg, prior });
    const viewer = viewerArg ?? ghViewer();
    const prNum = /^\d+$/.test(String(target.pr ?? '')) ? Number(target.pr) : null;
    // Evidence ran before init; its span is the manifest's, not "now".
    const starts = probes.map((p) => p.started).filter((t) => t && !Number.isNaN(Date.parse(t))).sort();
    const data = {
      repo: target.repo ?? null, pr: prNum,
      title: shas?.title ?? ctx?.title ?? null, author: shas?.author?.login ?? ctx?.author ?? null,
      mode: chosen.mode, mode_reason: chosen.reason, mode_auto: chosen.auto, mode_flags: chosen.flags,
      head: target.head ?? null, base: target.base ?? null,
      probes: { total: probes.length, ran: count('RAN'), failed: count('FAILED'), unavailable: count('UNAVAILABLE') },
      viewer, evidence_started: starts[0] ?? null, models,
      ...(target.pinned ? { pinned: target.pinned, live_head: target.live_head ?? null } : {}),
      ...(fresh !== undefined ? { fresh: true, fresh_reason: fresh.trim() } : {}),
      ...(context ? { review_state: reviewState(context, viewer, target.head ?? null) } : {}),
    };
    if (replayed('init', data)) return;
    if (prior === null || prior.ended != null) { startOver(); prior = null; }
    if (prior && prior.phase !== 'pending') transition(prior, 'evidence');
    append('init', data);
  },

  phase() {
    const name = rest.shift();
    if (!name || name.includes('=')) usage();
    kv([]);
    const s0 = current();
    const moved = headMoved(s0);
    if (moved) {
      console.error(`state.mjs phase: the PR head moved from ${moved.then} to ${moved.now} while this review ran; it is a review of a commit that is no longer the PR. Stop here: \`state.mjs ${run} abandon\`, then review again.`);
      process.exit(5);
    }
    const t = transition(s0, name);
    if (t.noop) { writeState(readEvents()); return; }
    append('phase', { name, skipped: t.skipped });
  },

  finish() {
    const args = kv(['note', 'gates', 'worktree']);
    const s = current();
    // PRELIMINARY is what a --fast run writes: it stopped before refute and
    // triage, and check.mjs refuses to call it postable.
    const verdict = parseVerdict(readIf(work('summary.md')));
    writeVerdict(s, verdict);
    const context = jsonIf(ev('pr/context.json'));
    const data = {
      ...(args.note !== undefined ? { note: relNote(args.note) } : {}),
      verdict,
      findings: countFindings(jsonIf(work('findings.json'))),
      ...(SHAPES.includes(jsonIf(work('shape.json'))?.shape) ? { shape: jsonIf(work('shape.json')).shape } : {}),
      ...(fs.existsSync(ev('git/diff.patch')) ? { size: diffStat(readIf(ev('git/diff.patch'))) } : {}),
      gates: parseGates(args.gates === '-' ? fs.readFileSync(0, 'utf8') : runCheck()),
      ...(context ? { review_state: reviewState(context, s.viewer ?? null, s.head ?? null) } : {}),
    };
    if (replayed('finish', data)) return;
    // A finish re-run after a fix carries new data and appends; the fold
    // keeps the last one. From rendered the transition is a no-op.
    const t = transition(s, 'rendered');
    if (t.skipped.length) append('skip', { skipped: t.skipped });
    append('finish', data);
    catalogNote(data.note, s, data.verdict);
    // The explain pass reads the worktree and may still be running; the join
    // (focus-map.mjs) removes it once that pass is done. --fast has neither.
    if (args.worktree !== 'keep' && s.mode === 'fast') removeRunWorktree(run);
  },

  early() {
    kv([]);
    current();
    const list = jsonIf(work('early.json'));
    append('early', { early: Array.isArray(list)
      ? list.filter((e) => e && typeof e === 'object').map(({ row, title, basis }) => ({ row, title, basis })) : [] });
  },

  output() {
    const name = rest.shift();
    kv([]);
    const spec = PHASE_OUTPUTS[name];
    if (!spec) { console.error(`state.mjs output: no output is defined for ${name}; known: ${Object.keys(PHASE_OUTPUTS).join(', ')}`); process.exit(2); }
    current();
    const { file, count } = spec;
    let text = readIf(path.join(run, file));
    if (text === null) { console.error(`state.mjs output ${name}: ${file} does not exist`); process.exit(1); }
    if (name === 'refute') text = sortRefutations(text);
    append('output', { phase: name, file, rows: count(text) });
  },

  abandon() { terminal('abandon', 'abandoned'); },
  fail() { terminal('fail', 'failed'); },

  posted() {
    const args = kv(['url', 'state']);
    if (!args.url || !args.state) { console.error('state.mjs posted: need url= and state='); process.exit(2); }
    const s = current();
    if (s.pinned) { console.error(`state.mjs posted: the run is pinned to ${s.pinned.slice(0, 12)}, an earlier head; a pinned run is never posted`); process.exit(1); }
    const data = { url: args.url, state: args.state };
    if (replayed('posted', data)) return;
    transition(s, 'posted');
    append('posted', data);
  },
};

// work/verdict.json: the verdict summary.md states, the one verdict.mjs
// computes from the classified findings, why, and a digest of the inputs it
// was computed from, so a later stage or send can tell the record is stale.
// Written on every finish, a replay included: it is derived, never edited.
function writeVerdict(s, verdict) {
  const hud = process.env.HUD_ROOT || path.join(os.homedir(), 'hud');
  const policy = parsePolicy(readIf(path.join(hud, 'review-policy.md')));
  const inputs = runInputs(run, { settlesChangesRequested: policy?.settles_overrides_changes_requested === true });
  const e = inputs.classified || s.mode === 'fast' || s.mode === 'prior-only'
    ? expectedVerdict({ ...inputs, classified: inputs.classified ?? [], mode: s.mode ?? inputs.mode })
    : { verdict: null, reasons: ['work/findings.json missing or not a JSON array; the verdict cannot be computed'] };
  const doc = { verdict, expected: e.verdict, reasons: e.reasons, inputs_digest: inputs.inputs_digest };
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.writeFileSync(work('verdict.json'), `${JSON.stringify(doc, null, 2)}\n`);
}

// Every HUD write gets an index.md line (the HUD skill's §7); a review note
// written without one is an orphan the tree's catalog never shows. One line
// per path, so a re-review of the same PR keeps the line it already has. A
// scratch-path note, or a tree with no index.md, is left alone.
function catalogNote(note, s, verdict) {
  if (typeof note !== 'string' || note === '' || path.isAbsolute(note) || s.pinned) return;
  const hud = process.env.HUD_ROOT || path.join(os.homedir(), 'hud');
  const index = path.join(hud, 'index.md');
  const text = readIf(index);
  if (text === null || text.includes(`](${note})`)) return;
  const title = `${s.pr ? `PR ${s.pr}` : 'Review'}${s.title ? ` — ${s.title}` : ''}`.replace(/[[\]]/g, '');
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(index, `${sep}- [${title}](${note}) — pr review${verdict ? `: ${verdict}` : ''}\n`);
}

// The HUD links a note by its path under HUD_ROOT and refuses an absolute
// one; an absolute path under the HUD tree is relativised, anything else is
// kept as given so a scratch-path run still records where its note went.
function relNote(p) {
  if (!path.isAbsolute(p)) return p;
  const hud = process.env.HUD_ROOT || path.join(os.homedir(), 'hud');
  const rel = path.relative(hud, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
}

function countFindings(findings) {
  const c = { blocking: 0, non_blocking: 0, question: 0, observation: 0 };
  if (!Array.isArray(findings)) return c;
  const key = { Blocking: 'blocking', 'Non-blocking': 'non_blocking', Question: 'question', Observation: 'observation' };
  for (const f of findings) if (key[f?.tag]) c[key[f.tag]]++;
  return c;
}

// check.mjs prints one line per gate: `<gate>: <detail> — ok` on a pass and
// `<gate>: <reason>` on a failure. A gate that printed nothing stays null.
// `outputs` is printed only for a run with events.jsonl, so it is a key only
// when check.mjs printed it.
function parseGates(text) {
  const g = { ledger: null, triage: null, blocking: null };
  // Every gate check.mjs prints, not a fixed list: a gate recorded nowhere
  // fails silently, and a run that fails one reads as clean in the HUD.
  // `fast:` and `pinned:` describe the run, not a gate.
  for (const line of String(text).split('\n')) {
    const m = line.match(/^([a-z][a-z-]*):\s*(.*)$/);
    if (!m || m[1] === 'fast' || m[1] === 'pinned') continue;
    // A waiver notice is informational; only the gate summary decides pass.
    if (m[1] === 'rules' && /^row \d+ violates .+, waived by the operator: .+/.test(m[2])) continue;
    const ok = /— ok\s*$/.test(m[2]);
    // Several lines may name one gate (gate 3 reports per finding); one
    // failure makes the gate fail.
    g[m[1]] = ok && g[m[1]] !== 'fail' ? 'ok' : 'fail';
  }
  return g;
}

// Who is running this review, so a reader can tell a live run from a dead
// one. Claude Code exports the session id and its own pid to every Bash call
// and keeps the transcript at ~/.claude/projects/<project slug>/<id>.jsonl.
// The slug is of the session's project directory, which the shell's cwd need
// not be after a cd, so the transcript is found by its name; none found is
// null, and a reader then judges by the pid alone.
function owner() {
  const session_id = process.env.CLAUDE_CODE_SESSION_ID;
  const pid = Number(process.env.CLAUDE_PID);
  if (!session_id || !Number.isInteger(pid) || pid <= 0) return null;
  const projects = path.join(os.homedir(), '.claude', 'projects');
  let transcript_path = null;
  try {
    for (const d of fs.readdirSync(projects)) {
      const p = path.join(projects, d, `${session_id}.jsonl`);
      if (fs.existsSync(p)) { transcript_path = p; break; }
    }
  } catch { /* no transcript tree: judged by pid alone */ }
  return { session_id, pid, transcript_path };
}

// The operator's login; null when gh is absent or not logged in, which makes
// authorship and the awaiting counts unknowable rather than wrong.
function ghViewer() {
  const r = spawnSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8' });
  const login = (r.stdout ?? '').trim();
  return r.status === 0 && login ? login : null;
}

// A reviewer is a bot by what it is, not what it is called: pr-context.sh's
// `is_bot` covers GitHub's Bot type and a named list, but an app-installed
// reviewer posts as an ordinary User whose login only carries the install
// suffix (`-app`), so the flag alone misses it. The pattern is the second net.

// Who has said what, and who the open threads wait on. Reads pr-context.sh's
// shape: reviews.items[{kind: review|comment, author, is_bot, state, at}],
// threads.items[{state: resolved|unresolved, participants, comments[{author, at}]}].
function reviewState(context, viewer, head) {
  const author = context.pr?.author ?? null;
  const reviews = Array.isArray(context.reviews?.items) ? context.reviews.items : [];
  const threads = Array.isArray(context.threads?.items) ? context.threads.items : [];
  const threadsKnown = ['ok', 'empty'].includes(context.threads?.status);
  const byAt = (a, b) => String(a.at ?? '').localeCompare(String(b.at ?? ''));
  // latest item per login, in the order each login first appears
  const latest = (items) => {
    const m = new Map();
    for (const it of [...items].sort(byAt)) m.set(it.author, it);
    return [...m.values()];
  };
  const submitted = reviews.filter((r) => r.kind === 'review');
  const mineLatest = viewer ? latest(submitted.filter((r) => r.author === viewer))[0] : undefined;
  const humans = latest(submitted.filter((r) => !isBot(r) && r.author !== viewer))
    .map((r) => ({ login: r.author, state: r.state ?? null, at: r.at ?? null }));
  const bots = latest(reviews.filter(isBot)).map((r) => ({
    login: r.author,
    state: r.state ?? null,
    // a bot's findings are the inline threads it opened; unknown when the
    // thread query did not run
    findings: threadsKnown ? threads.filter((t) => t.comments?.[0]?.author === r.author).length : null,
    at: r.at ?? null,
  }));
  const t = { total: threads.length, unresolved: 0, awaiting_me: 0, awaiting_author: 0 };
  for (const th of threads) {
    if (th.state !== 'unresolved') continue;
    t.unresolved++;
    if (!viewer) continue; // cannot tell whose turn it is
    const last = th.comments?.at(-1)?.author;
    const participated = (th.participants ?? []).includes(viewer);
    if (participated && last !== viewer) t.awaiting_me++;
    else if (last === viewer || (last !== undefined && last !== author)) t.awaiting_author++;
  }
  return {
    authorship: viewer && author ? (viewer === author ? 'own' : 'peer') : null,
    mine: {
      state: mineLatest?.state ?? null,
      at: mineLatest?.at ?? null,
      head_matches: mineLatest?.commit && head ? mineLatest.commit === head : null,
    },
    humans,
    bots,
    threads: t,
  };
}

function runCheck() {
  const check = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check.mjs');
  const r = spawnSync(process.execPath, [check, run], { encoding: 'utf8' });
  return r.stdout ?? '';
}

if (!ops[op]) usage();
ops[op]();
console.log(statePath);
