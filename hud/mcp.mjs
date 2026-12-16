#!/usr/bin/env node
// hud mcp — a small MCP server (stdio, JSON-RPC, no dependencies) that lets a
// supervised session post a review the HUD already holds, and nothing else.
//
//   review_preview { pr: "owner/repo#N" }
//       rechecks the live PR against the review's snapshot, then stages the
//       exact review with post.mjs and returns it, or the reasons it may not
//       be posted
//   review_post    { pr: "owner/repo#N", head: "<full sha>" }
//       posts what review_preview staged, only for that head and only if the
//       PR is still open at it (post.mjs send). Once GitHub has the review,
//       closes it out: each Slack message recorded as asking for the PR gets
//       the approve or comment reaction (review-sources.mjs), and the result
//       names the review and every asking message. A reaction that fails is
//       reported and recorded, never fails the post; with no source recorded
//       nothing more happens. Close-out never sends a message.
//   review_request { pr: "owner/repo#N", loop?: "<name>", source?: {
//                    kind: "slack", channel, ts, permalink?, from? } }
//       asks a loop to review the PR, through the loop's own checks (CI,
//       caps, done marks) rather than a run started outside it
//       (`hud loop request`); with no loop named, the one loop that takes
//       requests. A source records where it was asked for, appended to any
//       already recorded, so posting can close it out there
//
// Nothing here writes a review body or chooses a verdict: both come from the
// review's run in the HUD (work/post.md, state.json), so a caller steered by
// text it read can at most publish a review that already exists, for the
// commit it was written about. Configure this server only where a person
// answers the tool's permission prompt, never in an unattended loop's runs,
// and leave review_post on "ask": that prompt is the sign-off on each post.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addRequest, listLoops, loadDef, treesFor } from './loop.mjs';
import { addSource, closeOut, closeoutText } from './review-sources.mjs';

const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const SCRIPTS = path.resolve(here, '..', 'skills', 'review', 'scripts');
const REF = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const SHA = /^[0-9a-f]{40}$/;

const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };

/** The newest review run for owner/repo#N under the HUD's projects, or null. */
export function findRun(root, ref) {
  const m = REF.exec(ref ?? '');
  if (!m) return null;
  const [, repo, pr] = m;
  let best = null;
  for (const base of ['projects', 'archive/projects']) {
    let projects = [];
    try { projects = fs.readdirSync(path.join(root, base)); } catch { continue; }
    for (const p of projects) {
      const run = path.join(root, base, p, 'prs', `PR-${pr}`, 'raw');
      const s = readJSON(path.join(run, 'state.json'));
      if (!s || s.repo !== repo || Number(s.pr) !== Number(pr)) continue;
      const at = s.ended ?? s.started ?? '';
      if (!best || at > best.at) best = { run, at, state: s };
    }
  }
  return best;
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 300_000, ...opts });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

export const TOOLS = [
  {
    name: 'review_preview',
    description: 'Recheck a pull request against the HUD review of it and stage that review for posting. Returns the exact review that review_post would send (event, body, inline comments), or why it may not be posted. Writes nothing to GitHub.',
    inputSchema: { type: 'object', properties: { pr: { type: 'string', description: 'owner/repo#N' } }, required: ['pr'] },
  },
  {
    name: 'review_post',
    description: 'Post the review that review_preview staged for this pull request, only if the PR is still open at the given head. Pass the full head sha shown by review_preview.',
    inputSchema: { type: 'object', properties: { pr: { type: 'string' }, head: { type: 'string', description: 'full 40-character head sha' } }, required: ['pr', 'head'] },
  },
  {
    name: 'review_request',
    description: "Ask a review loop to review this pull request now, through the loop's own path: it waits for running checks, respects the loop's caps, skips a head already reviewed, and stands until that review is done. Returns at once; the review lands in the HUD.",
    inputSchema: {
      type: 'object',
      properties: {
        pr: { type: 'string' },
        loop: { type: 'string', description: 'loop name; default: the one loop that takes requests' },
        source: {
          type: 'object',
          description: 'where the review was asked for, so posting it can react there',
          properties: { kind: { type: 'string', enum: ['slack'] }, channel: { type: 'string' }, ts: { type: 'string' }, permalink: { type: 'string' }, from: { type: 'string' } },
          required: ['kind', 'channel', 'ts'],
        },
      },
      required: ['pr'],
    },
  },
];

/** The loop a request goes to: the named one, or the only loop with a `request` command. */
export function requestLoop(root, name) {
  const takes = listLoops(root).filter((n) => loadDef(root, n).def?.request);
  if (name) return takes.includes(name) ? name : null;
  return takes.length === 1 ? takes[0] : null;
}

/** Runs one tool call; returns { text, isError }. Pure apart from the scripts it runs. */
export function call(name, args, { root = process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), run: exec = sh, listStores, now = new Date() } = {}) {
  const roots = () => treesFor(root, { stores: true, ...(listStores ? { listStores } : {}) }).map((t) => t.root);
  if (!REF.test(args?.pr ?? '')) return { text: 'pr must look like owner/repo#N', isError: true };
  if (name === 'review_request') {
    const loop = requestLoop(root, args.loop);
    if (!loop) return { text: args.loop ? `loop ${args.loop} does not take requests (no "request" command)` : 'no single loop takes requests; name one', isError: true };
    let asked = '';
    if (args.source !== undefined) {
      const added = addSource(root, args.pr, args.source, { now, roots: roots() });
      if (added.error) return { text: `source not recorded, nothing requested: ${added.error}`, isError: true };
      asked = added.added ? ` Recorded where it was asked (Slack ${added.source.channel} ${added.source.ts}).` : ' That message was already recorded as asking for it.';
    }
    addRequest(root, loop, args.pr);
    return { text: `requested ${args.pr} on ${loop}. It goes through the loop's own checks; follow it with \`hud loop status ${loop}\`.${asked}`, isError: false };
  }
  const found = findRun(root, args.pr);
  if (!found) return { text: `no review of ${args.pr} in ${root}; run /review first`, isError: true };
  const env = { ...process.env, HUD_ROOT: root };
  const node = (script, ...a) => exec(process.execPath, [path.join(SCRIPTS, script), found.run, ...a], { env });
  if (name === 'review_preview') {
    const target = readJSON(path.join(found.run, 'evidence', 'target.json'));
    const recheck = path.join(found.run, 'recheck');
    fs.rmSync(recheck, { recursive: true, force: true });
    const ev = exec('bash', [path.join(SCRIPTS, 'review-evidence.sh'), '--pr', args.pr, '--core-only', '--out', recheck], { env, cwd: target?.repo_dir || undefined });
    if (ev.status !== 0) return { text: `could not recheck the live PR:\n${ev.out.split('\n').slice(-5).join('\n')}`, isError: true };
    // A review posted by hand at this head is the operator's decision already:
    // record it, and stage then reports the run as posted instead of offering
    // a second review.
    node('posted-at-head.mjs', '--record');
    const fresh = node('freshness.mjs', recheck);
    node('postable.mjs');
    const staged = node('post.mjs', 'stage');
    return { text: `${fresh.out}\n\n${staged.out}`, isError: staged.status !== 0 };
  }
  if (name === 'review_post') {
    if (!SHA.test(args.head ?? '')) return { text: 'head must be the full 40-character sha review_preview showed', isError: true };
    const sent = node('post.mjs', 'send', args.head);
    if (sent.status !== 0) return { text: sent.out, isError: true };
    // Close-out runs only after GitHub took the review: post.mjs's checks
    // (head, state, new activity, policy) all stood in front of it.
    const posted = /^posted (\S+): (\S+)$/m.exec(sent.out);
    if (!posted) return { text: sent.out, isError: false };
    let closed;
    try {
      closed = closeOut({ root, roots: roots(), ref: args.pr, head: args.head, state: posted[1], reviewUrl: posted[2], now, run: (argv) => { const r = exec(argv[0], argv.slice(1), { env }); return { status: r.status, out: r.out }; } });
    } catch (e) {
      return { text: `${sent.out}\n\nclose-out failed (the review is posted): ${e.message}`, isError: false };
    }
    return { text: closed ? `${sent.out}\n\n${closeoutText(closed)}` : sent.out, isError: false };
  }
  return { text: `unknown tool ${name}`, isError: true };
}

/** One JSON-RPC request to its response, or null for a notification. */
export function handle(msg, opts) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'hud', version: '0.1.0' } });
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const r = call(msg.params?.name, msg.params?.arguments ?? {}, opts);
      return reply({ content: [{ type: 'text', text: r.text }], isError: r.isError });
    }
    case 'ping':
      return reply({});
    default:
      if (msg.id === undefined) return null;
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
  }
}

function main() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const out = handle(msg);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  });
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();
