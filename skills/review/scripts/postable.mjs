#!/usr/bin/env node
// postable.mjs <run-dir> — which confirmed findings may reach the PR.
//
//   post            the default: phase 7 stages it into the review.
//   reviewer        `audience: "reviewer"` in findings.json. Triage sets it for
//                   sibling-PR sequencing (merge order, conflicting edits):
//                   useful for the operator to know, but the authors handle
//                   their own sequencing, so it is not the reviewer's comment
//                   to make.
//   already-raised  an existing review thread sits on the finding's lines
//                   (same path, the thread's line inside the finding's range),
//                   or triage matched one by subject and wrote `raised_in`.
//                   Repeating it adds noise; the operator can +1 the thread.
//
// Neither held-back kind decides the verdict; check.mjs's audience gate
// enforces that. Writes <run>/work/postable.json and prints the counts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const firstLine = (s) => String(s ?? '').split('\n').find((l) => l.trim())?.trim() ?? null;

/** The first `path:line` or `path:from-to` in a file_line cell, or null. */
export function lineRange(fileLine) {
  const m = String(fileLine ?? '').match(/([^\s;,`]+?):(\d+)(?:-(\d+))?/);
  if (!m) return null;
  const from = Number(m[2]);
  return { path: m[1], from, to: m[3] ? Number(m[3]) : from };
}

function matchThread(f, threads) {
  const r = lineRange(f.file_line);
  if (!r) return null;
  return threads.find((t) => t.path === r.path && Number.isInteger(t.line) && t.line >= r.from && t.line <= r.to) ?? null;
}

function raisedFrom(t, author) {
  const cs = t.comments ?? [];
  const reply = author ? [...cs].reverse().find((c) => c.author === author) : null;
  return {
    url: cs[0]?.url ?? null,
    where: `${t.path}:${t.line}`,
    answer: reply ? firstLine(reply.body) : null,
  };
}

/**
 * Each finding with a `disposition` (post | reviewer | already-raised) and,
 * when already raised, `raised: {url, where, answer}`.
 * @param {object[]} findings work/findings.json
 * @param {object|undefined} context evidence/pr/context.json, if any
 */
export function classify(findings, context) {
  const threads = Array.isArray(context?.threads?.items) ? context.threads.items : [];
  const author = context?.pr?.author ?? null;
  return findings.map((f) => {
    if (f.audience === 'reviewer') return { ...f, disposition: 'reviewer' };
    if (typeof f.raised_in === 'string' && f.raised_in) {
      return { ...f, disposition: 'already-raised', raised: { url: f.raised_in, where: null, answer: null } };
    }
    const t = matchThread(f, threads);
    if (t) return { ...f, disposition: 'already-raised', raised: raisedFrom(t, author) };
    return { ...f, disposition: 'post' };
  });
}

const tryJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };

/** Classified findings for a run, or undefined when findings.json is unusable. */
export function classifyRun(run) {
  const findings = tryJSON(path.join(run, 'work', 'findings.json'));
  if (!Array.isArray(findings)) return undefined;
  return classify(findings, tryJSON(path.join(run, 'evidence', 'pr', 'context.json')));
}

export const counts = (rs) => `${rs.filter((r) => r.disposition === 'post').length} to post, ${rs.filter((r) => r.disposition === 'reviewer').length} reviewer-only, ${rs.filter((r) => r.disposition === 'already-raised').length} already raised`;

function main() {
  const run = process.argv[2];
  if (!run) { console.error('usage: postable.mjs <run-dir>'); process.exit(2); }
  const rs = classifyRun(run);
  if (!rs) { console.error('postable: work/findings.json missing or not a JSON array'); process.exit(1); }
  const doc = {
    post: rs.filter((r) => r.disposition === 'post'),
    reviewer: rs.filter((r) => r.disposition === 'reviewer'),
    already_raised: rs.filter((r) => r.disposition === 'already-raised'),
  };
  fs.writeFileSync(path.join(run, 'work', 'postable.json'), `${JSON.stringify(doc, null, 2)}\n`);
  console.log(counts(rs));
}

// Real paths on both sides: node resolves import.meta.url, but the skill
// is normally reached through a symlink.
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();
