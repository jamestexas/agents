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
// commit it was written about. Configure this server only in a session a
// person supervises, never in an unattended loop's runs.
//
// review_post's permission is your choice. Leave it on "ask" to sign off each
// post at the prompt. Set it to "allow" to rely on the checks post.mjs send
// makes on every post, whether or not review_preview ran first: the PR is
// still open at the head you name, the head has not moved, no person reviewed
// since the review without the body naming them, no check fails that the
// approval did not weigh, an approval settles every other reviewer's
// standing changes-requested or open thread by name (`Settles @<login>:
// <why>` in the body; unreadable threads refuse it), and the posting policy,
// read again at send, does not make the author discuss-only or the PR your
// own. review_preview reports the same refusals, from post.mjs stage.
//
// A long-lived server keeps running the code it started with. Each call
// compares the checkout (git HEAD, and the newest hud/*.mjs mtime) with what
// it started at; when they differ, the call runs in a fresh process of the
// current mcp.mjs (`node hud/mcp.mjs --call <tool> <json>`), so a post and its
// close-out always run the checkout's code, and the result says the server
// is stale and to reconnect with /mcp. Only a stale server pays for the extra
// process: a current one runs the call in place, as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addRequest, listLoops, loadDef, treesFor } from './loop.mjs';
import { recordMissed } from './closeout-missed.mjs';
import { addSource, closeOut, closeoutText, sourcesFor } from './review-sources.mjs';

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

/**
 * What code this server would run if it started now: the checkout's commit,
 * and the newest mtime among hud/*.mjs (a pull or an edit moves it, and it
 * covers every module the server imports). sha is null outside a git checkout.
 */
export function machineryIdentity(dir = here) {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000 });
  const sha = r.status === 0 ? r.stdout.trim() : null;
  let mtime = 0;
  try {
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.mjs')) mtime = Math.max(mtime, fs.statSync(path.join(dir, f)).mtimeMs);
  } catch { /* unreadable: mtime stays 0 */ }
  return { sha, mtime };
}

/** null when the running code is the checkout's, else the line a result carries. */
export function staleness(started, current) {
  if (!started || !current) return null;
  if (started.sha === current.sha && started.mtime === current.mtime) return null;
  const short = (s) => (s ? s.slice(0, 12) : 'an unknown commit');
  const edited = started.sha === current.sha ? ' with hud modules changed since' : '';
  return `hud mcp started at ${short(started.sha)}, checkout is at ${short(current.sha)}${edited}; reconnect with /mcp`;
}

const rootsOf = (root, listStores) => treesFor(root, { stores: true, ...(listStores ? { listStores } : {}) }).map((t) => t.root);

/**
 * When a posted review's close-out could not run and a Slack message asked
 * for it: records the miss for `hud loop pending` and returns the paragraph
 * the tool result ends with. Without an asking message there is nothing to
 * close out, so nothing is said or written.
 */
function missedCloseout({ root, roots, ref, head = null, reviewUrl = null, reason, now }) {
  let asked = [];
  try { asked = sourcesFor(roots, ref); } catch { /* an unreadable ledger has nothing to react on */ }
  if (!asked.length) return '';
  let note = '';
  try {
    recordMissed(root, { ref, head, reviewUrl, reason, now });
  } catch (e) {
    note = ` Recording it for \`hud loop pending\` failed too: ${e.message}.`;
  }
  return `\n\nclose-out did not run: ${reason}. ${asked.length} Slack message${asked.length === 1 ? '' : 's'} asked for this review and got no reaction: react by hand, then \`hud loop sources ${ref} --closed\`; \`hud loop pending\` keeps it until then.${note}`;
}

// A --call child prints its result on one line after this mark, so stray
// output from anything it runs cannot be mistaken for it.
const CALL_MARK = 'hud-mcp-call ';
const FRESH_TIMEOUT = 900_000;

/** Runs one tool call in a fresh process of the checkout's mcp.mjs. */
function callFresh(name, args, { root, run: exec = sh, listStores, now = new Date() }) {
  const r = exec(process.execPath, [path.join(here, 'mcp.mjs'), '--call', String(name), JSON.stringify(args ?? {})], { env: { ...process.env, HUD_ROOT: root }, timeout: FRESH_TIMEOUT });
  const line = String(r.out ?? '').split('\n').reverse().find((l) => l.startsWith(CALL_MARK));
  let res;
  try { res = JSON.parse(line.slice(CALL_MARK.length)); } catch { res = undefined; }
  if (res && typeof res.text === 'string') return { text: res.text, isError: Boolean(res.isError) };
  const tail = String(r.out ?? '').split('\n').slice(-3).join(' ').trim() || 'no output';
  const why = `the fresh hud mcp process for ${name} failed (exit ${r.status ?? 'none'}): ${tail}`;
  if (name === 'review_post' && REF.test(args?.pr ?? '')) {
    const missed = missedCloseout({ root, roots: rootsOf(root, listStores), ref: args.pr, head: SHA.test(args.head ?? '') ? args.head : null, now, reason: `${why}; whether the review posted is not known, so check the PR` });
    return { text: `${why}${missed}`, isError: true };
  }
  return { text: why, isError: true };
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

/**
 * Runs one tool call; returns { text, isError }. With `started` (the
 * server's identity at startup), a call made after the checkout moved runs
 * in a fresh process of the current code, and its result says so.
 */
export function call(name, args, opts = {}) {
  const { started, identity = machineryIdentity } = opts;
  const stale = started ? staleness(started, identity()) : null;
  if (!stale) return callHere(name, args, opts);
  const root = opts.root || process.env.HUD_ROOT || path.join(os.homedir(), 'hud');
  const r = callFresh(name, args, { ...opts, root });
  return { text: `${r.text}\n\n${stale}`, isError: r.isError };
}

/** One tool call in this process. Pure apart from the scripts it runs. */
function callHere(name, args, { root = process.env.HUD_ROOT || path.join(os.homedir(), 'hud'), run: exec = sh, listStores, now = new Date() } = {}) {
  const roots = () => rootsOf(root, listStores);
  if (!REF.test(args?.pr ?? '')) return { text: 'pr must look like owner/repo#N', isError: true };
  if (name === 'review_request') {
    const loop = requestLoop(root, args.loop);
    if (!loop) return { text: args.loop ? `loop ${args.loop} does not take requests (no "request" command)` : 'no single loop takes requests; name one', isError: true };
    let asked = '';
    let slack = null;
    if (args.source !== undefined) {
      const added = addSource(root, args.pr, args.source, { now, roots: roots() });
      if (added.error) return { text: `source not recorded, nothing requested: ${added.error}`, isError: true };
      asked = added.added ? ` Recorded where it was asked (Slack ${added.source.channel} ${added.source.ts}).` : ' That message was already recorded as asking for it.';
      slack = { channel: added.source.channel, ts: added.source.ts };
    }
    // An ask from Slack is not a hand request: it waits when another person
    // already reviewed the head, where a hand request goes through.
    addRequest(root, loop, args.pr, now, slack ? { slack } : {});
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
    // post.mjs send makes every check (open, head, policy, new reviews,
    // failing checks, other reviewers' standing objections) on its own, so
    // this tool is safe without a preview.
    const sent = node('post.mjs', 'send', args.head);
    if (sent.status !== 0) return { text: sent.out, isError: true };
    // Close-out runs only after GitHub took the review. When it cannot run
    // and someone asked for the review in Slack, say so and leave a mark
    // pending shows, rather than end quietly with the asking messages bare.
    const posted = /^posted (\S+): (\S+)$/m.exec(sent.out);
    if (!posted) return { text: `${sent.out}${missedCloseout({ root, roots: roots(), ref: args.pr, head: args.head, now, reason: 'post.mjs send succeeded but printed no "posted <state>: <url>" line to close out from' })}`, isError: false };
    let closed;
    try {
      closed = closeOut({ root, roots: roots(), ref: args.pr, head: args.head, state: posted[1], reviewUrl: posted[2], now, run: (argv) => { const r = exec(argv[0], argv.slice(1), { env }); return { status: r.status, out: r.out }; } });
    } catch (e) {
      return { text: `${sent.out}${missedCloseout({ root, roots: roots(), ref: args.pr, head: args.head, reviewUrl: posted[2], now, reason: `closeOut threw: ${e.message}` })}`, isError: false };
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

function main(argv) {
  // One-shot: what a stale server hands a call to, so it runs this code.
  if (argv[0] === '--call') {
    let args;
    try { args = JSON.parse(argv[2] ?? '{}'); } catch { args = null; }
    const r = args && typeof args === 'object' ? callHere(argv[1], args) : { text: 'hud mcp --call <tool> <json>: the arguments are not a JSON object', isError: true };
    process.stdout.write(`${CALL_MARK}${JSON.stringify(r)}\n`);
    return;
  }
  const started = machineryIdentity();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const out = handle(msg, { started });
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  });
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
