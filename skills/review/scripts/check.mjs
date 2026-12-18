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
//                table under that header (other tables in the file are ignored);
//                with work/candidates.md, each candidate (# = its position) has
//                exactly one disposition from the set, the counted footer
//                equals the table, every confirmed/revised/question candidate's
//                row is cited by a finding, and every finding rests on a
//                confirmed, revised or already-raised candidate
//   2b. findings: every finding's tag is known, its rows and claims exist,
//                claim ids are unique, no finding repeats; a non-Question
//                finding cites a claim, not only ASSUMED ones, and one about
//                behavior read but not run is a Question
//   3. blocking: every [Blocking] finding cites >=1 RAN/READ claim, 0 ASSUMED,
//                no claim id missing from claims.jsonl, and >=1 ledger row that
//                exists and is not Unresolved (an unresolved row demotes the
//                finding to a Question)
//                A Blocking finding also may not rest on a `kind: behavior`
//                claim that was read rather than run, unless the claim says
//                why it is `unobservable` here
//   3b. audience: from postable.mjs — no Blocking finding is reviewer-only,
//                and the verdict line does not turn on a ledger row that only
//                reviewer-only or already-raised findings rest on (an APPROVE
//                over an open already-raised blocker is 3e's failure)
//   3e. verdict: summary.md's verdict (verdict.mjs's one parser) is the one
//                verdict.mjs computes from the findings, classified against
//                the recheck's PR context when there is one: posted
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
//                claim citing work/observe/ has its recording (observe.sh):
//                its own id, the head under review, an output matching
//                out_sha256 (any exit code); every RAN behavior claim cites a
//                recording or a probe manifest.json lists as RAN or FAILED,
//                whose output exists and matches the manifest's sha256
//   5b. passthrough: light and fast runs only — triage.md and findings.json
//                are what passthrough.mjs generates; light has no Blocking
//   5c. manifest: only with work/questions-manifest.json — every required
//                row is cited by a ledger row ([`source_id`] in its Question
//                cell), no row cites an unlisted source, and the budgeted rows
//                fit the budget (or, on reported overflow, the required ones)
//   5d. refute:  only with refutations.md and candidates.md — every row has a
//                verdict from the set, names a candidate, and a falls cites
//                evidence (state.mjs output refute moves other rows out)
//   5e. prior-only: prior-only runs only — prior-context.mjs's plan is
//                prior-only, each earlier blocker has exactly one row (whole
//                title) in Since the last review, and an APPROVE needs each
//                one's Status fixed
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
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { splitCells } from './cells.mjs';
import { fold, OUTPUT_PHASES, reviewRefutations } from './runstate.mjs';
import { buildPassthrough, parseCandidates } from './passthrough.mjs';
import { planPrior } from './prior-context.mjs';
import { classifyRun, counts, openBlockers } from './postable.mjs';
import { DIMENSIONS, SHAPES, SWEEP_RESULTS } from './taxonomy.mjs';
import { REVIEW_GATED as DEFAULT_REVIEW_GATED } from './freshness.mjs';
import { checkVerdict, parseVerdict, runInputs, verdictLine as lineOfVerdict } from './verdict.mjs';
import { parsePolicy } from './post.mjs';

const VERDICT_WORD = /(?<!\w)(APPROVE|REQUEST_CHANGES|COMMENT)(?!\w)/;
const REVIEW_GATED = process.env.FRESHNESS_REVIEW_GATED ? new RegExp(process.env.FRESHNESS_REVIEW_GATED, 'i') : DEFAULT_REVIEW_GATED;

// The posting policy post.mjs reads; only its
// settles_overrides_changes_requested matters here, for the verdict gate.
const policyPath = () => path.join(process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), 'review-policy.md');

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

// The five dispositions finding-triage gives, plus a pass-through's
// `question (light|fast)`. Those that raise a candidate must reach
// findings.json; already-raised may (postable.mjs holds it back).
const DISPOSITIONS = ['confirmed', 'dropped', 'already-raised', 'already-addressed', 'revised', 'question'];
const MUST_RAISE = new Set(['confirmed', 'revised', 'question']);
const MAY_RAISE = new Set([...MUST_RAISE, 'already-raised']);
const dispositionOf = (cell) => String(cell ?? '').replace(/\*/g, '').trim().toLowerCase().replace(/^already\s+/, 'already-').match(/^[a-z-]+/)?.[0] ?? '';
const FOOTER = /\*\*Confirmed:\s*(\d+)\.\s*Dropped:\s*(\d+)\.\s*Already raised:\s*(\d+)\.\s*Already addressed:\s*(\d+)\.\s*Revised:\s*(\d+)\.?\*\*/i;
const findingsParsed = tryJSON(read('findings.json') ?? 'null');
const findingsList = Array.isArray(findingsParsed) ? findingsParsed : null;
// merge-decisions.mjs's candidates; null when the file is absent (a run
// from before it was written), or {error} when a line is not a candidate.
const candidatesText = read('candidates.md');
const candidates = (() => {
  if (candidatesText === null) return null;
  try { return parseCandidates(candidatesText); } catch (err) { return { error: err.message }; }
})();

gate('triage', (fail, pass) => {
  const triage = read('triage.md');
  if (triage === null) return fail('work/triage.md missing');
  const header = /(\d+) candidates in, (\d+) dispositions out/;
  const m = triage.match(header);
  if (!m) return fail('header "N candidates in, N dispositions out" missing');
  const { rows, stray } = tableAfter(triage, header);
  if (stray.length) return fail(`table row(s) ${stray.map((c) => JSON.stringify(c)).join(', ')} have no number in the # cell; # is the candidate's position, a bare integer (1, 2, ...)`);
  if (Number(m[1]) !== rows.length || Number(m[2]) !== rows.length) return fail(`header says ${m[1]} in / ${m[2]} out, table has ${rows.length} rows`);
  if (candidates === null) return pass(`${m[1]} in, ${rows.length} out`);
  // Reconcile with what the scripts wrote: the triage table's # is the
  // candidate's position in candidates.md, so every candidate has exactly
  // one row and one disposition from the set, the footer counts the table,
  // and the raised ones are the findings.
  if (candidates.error) return fail(`work/candidates.md: ${candidates.error}`);
  let bad = false;
  const no = (msg) => { bad = true; fail(msg); };
  if (Number(m[1]) !== candidates.length) no(`header says ${m[1]} in, but work/candidates.md has ${candidates.length} candidate(s)`);
  const byPos = new Map();
  for (const r of rows) {
    const k = Number(r[0]);
    if (k < 1 || k > candidates.length) { no(`row #${k} is not a candidate; work/candidates.md has ${candidates.length}`); continue; }
    byPos.set(k, [...(byPos.get(k) ?? []), r]);
  }
  const tally = { confirmed: 0, dropped: 0, 'already-raised': 0, 'already-addressed': 0, revised: 0 };
  const disp = new Map();
  candidates.forEach((c, i) => {
    const k = i + 1;
    const rs = byPos.get(k) ?? [];
    if (rs.length === 0) return no(`candidate #${k} (row ${c.row}: ${c.text}) has no disposition`);
    if (rs.length > 1) return no(`candidate #${k} has ${rs.length} dispositions; each candidate gets exactly one`);
    const d = dispositionOf(rs[0][2]);
    if (!DISPOSITIONS.includes(d)) return no(`candidate #${k} has disposition "${String(rs[0][2] ?? '').trim()}", not one of ${DISPOSITIONS.join(', ')}`);
    disp.set(k, d);
    tally[d === 'question' ? 'confirmed' : d]++;
  });
  const f = triage.match(FOOTER);
  const want = [tally.confirmed, tally.dropped, tally['already-raised'], tally['already-addressed'], tally.revised];
  if (!f) no('the counted footer "**Confirmed: N. Dropped: N. ...**" is missing');
  else if (want.some((n, i) => Number(f[i + 1]) !== n)) no(`footer says Confirmed ${f[1]}, Dropped ${f[2]}, Already raised ${f[3]}, Already addressed ${f[4]}, Revised ${f[5]}; the table has ${want.join(', ')}`);
  if (findingsList) {
    const cited = (n) => findingsList.some((x) => (x?.rows || []).map(Number).includes(n));
    for (const [k, d] of disp) {
      const c = candidates[k - 1];
      if (MUST_RAISE.has(d) && !cited(c.row)) no(`candidate #${k} (row ${c.row}) is ${d}, but no finding in findings.json cites row ${c.row}`);
    }
    const raisedRows = new Set([...disp].filter(([, d]) => MAY_RAISE.has(d)).map(([k]) => candidates[k - 1].row));
    for (const x of findingsList) {
      const rs = (x?.rows || []).map(Number);
      if (!rs.some((n) => raisedRows.has(n))) no(`finding "${x?.title}" rests on no candidate triage confirmed, revised or already-raised (rows ${rs.join(', ') || 'none'})`);
    }
  }
  if (!bad) pass(`${m[1]} in, ${rows.length} out`);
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

// findings: every finding, whatever its tag, is checked before anything is
// computed from it. Its tag is one of the four; it cites ledger rows that
// exist and claims that exist; claim ids are unique (a repeated id would
// let one claim stand in for another). A finding that is not a Question
// needs a claim behind it, not only ASSUMED ones, and a finding about what
// code does whose behavior claims were read, not run, is a Question: say what
// would observe it. Blocking findings get the same row and claim checks,
// stricter, in the blocking gate, so they are not repeated here.
const TAGS = ['Blocking', 'Non-blocking', 'Question', 'Observation'];
{
  const claimsRaw = read('claims.jsonl');
  if (claimsRaw !== null && findingsList) {
    gate('findings', (fail, pass) => {
      let bad = false;
      const no = (msg) => { bad = true; fail(msg); };
      const claims = new Map(); const seen = new Map();
      for (const l of claimsRaw.split('\n')) {
        const c = l.trim() ? tryJSON(l) : undefined;
        if (!c || c.id == null) continue;
        seen.set(c.id, (seen.get(c.id) ?? 0) + 1);
        if (!claims.has(c.id)) claims.set(c.id, c);
      }
      for (const [id, n] of seen) if (n > 1) no(`work/claims.jsonl has claim id ${id} ${n} times; ids are unique`);
      const byRow = new Set((ledger ?? []).map((r) => Number(r[0])));
      const keys = new Map();
      for (const f of findingsList) {
        const key = `${f?.title}\u0000${f?.file_line}`;
        keys.set(key, (keys.get(key) ?? 0) + 1);
        if (!TAGS.includes(f?.tag)) { no(`"${f?.title}" has tag "${f?.tag}", not one of ${TAGS.join(', ')}`); continue; }
        if (f.tag === 'Blocking') continue;
        const rows = Array.isArray(f.rows) ? f.rows : [];
        if (!rows.length) no(`"${f.title}" cites no ledger row`);
        else if (ledger !== null) { const unknown = rows.filter((n) => !byRow.has(Number(n))); if (unknown.length) no(`"${f.title}" cites unknown ledger row ${unknown.join(', ')}`); }
        const ids = Array.isArray(f.claims) ? f.claims : [];
        const unknownClaims = ids.filter((id) => !claims.has(id));
        if (unknownClaims.length) no(`"${f.title}" cites unknown claim ${unknownClaims.join(', ')}`);
        if (f.tag === 'Question') continue;
        const cs = ids.filter((id) => claims.has(id)).map((id) => claims.get(id));
        if (!ids.length) { no(`"${f.title}" cites no claim`); continue; }
        if (cs.length && cs.every((c) => c.class === 'ASSUMED')) no(`"${f.title}" rests only on ASSUMED claim ${cs.map((c) => c.id).join(', ')}; it is a Question`);
        const behavior = cs.filter((c) => c.kind === 'behavior');
        const inferred = behavior.filter((c) => c.class !== 'RAN' && !c.unobservable);
        if (inferred.length && !behavior.some((c) => c.class === 'RAN')) no(`"${f.title}" rests on behavior claim ${inferred.map((c) => c.id).join(', ')} read, not run; observe it, or tag it Question`);
      }
      for (const [key, n] of keys) if (n > 1) { const [t, fl] = key.split('\u0000'); no(`"${t}" at ${fl} appears ${n} times`); }
      if (!bad) pass(`${findingsList.length} finding(s), ${claims.size} claim(s), every reference resolves`);
    });
  }
}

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
// it is a blocker the PR still carries, so the verdict line
// may name that finding's row (the verdict gate refuses an APPROVE over it).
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
    // APPROVE over an open already-raised blocker is the verdict gate's
    // failure (verdict.mjs), reported there once.
    const summary = read('summary.md');
    const verdictLine = lineOfVerdict(summary) ?? '';
    const open = openBlockers(classified);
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
      // The newest PR read decides, as at stage: the recheck's context when
      // there is one, so a finding re-triaged as raised in a thread that
      // appeared after the snapshot is classified against that thread.
      const recheck = tryJSON(fs.existsSync(path.join(run, 'recheck', 'evidence', 'pr', 'context.json')) ? fs.readFileSync(path.join(run, 'recheck', 'evidence', 'pr', 'context.json'), 'utf8') : '');
      const inputs = runInputs(run, { settlesChangesRequested: policy?.settles_overrides_changes_requested === true, ...(recheck ? { context: recheck } : {}) });
      if (!inputs.classified) return fail('work/findings.json missing or not a JSON array; the verdict cannot be computed');
      const r = checkVerdict({ summary, ...inputs });
      if (summary === null) return fail(`work/summary.md missing; expected ${r.expected.verdict}: ${r.expected.reasons.join('; ')}`);
      // The parser reads the **Verdict** line only, and stays strict; a
      // verdict word on the next non-blank line is the usual slip, so say so.
      const lines = summary.split('\n');
      const at = lines.findIndex((l) => l.includes('**Verdict**'));
      const next = at === -1 ? '' : (lines.slice(at + 1).find((l) => l.trim()) ?? '');
      const slipped = r.actual === null && VERDICT_WORD.test(next);
      for (const p of r.problems) fail(slipped && /states no verdict/.test(p) ? `${p}; put the verdict word on the **Verdict** line itself` : p);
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
// A recording is observe.sh's: its id is its file name, it ran at the head
// under review (target.json), and its .out still hashes to out_sha256. Its
// exit may be anything: a failing test is still an observation. A probe a
// RAN behavior claim cites is one manifest.json lists as having run (RAN, or
// FAILED: it ran and exited nonzero), whose output is still there and, when
// the manifest records a sha256, still matches it.
const PROBE_REF = /(?:^|[^\w/])(?:evidence\/)?probes\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)\.(?:out|err)\b/g;
const probeRefs = (c) => [...new Set([...sourceText(c).matchAll(PROBE_REF)].map((m) => m[1]))];
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
if (allClaims.some((c) => observes(c) || c.kind)) {
  gate('observe', (fail, pass) => {
    let bad = false; let recorded = 0; let probed = 0;
    const no = (msg) => { bad = true; fail(msg); };
    const head = tryJSON(fs.existsSync(path.join(run, 'evidence', 'target.json')) ? fs.readFileSync(path.join(run, 'evidence', 'target.json'), 'utf8') : 'null')?.head ?? null;
    const manifest = tryJSON(fs.existsSync(path.join(run, 'evidence', 'manifest.json')) ? fs.readFileSync(path.join(run, 'evidence', 'manifest.json'), 'utf8') : 'null');
    const probes = Array.isArray(manifest?.probes) ? manifest.probes : [];
    for (const c of allClaims) {
      if (c.class !== 'RAN') continue;
      if (observes(c)) {
        for (const src of recordings(c)) {
          const rec = tryJSON(fs.existsSync(path.join(run, src)) ? fs.readFileSync(path.join(run, src), 'utf8') : 'null');
          if (!rec || typeof rec.exit !== 'number') { no(`claim ${c.id} cites ${src}, which is not an observe.sh recording`); continue; }
          const stem = path.basename(src, '.json');
          const out = src.replace(/\.json$/, '.out');
          if (rec.id !== stem) { no(`claim ${c.id} cites ${src}, whose id is "${rec.id}", not "${stem}"`); continue; }
          if (head && rec.at !== head) { no(`claim ${c.id} cites ${src}, recorded at ${rec.at ?? 'no commit'}, not the head under review ${head}`); continue; }
          if (!fs.existsSync(path.join(run, out))) { no(`claim ${c.id} cites ${src}, whose output ${out} is missing`); continue; }
          if (rec.out_sha256 !== sha256(fs.readFileSync(path.join(run, out)))) { no(`claim ${c.id} cites ${src}, whose output ${out} does not match its recorded sha256`); continue; }
          recorded++;
        }
      } else if (c.kind === 'behavior') {
        const names = probeRefs(c);
        if (!names.length) { no(`claim ${c.id} is a RAN behavior claim with no recording or probe behind it (source: ${sourceText(c) || 'none'})`); continue; }
        for (const name of names) {
          const p = probes.find((x) => x?.name === name);
          if (!p) { no(`claim ${c.id} cites probe ${name}, which evidence/manifest.json does not list`); continue; }
          if (p.status !== 'RAN' && p.status !== 'FAILED') { no(`claim ${c.id} cites probe ${name}, which is ${p.status}: it never ran`); continue; }
          const rel = p.file ?? `probes/${name}.out`;
          const file = path.join(run, 'evidence', rel);
          if (!fs.existsSync(file)) { no(`claim ${c.id} cites probe ${name}, whose output evidence/${rel} is missing`); continue; }
          if (/^[0-9a-f]{64}$/.test(String(p.sha256 ?? '')) && p.sha256 !== sha256(fs.readFileSync(file))) { no(`claim ${c.id} cites probe ${name}, whose output evidence/${rel} does not match the manifest's sha256`); continue; }
          probed++;
        }
      }
    }
    if (!bad) pass(`${recorded} recording(s)${probed ? `, ${probed} probe(s)` : ''} behind RAN claims`);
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

const runStateDoc = tryJSON(fs.existsSync(path.join(run, 'state.json')) ? fs.readFileSync(path.join(run, 'state.json'), 'utf8') : '') ?? {};

// passthrough: a light or fast run skipped refute and triage, so its
// triage.md and findings.json are passthrough.mjs's, generated from
// candidates.md, the ledger and the claims; anything else was written by
// hand. A light run never produces a Blocking finding.
if (runStateDoc.mode === 'light' || runStateDoc.mode === 'fast') {
  const mode = runStateDoc.mode;
  gate('passthrough', (fail, pass) => {
    let bad = false;
    const no = (msg) => { bad = true; fail(msg); };
    if (mode === 'light') for (const f of findingsList ?? []) if (f?.tag === 'Blocking') no(`"${f.title}" is Blocking, but a light run never produces a Blocking finding; rerun without --light`);
    let want;
    try {
      want = buildPassthrough(mode, { candidatesText: candidatesText ?? '', ledgerText: ledgerText ?? '', claimsText: read('claims.jsonl') ?? '', earlyText: read('early.json') });
    } catch (err) { return no(`passthrough.mjs cannot build the ${mode} pass-through: ${err.message}`); }
    const lines = (t) => String(t ?? '').split('\n').map((l) => l.trimEnd()).join('\n').trim();
    if (lines(read('triage.md')) !== lines(want['work/triage.md'])) no(`work/triage.md is not the ${mode} pass-through; run passthrough.mjs <run> ${mode}`);
    if (!isDeepStrictEqual(findingsParsed, JSON.parse(want['work/findings.json']))) no(`work/findings.json is not the ${mode} pass-through; run passthrough.mjs <run> ${mode}`);
    if (!bad) pass(`${mode}: ${(findingsList ?? []).length} candidate(s), each a Question, as passthrough.mjs writes them`);
  });
}

// manifest: only when questions-manifest.mjs wrote work/questions-manifest.json.
// Every row it requires has a ledger row whose Question cell cites its
// source as [`<source_id>`] (an `(operator)` row covers the operator's);
// a cited source the manifest does not list is invented. The rows that spend
// the budget (any row not citing only exempt sources, and not an operator
// row) number no more than the budget, unless the manifest reports overflow,
// and then no more than the required ones.
const SOURCE_MARK = /\[`([^`]+)`\]/g;
{
  const doc = tryJSON(read('questions-manifest.json') ?? 'null');
  if (read('questions-manifest.json') !== null) {
    gate('manifest', (fail, pass) => {
      if (!doc || !Array.isArray(doc.rows)) return fail('work/questions-manifest.json is not a manifest (no rows array)');
      if (ledger === null) return fail('ledger unavailable for the manifest check');
      let bad = false;
      const no = (msg) => { bad = true; fail(msg); };
      if (runStateDoc.mode && doc.mode && runStateDoc.mode !== doc.mode) no(`work/questions-manifest.json was built for mode ${doc.mode}; this run is ${runStateDoc.mode}`);
      const known = new Map(doc.rows.map((r) => [r.source_id, r]));
      const isOperator = (r) => /^\(operator\)/i.test(String(r[1] ?? '').trim());
      const cites = ledger.map((r) => ({ n: Number(r[0]), ids: [...String(r[1] ?? '').matchAll(SOURCE_MARK)].map((m) => m[1]), operator: isOperator(r) }));
      for (const c of cites) for (const id of c.ids) if (!known.has(id)) no(`row ${c.n} cites source ${id}, which work/questions-manifest.json does not list`);
      for (const r of doc.rows) {
        const covered = cites.some((c) => c.ids.includes(r.source_id)) || (r.source_id === 'operator' && cites.some((c) => c.operator));
        if (!covered) no(`the ledger has no row for ${r.source_id} (${r.kind}); its Question cell ends [\`${r.source_id}\`]`);
      }
      const exempt = (c) => c.operator || (c.ids.length > 0 && c.ids.every((id) => known.get(id)?.budget_exempt === true));
      const counted = cites.filter((c) => !exempt(c)).length;
      const over = doc.overflow?.over === true;
      if (doc.budget != null) {
        if (over && counted > Number(doc.overflow.counted)) no(`the manifest reports overflow (${doc.overflow.counted} required rows, budget ${doc.budget}), so only the required rows may count; the ledger has ${counted}`);
        else if (!over && counted > Number(doc.budget)) no(`${counted} row(s) count against the ${doc.mode} budget of ${doc.budget}`);
      }
      if (!bad) pass(`${doc.rows.length} required row(s) covered, ${counted} of ${doc.budget ?? 'unbounded'} budgeted${over ? ' (overflow reported)' : ''}`);
    });
  }
}

// refute: only when refutations.md and candidates.md exist. Every row left
// in refutations.md, the file triage reads, has a verdict from the set,
// names a candidate, and cites evidence for a `falls`; `state.mjs output
// refute` moves any other row out before triage, so one still here means
// that step was skipped.
{
  const refText = read('refutations.md');
  if (refText !== null && Array.isArray(candidates)) {
    gate('refute', (fail, pass) => {
      const runFile = (rel) => fs.existsSync(path.join(run, /^(work|evidence)\//.test(rel) ? rel : path.join('evidence', rel)));
      const { accepted, rejected } = reviewRefutations(refText, candidates, { exists: runFile });
      for (const r of rejected) fail(`row "${r.finding}" ${r.reason.startsWith('falls') ? r.reason : `— ${r.reason}`}; state.mjs output refute discards it before triage`);
      const discarded = tryJSON(read('refutations.json') ?? 'null')?.rejected?.length ?? 0;
      if (!rejected.length) pass(`${accepted.length} refutation(s), each naming a candidate${discarded ? `, ${discarded} discarded` : ''}`);
    });
  }
}

// prior-only: a narrow re-review that asks only whether the earlier
// blockers hold. The run's mode is prior-only only when prior-context.mjs's
// plan says so for this run (the latest positions, the posted review, the
// delta). It may approve only when every earlier Blocking finding is fixed:
// an "answered" blocker means the author disagreed, which is the operator's
// call, and "open" means it still blocks. Each earlier blocker has exactly
// one row in summary.md's "Since the last review" table (teach.md's
// | Finding | Status | Settled by |; the Status column is found by its
// header), matched by its whole title, so none is dropped or counted twice.
const titleKey = (t) => String(t ?? '').split('\n')[0].replace(/[`*]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
if (runStateDoc.mode === 'prior-only') {
  gate('prior-only', (fail, pass) => {
    let bad = false;
    const no = (msg) => { bad = true; fail(msg); };
    const plan = planPrior(run);
    if (plan.plan !== 'prior-only') no(`the run is prior-only, but prior-context.mjs plan says ${plan.plan}: ${plan.reason}`);
    const priorFindings = tryJSON(fs.existsSync(path.join(run, 'evidence', 'prior', 'findings.json')) ? fs.readFileSync(path.join(run, 'evidence', 'prior', 'findings.json'), 'utf8') : '') ?? [];
    const blockers = priorFindings.filter((f) => f.tag === 'Blocking');
    const text = read('summary.md') ?? '';
    const at = text.search(/since the last review/i);
    const table = at < 0 ? [] : (() => {
      const out = [];
      for (const l of text.slice(at).split('\n').slice(1)) {
        if (/^\s*\|/.test(l)) out.push(l);
        else if (out.length) break;
      }
      return out;
    })();
    const headerRow = table.find((l) => /\|\s*finding\s*\|/i.test(l));
    const statusAt = headerRow ? cells(headerRow).findIndex((c) => /^status$/i.test(c.replace(/\*/g, '').trim())) : -1;
    const col = statusAt >= 0 ? statusAt : 1;
    const rows = table.filter((l) => l !== headerRow && !isSeparator(l)).map((l) => cells(l));
    const approving = parseVerdict(text) === 'APPROVE';
    for (const b of blockers) {
      const title = String(b.title ?? '').split('\n')[0];
      const mine = rows.filter((c) => titleKey(c[0]) === titleKey(title));
      if (!mine.length) { no(`"${title}" (${b.file_line ?? '?'}) has no row in the Since the last review table`); continue; }
      if (mine.length > 1) { no(`"${title}" has ${mine.length} rows in the Since the last review table; one each`); continue; }
      const word = String(mine[0][col] ?? '').replace(/\*/g, '').trim().toLowerCase();
      const status = ['fixed', 'answered', 'open'].includes(word) ? word : 'unstated';
      if (approving && status !== 'fixed') no(`"${title}" is ${status}; a prior-only run approves only when every earlier blocker is fixed, so the verdict is COMMENT`);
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
// Whether `text` cites the check `name`. Only the exact names the probe read
// count, never the REVIEW_GATED pattern's words: the pattern decides which of
// those real checks are review-gated, it does not search prose. A name counts
// in backticks; bare, as a whole bounded name, only when it cannot be an
// ordinary word (it has a space, digit or punctuation, like `codeowners-gate`
// or `unit tests`); a one-word name like `approved` bare only as "approved
// check". So "no person has approved since" cites nothing.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const citesCheck = (text, name) => {
  if (text.includes(`\`${name}\``)) return true;
  const n = escapeRe(name);
  const bounded = (re) => new RegExp(`(?<![\\w/-])${re}(?![\\w/-])`).test(text);
  if (/[^A-Za-z]/.test(name)) return bounded(n);
  return bounded(`${n} checks?`);
};
if (probeChecks) {
  gate('checks', (fail, pass) => {
    const summary = read('summary.md') ?? '';
    const verdictLine = lineOfVerdict(summary) ?? '';
    const named = probeChecks.filter((n) => citesCheck(verdictLine, n));
    for (const n of named) fail(`the verdict line names ${n}; checks never decide the verdict (post.mjs caps an approval over a failing check), so decide it on the code; list checks under **Checks**`);
    const verdict = parseVerdict(summary);
    const post = read('post.md');
    if (post !== null && verdict && verdict !== 'APPROVE') {
      for (const n of probeChecks.filter((c) => REVIEW_GATED.test(c) && citesCheck(post, c))) fail(`post.md cites ${n}, which waits on a review and turns green when the approval lands; it never holds an approval`);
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
