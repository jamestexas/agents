#!/usr/bin/env node
// check.mjs <run-dir> — the arithmetic gates from the spec. Exit 0 means
// the artifact may be posted. Every failure names the row or finding, so a
// reader can fix the one thing instead of re-running the review. Each gate
// reports on its own, so one failure does not hide what the others found.
//
//   1. ledger:   footer "Questions asked: N." == table rows; no empty
//                Decision; not every row Unresolved (that settles nothing);
//                when <run>/operator.md holds input, >=1 row starts (operator)
//   2. triage:   header "N candidates in, N dispositions out" == rows of the
//                table under that header (other tables in the file are ignored)
//   3. blocking: every [Blocking] finding cites >=1 RAN/READ claim, 0 ASSUMED,
//                no claim id missing from claims.jsonl, and >=1 ledger row that
//                exists and is not Unresolved (an unresolved row demotes the
//                finding to a Question)
//                A Blocking finding also may not rest on a `kind: behavior`
//                claim that was read rather than run, unless the claim says
//                why it is `unobservable` here
//   3b. audience: from postable.mjs — no Blocking finding is reviewer-only,
//                and the verdict line does not turn on a ledger row that only
//                reviewer-only or already-raised findings rest on
//   3e. verdict: summary.md's verdict (verdict.mjs's one parser) is the one
//                verdict.mjs computes from the classified findings: posted
//                Blocking -> REQUEST_CHANGES; else an open already-raised
//                blocker -> COMMENT naming its row or thread; else a posted
//                Question with could_block -> COMMENT; else an unsettled
//                standing objection -> COMMENT; else APPROVE
//   3c. unverified: every ledger row resting on a `kind: behavior` claim that
//                was not run here (read, or `unavailable`: a tool or service
//                this machine lacks) is named as `row N` under **Unverified**
//                in summary.md, so a summary never presents it as checked
//   3d. rules:   only when a ledger row asks about a rule file (`(rule <path>)`)
//                — each such row is settled violates, complies or unclear; an
//                APPROVE may not stand over a violation without a Blocking
//                finding citing it or an operator waiver (<run>/waivers.json),
//                or, for one settled `violates (reaches: author)`, a finding
//                of any tag citing it; an unclear row is named under
//                **Unverified**
//   4. outputs:  only for a run with events.jsonl — every phase the run
//                entered recorded an output (state.mjs output) or was skipped
//   5. observe:  only for a run whose claims use observations — every RAN
//                claim citing work/observe/ has its recording (observe.sh),
//                and every RAN behavior claim cites a recording or a probe
//   6. taxonomy: only when a finding carries a dimension or triage wrote
//                dimensions.json or shape.json — each value is from its
//                closed set (taxonomy.mjs), every dimension is swept once
//                with an evidence line, and none a finding carries is CLEAR
//
// A last line, `fast: PRELIMINARY — not postable`, is printed and the exit
// is 1 whenever state.json says mode "fast" or summary.md's verdict is
// PRELIMINARY, even if the gates pass: a --fast run stopped before
// refute and triage, so its candidates are unrefuted and nothing in it may
// reach a PR. Likewise `pinned: <sha> — a replay at an earlier head, not
// postable` whenever state.json has `pinned` (a --at run).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitCells } from './cells.mjs';
import { fold } from './runstate.mjs';
import { classifyRun, counts, openBlockers } from './postable.mjs';
import { DIMENSIONS, SHAPES, SWEEP_RESULTS } from './taxonomy.mjs';
import { REVIEW_GATED as DEFAULT_REVIEW_GATED } from './freshness.mjs';
import { checkVerdict, parseVerdict, runInputs, verdictLine as lineOfVerdict } from './verdict.mjs';
import { parsePolicy } from './post.mjs';

const REVIEW_GATED = process.env.FRESHNESS_REVIEW_GATED ? new RegExp(process.env.FRESHNESS_REVIEW_GATED, 'i') : DEFAULT_REVIEW_GATED;

// The posting policy post.mjs reads; only its
// settles_overrides_changes_requested matters here, for the verdict gate.
const policyPath = () => path.join(process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), 'review-policy.md');

const OUTPUT_PHASES = ['questions', 'settle', 'refute', 'triage', 'teach'];

const run = process.argv[2];
if (!run) { console.error('usage: check.mjs <run-dir>'); process.exit(2); }
const work = (f) => path.join(run, 'work', f);
const read = (f) => fs.existsSync(work(f)) ? fs.readFileSync(work(f), 'utf8') : null;
const tryJSON = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

const cells = splitCells; // `\|` inside a cell is a pipe, not a column break
// The `#` cell is meant to be a bare integer. Writers sometimes decorate it
// (`row 3`, `#3`, `**3**`, `3.`); those still name a row unambiguously, so
// they count, as the number they carry. Anything else in that cell is not a
// numbered row.
const NUM_CELL = /^\*{0,2}(?:row\s*|#)?(\d+)\.?\*{0,2}$/i;
const rowNumber = (cell) => { const m = String(cell ?? '').trim().match(NUM_CELL); return m ? Number(m[1]) : NaN; };
const isRow = (l) => l.startsWith('|') && !Number.isNaN(rowNumber(cells(l)[0]));
// Rows come back with their first cell normalized to the bare number.
const numbered = (l) => { const c = cells(l); c[0] = String(rowNumber(c[0])); return c; };
// Every numbered table row in a document.
const tableRows = (md) => md.split('\n').filter(isRow).map(numbered);
const isSeparator = (l) => /^\|[\s:|-]+\|?\s*$/.test(l);
// Numbered rows of the first table after the line matching `header`: skip to
// the first `|` line, then stop at the first line that is not part of it.
// `stray` collects body rows (past the header row and separator) whose `#`
// cell is not a number, so the gate can name them instead of silently
// counting short.
const tableAfter = (md, header) => {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => header.test(l));
  const rows = []; const stray = [];
  if (start === -1) return { rows, stray };
  let seen = 0;
  for (const l of lines.slice(start + 1)) {
    const isTableLine = l.startsWith('|');
    if (seen && !isTableLine) break;
    if (!isTableLine) continue;
    seen++;
    if (isRow(l)) rows.push(numbered(l));
    else if (seen > 1 && !isSeparator(l)) stray.push(cells(l)[0]);
  }
  return { rows, stray };
};
// Leading "Unresolved", optionally bold; a decided cell may mention the word.
const isUnresolved = (cell) => /^\*{0,2}unresolved\b/i.test(cell);

const results = [];
const gate = (name, body) => {
  let ok = true;
  const fail = (m) => { ok = false; console.log(`${name}: ${m}`); };
  const pass = (m) => console.log(`${name}: ${m} — ok`);
  body(fail, pass);
  results.push(ok);
  return ok;
};

// Parsed once; gate 1 judges it, gate 3 checks finding rows against it.
// null = no usable table (file missing or no numbered rows).
const ledgerText = read('ledger.md');
const ledgerRows = ledgerText === null ? null : tableRows(ledgerText);
const ledger = ledgerRows && ledgerRows.length ? ledgerRows : null;

gate('ledger', (fail, pass) => {
  if (ledgerText === null) return fail('work/ledger.md missing');
  const rows = ledgerRows;
  const footer = ledgerText.match(/Questions asked:\s*(\d+)\./);
  if (!footer) return fail('footer "Questions asked: N." missing');
  const asked = Number(footer[1]);
  if (asked !== rows.length) return fail(`footer says ${asked} asked, table has ${rows.length} rows`);
  if (rows.length === 0) return fail('table has no rows');
  const empty = rows.filter((r) => !r[3]);
  if (empty.length) return fail(`row ${empty.map((r) => r[0]).join(', ')} has no decision`);
  const unresolved = rows.filter((r) => isUnresolved(r[3]));
  if (unresolved.length === rows.length) return fail(`all ${rows.length} rows unresolved — nothing settled, not postable`);
  // The operator's input for this PR (operator.mjs's output); when it holds
  // anything, the questions phase must have turned some of it into rows.
  const opPath = path.join(run, 'operator.md');
  const opText = fs.existsSync(opPath) ? fs.readFileSync(opPath, 'utf8').trim() : '';
  const opRows = rows.filter((r) => /^\(operator\)/i.test(r[1] ?? ''));
  if (opText && opText !== '(none)' && opRows.length === 0) return fail('operator.md has input but no ledger row starts with (operator)');
  pass(`${asked} asked, ${rows.length} decided+unresolved${opRows.length ? `, ${opRows.length} from the operator` : ''}`);
});

gate('triage', (fail, pass) => {
  const triage = read('triage.md');
  if (triage === null) return fail('work/triage.md missing');
  const header = /(\d+) candidates in, (\d+) dispositions out/;
  const m = triage.match(header);
  if (!m) return fail('header "N candidates in, N dispositions out" missing');
  const { rows, stray } = tableAfter(triage, header);
  if (stray.length) return fail(`table row(s) ${stray.map((c) => JSON.stringify(c)).join(', ')} have no number in the # cell; # is the candidate's position, a bare integer (1, 2, ...)`);
  if (Number(m[1]) !== rows.length || Number(m[2]) !== rows.length) return fail(`header says ${m[1]} in / ${m[2]} out, table has ${rows.length} rows`);
  pass(`${m[1]} in, ${rows.length} out`);
});

gate('blocking', (fail, pass) => {
  const claimsRaw = read('claims.jsonl');
  const findingsRaw = read('findings.json');
  if (claimsRaw === null || findingsRaw === null) return fail('work/claims.jsonl or work/findings.json missing');
  const claims = new Map();
  const claimLines = claimsRaw.split('\n');
  for (let i = 0; i < claimLines.length; i++) {
    if (!claimLines[i].trim()) continue;
    const c = tryJSON(claimLines[i]);
    if (c === undefined) return fail(`work/claims.jsonl line ${i + 1} is not JSON`);
    claims.set(c.id, c);
  }
  const findings = tryJSON(findingsRaw);
  if (findings === undefined) return fail('work/findings.json is not JSON');
  if (!Array.isArray(findings)) return fail('work/findings.json is not a JSON array');
  const blocking = findings.filter((f) => f.tag === 'Blocking');
  let bad = false;
  if (blocking.length && ledger === null) { bad = true; fail('ledger unavailable for row check'); }
  for (const f of blocking) {
    const rows = f.rows || [];
    if (!rows.length) { bad = true; fail(`"${f.title}" cites no ledger row`); }
    else if (ledger !== null) {
      const byId = new Map(ledger.map((r) => [Number(r[0]), r]));
      const unknown = rows.filter((n) => !byId.has(Number(n)));
      const unresolved = rows.filter((n) => byId.has(Number(n)) && isUnresolved(byId.get(Number(n))[3]));
      if (unknown.length) { bad = true; fail(`"${f.title}" cites unknown ledger row ${unknown.join(', ')}`); }
      if (unresolved.length) { bad = true; fail(`"${f.title}" rests on unresolved ledger row ${unresolved.join(', ')}`); }
    }
    const ids = f.claims || [];
    const unknownClaims = ids.filter((id) => !claims.has(id));
    const cs = ids.filter((id) => claims.has(id)).map((id) => claims.get(id));
    const assumed = cs.filter((c) => c.class === 'ASSUMED');
    const backed = cs.some((c) => c.class === 'RAN' || c.class === 'READ');
    // What code does when it runs is observable at the commit, so reading it
    // is inference: two readers can read the same code two ways.
    const inferred = cs.filter((c) => c.kind === 'behavior' && c.class !== 'RAN' && !c.unobservable);
    if (unknownClaims.length) { bad = true; fail(`"${f.title}" cites unknown claim ${unknownClaims.join(', ')}`); }
    if (assumed.length) { bad = true; fail(`"${f.title}" rests on ASSUMED claim ${assumed.map((c) => c.id).join(', ')}`); }
    else if (!backed) { bad = true; fail(`"${f.title}" cites no RAN/READ claim`); }
    if (inferred.length) { bad = true; fail(`"${f.title}" rests on behavior claim ${inferred.map((c) => c.id).join(', ')} read, not run (observe it, or say why it is unobservable)`); }
  }
  if (!bad) pass(`${blocking.length} finding(s), evidence-backed`);
});

// 3c. unverified: a behavior claim that was not run is a gap in what the
// review knows, whatever the reason. `unobservable` covers what no run could
// show (it needs prod, or data that is not in the repo); a tool or service
// missing on this machine is `unavailable` instead, and an `unobservable`
// that only says the machine lacked something counts as `unavailable` too.
// Every ledger row resting on such a claim, with no RAN behavior claim
// beside it, must be listed as `row N` under **Unverified** in summary.md:
// the summary may not present it among the things that checked out.
const NOT_HERE = /\b(no|missing|not installed|unavailable|not available|isn't available|skipp(ed|ing))\b/i;
const notRunHere = (c) => c.kind === 'behavior' && c.class !== 'RAN' && (Boolean(c.unavailable) || !c.unobservable || NOT_HERE.test(String(c.unobservable)));
{
  const raw = read('claims.jsonl');
  const claimsList = raw === null ? [] : raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const byRow = new Map();
  for (const c of claimsList.filter((c) => c.kind === 'behavior')) {
    const n = Number(c.row);
    if (!Number.isInteger(n)) continue;
    if (!byRow.has(n)) byRow.set(n, []);
    byRow.get(n).push(c);
  }
  const gaps = [...byRow.entries()].filter(([, cs]) => !cs.some((c) => c.class === 'RAN') && cs.some(notRunHere)).map(([n]) => n).sort((a, b) => a - b);
  if (gaps.length) {
    gate('unverified', (fail, pass) => {
      const summary = read('summary.md') ?? '';
      const section = summary.split(/\*\*Unverified\*\*/)[1]?.split(/\n\*\*[A-Z][^*]*\*\*/)[0] ?? null;
      if (section === null) return fail(`summary.md has no **Unverified** section, but row${gaps.length > 1 ? 's' : ''} ${gaps.join(', ')} rest${gaps.length > 1 ? '' : 's'} on behavior not run here`);
      const named = new Set([...section.matchAll(/\brows?\s+([\d,\s and]+)/gi)].flatMap((m) => m[1].match(/\d+/g) ?? []).map(Number));
      const missing = gaps.filter((n) => !named.has(n));
      if (missing.length) return fail(`**Unverified** does not name row ${missing.join(', ')}, which rest${missing.length > 1 ? '' : 's'} on behavior not run here`);
      pass(`${gaps.length} row(s) listed as unverified`);
    });
  }
}

// 3b. audience: findings held back from the post (reviewer-only, or already
// raised in an existing thread; postable.mjs decides which) never decide the
// verdict. A Blocking finding is never reviewer-only, and the verdict line may
// not turn on a ledger row that only held-back findings rest on. The one
// exception is an already-raised Blocking finding whose thread is still open:
// it is a blocker the PR still carries, so the verdict may not be APPROVE, and
// it may name that finding's row.
// Silent when nothing is held back, so a run without such findings reads as
// it always did.
// The ledger rows a verdict line names: each "row N", and each number chained
// to one by a comma, slash, "and" or "or" ("rows 1, 3 and 4", "row 1 / row 14").
// Digits elsewhere on the line, in a sha or a check name, are not rows.
function verdictRows(line) {
  const out = [];
  for (const m of String(line).matchAll(/\brows?\s+(\d+(?:\s*(?:,|\/|&|\band\b|\bor\b)\s*(?:rows?\s+)?\d+)*)\b/gi)) {
    for (const d of m[1].matchAll(/\d+/g)) out.push(Number(d[0]));
  }
  return out;
}

const classified = classifyRun(run);
if (classified?.some((f) => f.disposition !== 'post')) {
  gate('audience', (fail, pass) => {
    let bad = false;
    for (const f of classified) {
      if (f.tag === 'Blocking' && f.disposition === 'reviewer') { bad = true; fail(`"${f.title}" is Blocking but reviewer-only; a finding that blocks is the author's to hear`); }
    }
    const summary = read('summary.md');
    const verdictLine = lineOfVerdict(summary) ?? '';
    const open = openBlockers(classified);
    if (parseVerdict(summary) === 'APPROVE') {
      for (const f of open) { bad = true; fail(`the verdict approves over "${f.title}", a Blocking finding still open in ${f.raised?.url ?? 'an existing thread'}; cap it at COMMENT and point at the thread`); }
    }
    const named = verdictRows(verdictLine);
    for (const n of named) {
      const resting = classified.filter((f) => (f.rows || []).map(Number).includes(n));
      if (resting.some((f) => open.includes(f))) continue;
      if (resting.length && resting.every((f) => f.disposition !== 'post')) { bad = true; fail(`the verdict turns on ledger row ${n}, which only reviewer-only or already-raised findings rest on`); }
    }
    if (!bad) pass(counts(classified));
  });
}

// 3e. verdict: summary.md states the verdict verdict.mjs computes from the
// classified findings (and the standing objections post.md does not settle):
// a posted Blocking finding is REQUEST_CHANGES, an open already-raised
// blocker COMMENT that references it, a posted Question with could_block
// COMMENT, otherwise APPROVE. The model judges the findings; it does not
// choose the verdict they add up to. Silent for a --fast run (the fast line
// below says it is not postable) and a prior-only run (its own gate decides).
{
  const runState = tryJSON(fs.existsSync(path.join(run, 'state.json')) ? fs.readFileSync(path.join(run, 'state.json'), 'utf8') : '') ?? {};
  const summary = read('summary.md');
  const fast = runState.mode === 'fast' || parseVerdict(summary) === 'PRELIMINARY';
  if (!fast && runState.mode !== 'prior-only') {
    gate('verdict', (fail, pass) => {
      const policy = parsePolicy(fs.existsSync(policyPath()) ? fs.readFileSync(policyPath(), 'utf8') : null);
      const inputs = runInputs(run, { settlesChangesRequested: policy?.settles_overrides_changes_requested === true });
      if (!inputs.classified) return fail('work/findings.json missing or not a JSON array; the verdict cannot be computed');
      const r = checkVerdict({ summary, ...inputs });
      if (summary === null) return fail(`work/summary.md missing; expected ${r.expected.verdict}: ${r.expected.reasons.join('; ')}`);
      for (const p of r.problems) fail(p);
      if (r.ok) pass(`${r.actual}, as the findings give`);
    });
  }
}

// 3d. rules: a ledger row about a repo rule file (its Question starts
// `(rule <path>[:line])`, rules.json's copy) is settled **violates**,
// **complies** or **unclear** (Unresolved counts as unclear). The verdict
// stays the run's own, but it may not approve over a recorded violation
// unless a Blocking finding rests on that row or names the rule, or the
// operator waived it in <run>/waivers.json ([{rule, reason}]). An unclear
// row is a gap, so **Unverified** must name it. Silent when no row asks
// about a rule.
//
// A violation carries who it can reach, right after the word:
// `violates (reaches: others)` (customers, on-call, other teams, a deploy or
// rollback someone else runs, a shared environment) or `violates (reaches:
// author)` (description wording, comment style, local hygiene, process).
// One that stays with the author still has to be raised, but a Non-blocking
// finding citing it is enough. A row with no audience counts as others, so
// an older run, or a pass that forgot the field, stays as strict as before.
const RULE_Q = /^\*{0,2}\(rule\s+`?(?:rules\/)?([^`)\s:]+)(?::\d+)?`?\)/i;
const RULE_D = /^\*{0,2}(violates|complies|unclear|unresolved)\b/i;
const RULE_REACH = /^\*{0,2}violates\*{0,2}\s*\(\s*reaches:\s*(author|others)\s*\)/i;
const ruleRows = (ledger ?? []).map((r) => ({ n: Number(r[0]), rule: (r[1] ?? '').match(RULE_Q)?.[1], decision: r[3] ?? '' })).filter((r) => r.rule);
const reachOf = (decision) => decision.trim().match(RULE_REACH)?.[1].toLowerCase() ?? 'others';
if (ruleRows.length) {
  gate('rules', (fail, pass) => {
    let bad = false;
    const kinds = { violates: [], complies: [], unclear: [] };
    for (const r of ruleRows) {
      const k = r.decision.trim().match(RULE_D)?.[1].toLowerCase();
      if (!k) { bad = true; fail(`row ${r.n} asks about ${r.rule} but its decision does not start with violates, complies or unclear`); continue; }
      kinds[k === 'unresolved' ? 'unclear' : k].push(r);
    }
    const summary = read('summary.md') ?? '';
    if (parseVerdict(summary) === 'APPROVE' && kinds.violates.length) {
      const findings = tryJSON(read('findings.json') ?? '[]');
      const all = Array.isArray(findings) ? findings : [];
      const citing = (f, r) => (f.rows || []).map(Number).includes(r.n) || [f.title, f.file_line, f.blast].some((s) => String(s ?? '').includes(r.rule));
      const wPath = path.join(run, 'waivers.json');
      const waivers = fs.existsSync(wPath) ? tryJSON(fs.readFileSync(wPath, 'utf8')) : [];
      if (!Array.isArray(waivers)) { bad = true; fail('waivers.json is not a JSON array of {rule, reason}'); }
      for (const r of kinds.violates) {
        const toAuthor = reachOf(r.decision) === 'author';
        if (all.some((f) => (toAuthor || f.tag === 'Blocking') && citing(f, r))) continue;
        const w = Array.isArray(waivers) ? waivers.find((x) => String(x?.rule ?? '').replace(/^rules\//, '') === r.rule) : null;
        if (w && String(w.reason ?? '').trim()) { console.log(`rules: row ${r.n} violates ${r.rule}, waived by the operator: ${String(w.reason).trim()}`); continue; }
        bad = true;
        if (w) fail(`waivers.json entry for ${r.rule} gives no reason`);
        else if (toAuthor) fail(`row ${r.n} settles that the change violates ${r.rule} (reaching the author only), but no finding cites it and no operator waiver in waivers.json covers it; raise it, Non-blocking is enough`);
        else fail(`row ${r.n} settles that the change violates ${r.rule}, but the verdict approves with no Blocking finding citing it and no operator waiver in waivers.json`);
      }
    }
    if (kinds.unclear.length) {
      const section = summary.split(/\*\*Unverified\*\*/)[1]?.split(/\n\*\*[A-Z][^*]*\*\*/)[0] ?? '';
      const named = new Set([...section.matchAll(/\brows?\s+([\d,\s and]+)/gi)].flatMap((m) => m[1].match(/\d+/g) ?? []).map(Number));
      for (const r of kinds.unclear.filter((r) => !named.has(r.n))) { bad = true; fail(`row ${r.n} (${r.rule}) is unclear but **Unverified** does not name it`); }
    }
    if (!bad) pass(`${ruleRows.length} rule row(s): ${kinds.violates.length} violates, ${kinds.complies.length} complies, ${kinds.unclear.length} unclear`);
  });
}

// 4. outputs: every phase the run entered left its output, or was recorded
// as skipped. Only for a run with events.jsonl; an older run has no record
// of outputs to check.
const eventsPath = path.join(run, 'events.jsonl');
if (fs.existsSync(eventsPath)) {
  gate('outputs', (fail, pass) => {
    let events;
    try { events = fs.readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
    catch { return fail('events.jsonl is not JSON lines'); }
    const s = fold(events);
    const skipped = new Set((s.skipped ?? []).map((x) => x.phase));
    const ran = OUTPUT_PHASES.filter((p) => s.phases[p]);
    const missing = ran.filter((p) => !s.outputs?.[p] && !skipped.has(p));
    for (const p of missing) fail(`${p} has no output and was not skipped`);
    if (!missing.length) pass(`${ran.length} phase(s) with output, ${skipped.size} skipped`);
  });
}

// 5. observe: a RAN claim is only as good as the recording behind it. Only
// for a run whose claims use observations, so a run that predates them reads
// the same as before.
const allClaims = (read('claims.jsonl') ?? '').split('\n').filter((l) => l.trim()).map(tryJSON).filter(Boolean);
// A claim may rest on several recordings: `source` is a path, a JSON array
// of paths, or one string listing several (comma-, semicolon- or
// space-separated). Every work/observe/ path named in it is checked.
const sourceText = (c) => (Array.isArray(c.source) ? c.source : [c.source]).filter((x) => typeof x === 'string').join(' ');
const recordings = (c) => [...new Set(sourceText(c).match(/work\/observe\/[A-Za-z0-9._-]+\.json/g) ?? [])];
const observes = (c) => recordings(c).length > 0;
if (allClaims.some((c) => observes(c) || c.kind)) {
  gate('observe', (fail, pass) => {
    let bad = false; let recorded = 0;
    for (const c of allClaims) {
      if (c.class !== 'RAN') continue;
      if (observes(c)) {
        for (const src of recordings(c)) {
          const rec = tryJSON(fs.existsSync(path.join(run, src)) ? fs.readFileSync(path.join(run, src), 'utf8') : 'null');
          if (!rec || typeof rec.exit !== 'number') { bad = true; fail(`claim ${c.id} cites ${src}, which is not an observe.sh recording`); }
          else recorded++;
        }
      } else if (c.kind === 'behavior' && !sourceText(c).includes('probes/')) {
        bad = true; fail(`claim ${c.id} is a RAN behavior claim with no recording or probe behind it (source: ${sourceText(c) || 'none'})`);
      }
    }
    if (!bad) pass(`${recorded} recording(s) behind RAN claims`);
  });
}

// taxonomy: the closed-set fields a reader switches on hold a value from
// their set. Absent is unknown and passes; a misspelled value would read as
// a category nobody handles. dimensions.json, when written, names each
// dimension once, and a dimension a finding carries is not swept CLEAR or N/A.
{
  const findingsList = tryJSON(read('findings.json') ?? 'null');
  const dims = tryJSON(read('dimensions.json') ?? 'null');
  const shape = tryJSON(read('shape.json') ?? 'null');
  const tagged = Array.isArray(findingsList) ? findingsList.filter((f) => f?.dimension !== undefined) : [];
  if (tagged.length || dims != null || shape != null) {
    gate('taxonomy', (fail, pass) => {
      let bad = false;
      for (const f of tagged) if (!DIMENSIONS.includes(f.dimension)) { bad = true; fail(`"${f.title}" has dimension "${f.dimension}", not one of ${DIMENSIONS.join(', ')}`); }
      if (shape != null && !SHAPES.includes(shape.shape)) { bad = true; fail(`shape.json has shape "${shape?.shape}", not one of ${SHAPES.join(', ')}`); }
      if (dims != null) {
        if (!Array.isArray(dims)) { bad = true; fail('dimensions.json is not an array'); }
        else {
          const seen = dims.map((d) => d?.dimension);
          const missing = DIMENSIONS.filter((d) => !seen.includes(d));
          const extra = seen.filter((d, i) => !DIMENSIONS.includes(d) || seen.indexOf(d) !== i);
          if (missing.length) { bad = true; fail(`dimensions.json does not sweep ${missing.join(', ')}`); }
          if (extra.length) { bad = true; fail(`dimensions.json has unknown or repeated ${extra.join(', ')}`); }
          for (const d of dims) {
            if (!SWEEP_RESULTS.includes(d?.result)) { bad = true; fail(`dimensions.json ${d?.dimension}: result "${d?.result}" is not one of ${SWEEP_RESULTS.join(', ')}`); }
            else if (!String(d.evidence ?? '').trim()) { bad = true; fail(`dimensions.json ${d.dimension}: ${d.result} with no evidence line`); }
            if ((d?.result === 'CLEAR' || d?.result === 'N/A') && tagged.some((f) => f.dimension === d.dimension)) { bad = true; fail(`dimensions.json calls ${d.dimension} ${d.result}, but a finding carries it`); }
          }
        }
      }
      if (!bad) pass(`${tagged.length} finding dimension(s)${dims != null ? ', 8 dimensions swept' : ''}${shape != null ? `, shape ${shape.shape}` : ''}`);
    });
  }
}

// prior-only: a narrow re-review that asks only whether the earlier
// blockers hold. It may approve only when every earlier Blocking finding is
// fixed: an "answered" blocker means the author disagreed, which is the
// operator's call, and "open" means it still blocks. Every earlier blocker
// must have a row in summary.md's "Since the last review" table
// (| finding | tag | status | settled by |), so none is dropped silently.
const priorState = tryJSON(fs.existsSync(path.join(run, 'state.json')) ? fs.readFileSync(path.join(run, 'state.json'), 'utf8') : '') ?? {};
if (priorState.mode === 'prior-only') {
  gate('prior-only', (fail, pass) => {
    const priorFindings = tryJSON(fs.existsSync(path.join(run, 'evidence', 'prior', 'findings.json')) ? fs.readFileSync(path.join(run, 'evidence', 'prior', 'findings.json'), 'utf8') : '') ?? [];
    const blockers = priorFindings.filter((f) => f.tag === 'Blocking');
    const text = read('summary.md') ?? '';
    const at = text.search(/since the last review/i);
    const rows = at < 0 ? [] : text.slice(at).split('\n').slice(1)
      .filter((l) => /^\s*\|/.test(l) && !/^\s*\|\s*-/.test(l))
      .map((l) => cells(l)).filter((c) => c.length >= 3 && !/^finding$/i.test(c[0].trim()));
    const approving = parseVerdict(text) === 'APPROVE';
    let bad = false;
    for (const b of blockers) {
      const title = String(b.title ?? '').split('\n')[0];
      const row = rows.find((c) => c[0].includes(title) || title.includes(c[0].trim()));
      if (!row) { bad = true; fail(`"${title}" (${b.file_line ?? '?'}) has no row in the Since the last review table`); continue; }
      const status = (row[2] ?? '').trim().toLowerCase().match(/\b(fixed|answered|open)\b/)?.[1] ?? 'unstated';
      if (approving && status !== 'fixed') { bad = true; fail(`"${title}" is ${status}; a prior-only run approves only when every earlier blocker is fixed, so the verdict is COMMENT`); }
    }
    if (!bad) pass(`${blockers.length} Blocking finding(s) ${approving ? 'fixed' : 'listed'}`);
  });
}

// 7. checks: only when the run read the PR's checks. Checks never decide the
// verdict: the verdict is the code's, and post.mjs caps an approval over a
// failing check mechanically, with freshness's rule for which checks count. So
// the verdict line may name no check at all, and a body that does not approve
// may not cite a check that only waits on a review (a codeowners or approval
// gate, which turns green when the approval lands): holding an approval over
// one is circular.
const probeChecks = (() => {
  for (const name of ['core/pr-checks', 'core/pr-checks-rest']) {
    const p = path.join(run, 'evidence', 'probes', `${name}.out`);
    if (!fs.existsSync(p)) continue;
    const v = tryJSON(fs.readFileSync(p, 'utf8'));
    // `gh pr checks --json` and rest-fallback give a list of checks; the
    // pinned probe gives REST pages of {check_runs}.
    const list = Array.isArray(v) ? v.flatMap((x) => (Array.isArray(x?.check_runs) ? x.check_runs : [x])) : [];
    const names = list.map((c) => String(c?.name ?? c?.context ?? '')).filter(Boolean);
    if (names.length) return [...new Set(names)];
  }
  return null;
})();
if (probeChecks) {
  gate('checks', (fail, pass) => {
    const summary = read('summary.md') ?? '';
    const verdictLine = lineOfVerdict(summary) ?? '';
    const named = probeChecks.filter((n) => verdictLine.includes(n));
    for (const n of named) fail(`the verdict line names ${n}; checks never decide the verdict (post.mjs caps an approval over a failing check), so decide it on the code; list checks under **Checks**`);
    const verdict = parseVerdict(summary);
    const post = read('post.md');
    if (post !== null && verdict && verdict !== 'APPROVE') {
      for (const n of probeChecks.filter((c) => REVIEW_GATED.test(c) && post.includes(c))) fail(`post.md cites ${n}, which waits on a review and turns green when the approval lands; it never holds an approval`);
    }
    pass(`${probeChecks.length} check(s) read, none deciding the verdict`);
  });
}

// Not a gate on the artifact's arithmetic but on what kind of run produced
// it; reported last so the three gate lines keep their positions.
const stateText = fs.existsSync(path.join(run, 'state.json')) ? fs.readFileSync(path.join(run, 'state.json'), 'utf8') : null;
const stateMode = stateText === null ? undefined : tryJSON(stateText)?.mode;
const summaryVerdict = parseVerdict(read('summary.md'));
if (stateMode === 'fast' || summaryVerdict === 'PRELIMINARY') {
  console.log('fast: PRELIMINARY — not postable');
  results.push(false);
}
// A run pinned to an earlier head (--at) reviewed a commit the PR has moved
// past; it exists to be scored, never to reach the PR.
const statePinned = stateText === null ? undefined : tryJSON(stateText)?.pinned;
if (statePinned) {
  console.log(`pinned: ${String(statePinned).slice(0, 12)} — a replay at an earlier head, not postable`);
  results.push(false);
}

process.exit(results.every(Boolean) ? 0 : 1);
