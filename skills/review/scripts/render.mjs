#!/usr/bin/env node
// render.mjs <run-dir> --title T --out FILE — assemble the review artifact.
// Open sections come from work/summary.md, findings.json, early.json (only
// when it names something), impact.md. Everything else is wrapped in <details> so a human reads a screen and their AI reads
// the rest. It does not judge anything; check.mjs does the gating. A phase
// file that is missing or not parseable becomes a labelled empty section, never
// a crash. Without --out the artifact lands in <run>/work/artifact.md.
import fs from 'node:fs';
import path from 'node:path';
import { classify } from './postable.mjs';

const args = process.argv.slice(2);
const run = args[0];
if (!run || run.startsWith('--')) { console.error('usage: render.mjs <run-dir> [--title T] [--out FILE]'); process.exit(2); }
const opt = (k, d) => { const i = args.indexOf(k); return i === -1 ? d : args[i + 1]; };
const title = opt('--title', 'Review');
const outFile = opt('--out', path.join(run, 'work', 'artifact.md'));
const w = (f) => { const p = path.join(run, 'work', f); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : ''; };
// The artifact's only H1 is --title. A phase file that opens with its own H1
// (the prompts forbid it, but a model may still write one) loses that one
// line, whether it lands in an open section or inside <details>.
const noH1 = (s) => s.replace(/^# [^\n]*\n+/, '');
const e = (f) => { const p = path.join(run, 'evidence', f); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : ''; };
const tryJSON = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
// '' = file absent, undefined = present but not parseable, otherwise the body.
const details = (summary, body) => {
  if (body === undefined) return `<details><summary>${summary} — not parseable</summary>\n\n_absent_\n\n</details>\n`;
  if (!body) return `<details><summary>${summary} — not produced</summary>\n\n_absent_\n\n</details>\n`;
  return `<details><summary>${summary}</summary>\n\n${body}\n\n</details>\n`;
};

const claimLines = w('claims.jsonl').split('\n').filter(Boolean).map(tryJSON);
const claims = claimLines.includes(undefined) ? undefined : claimLines;
const assumedIds = new Set((claims ?? []).filter((c) => c?.class === 'ASSUMED').map((c) => c.id));

const findings = w('findings.json') ? tryJSON(w('findings.json')) : [];
const findingLine = (f) => {
  const rows = f.rows || [];
  const rowNote = rows.length ? ` Ledger row${rows.length > 1 ? 's' : ''} ${rows.join(', ')}.` : '';
  // A finding resting on an ASSUMED claim says so where the reader looks
  // first; the gate already keeps such a finding out of [Blocking].
  const assumed = (f.claims || []).some((id) => assumedIds.has(id)) ? ' (assumed)' : '';
  const blast = String(f.blast ?? '').trim();
  return `- [${f.tag}] ${f.title} — \`${f.file_line ?? '?'}\`. Blast: ${blast}${blast.endsWith('.') ? '' : '.'}${rowNote}${assumed}`;
};
// Only findings that may reach the PR stay in "Confirmed findings"; the ones
// held back (postable.mjs) get their own open sections, so the operator sees
// them without mistaking them for the post.
const ctxText = e('pr/context.json');
const sorted = Array.isArray(findings) ? classify(findings, ctxText ? tryJSON(ctxText) : undefined) : [];
const of = (d) => sorted.filter((f) => f.disposition === d);
const findingsMd = !Array.isArray(findings) ? '_findings.json not parseable_'
  : of('post').length ? of('post').map(findingLine).join('\n') : '_none confirmed_';
const reviewerMd = of('reviewer').length
  ? ['## For you only (not posted)', '', 'Sequencing with other PRs is the authors\' to handle; this is for your own planning.', '',
     ...of('reviewer').map(findingLine), '']
  : [];
const raisedLine = (f) => {
  const r = f.raised ?? {};
  const where = r.url ? `[${r.where ?? 'thread'}](${r.url})` : `\`${r.where ?? '?'}\``;
  const blocker = f.tag === 'Blocking' && r.open !== false ? ' Still open, so it keeps this PR from approval.' : '';
  return `${findingLine(f)} Raised in ${where}${r.answer ? `; answered: ${r.answer}` : '; no answer from the author yet'}.${blocker}`;
};
const raisedMd = of('already-raised').length
  ? ['## Already raised in the PR', '', 'Add to the existing thread instead of repeating these.', '',
     ...of('already-raised').map(raisedLine), '']
  : [];

// The early signal is open only while there is one: a candidate that rested
// on hard evidence at phase 3 and that nothing since has refuted. Each line
// says so, because the section sits beside findings that did pass the gates.
const earlyDoc = w('early.json') ? tryJSON(w('early.json')) : [];
const early = Array.isArray(earlyDoc) ? earlyDoc.filter((x) => x && typeof x === 'object') : [];
const earlyMd = early.length
  ? ['## Early signal (unrefuted)', '',
     ...early.map((x) => `- row ${x.row}: ${x.title} — ${x.basis} (unrefuted at phase 3)`), '']
  : [];

const manifestDoc = e('manifest.json') ? tryJSON(e('manifest.json')) : { probes: [] };
const manifest = Array.isArray(manifestDoc?.probes) ? manifestDoc.probes : undefined;
const order = { UNAVAILABLE: 0, FAILED: 1, RAN: 2 };
const manifestMd = manifest === undefined ? undefined : manifest.length
  ? ['| Probe | Status | Reason / file |', '|---|---|---|',
     ...manifest.sort((a, b) => (order[a.status] ?? 99) - (order[b.status] ?? 99) || a.name.localeCompare(b.name))
       .map((p) => `| ${p.name} | ${p.status} | ${p.status === 'RAN' ? `\`${p.file}\`` : p.reason} |`)].join('\n')
  : '';

const claimsMd = claims === undefined ? undefined : !claims.length ? '' : ['RAN', 'READ', 'ASSUMED'].map((k) => {
  const rows = claims.filter((c) => c.class === k);
  return `**${k}** (${rows.length})\n${rows.map((c) => `- ${c.id}: ${c.text} — \`${c.source}\` (row ${c.row})`).join('\n') || '- none'}`;
}).join('\n\n');

const replay = `\`\`\`\n${e('replay.txt')}\n\`\`\`\nmanifest sha256: ${e('manifest.sha256') || 'absent'}`;

// Earlier reviews of this PR, one row per archive state.mjs packed. The link is
// relative to the note so it survives the tree moving as a whole. No head sha:
// the open part of the artifact carries none.
const historyFile = path.join(run, 'runs', 'history.jsonl');
const history = fs.existsSync(historyFile)
  ? fs.readFileSync(historyFile, 'utf8').split('\n').filter(Boolean).map(tryJSON).filter((h) => h && typeof h.archive === 'string')
  : [];
const historyMd = history.length
  ? ['## History', '', '| Ended | Mode | Verdict | Archive |', '|---|---|---|---|',
     ...history.map((h) => `| ${h.ended ?? '—'} | ${h.mode ?? '—'} | ${h.verdict ?? '—'} | [${path.basename(h.archive)}](${path.relative(path.dirname(path.resolve(outFile)), path.resolve(run, h.archive))}) |`), '']
  : [];

const md = [
  `# ${title}`, '',
  noH1(w('summary.md')), '',
  '## Confirmed findings', '', findingsMd, '',
  ...reviewerMd,
  ...raisedMd,
  ...earlyMd,
  '## Job-level impact', '', noH1(w('impact.md')) || '_no impact section produced_', '',
  ...historyMd,
  '---', '',
  details('Decision ledger', w('ledger.md')),
  details('Triage', noH1(w('triage.md'))),
  details('Refutations', noH1(w('refutations.md'))),
  details('Claims', claimsMd),
  details('Evidence manifest', manifestMd),
  details('Explain', noH1(w('teach.md'))),
  details('Replay', replay),
].join('\n');

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, md);
console.log(outFile);
