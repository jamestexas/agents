// post-job.mjs — review_post's send, run as a detached job, and what it came to.
//
// `post.mjs send --background` can sit in the approval gate's wait for up to
// the policy's approve_gate_pending_max_min (240 minutes by default) while a
// check is still pending, far past the ~120s an MCP client waits on a tool
// call. So hud mcp starts the send as a detached job
// (`node hud/mcp.mjs --post-job <run>`) and answers at once; this module is the
// record of that job and the reading of its outcome.
//
// Files, all under the run's work/ directory:
//   post.job.json         the job: pr, head, pid, started, log, stderr. Written
//                         only by the process that starts the job.
//   post.job.log          post.mjs send's stdout
//   post.job.stderr       post.mjs send's stderr
//   post.job.result.json  written only by the job when it ends: exit, signal,
//                         ended, and the tool text (send's output and close-out)
//   post.gate.json        post.mjs's own record of the approval gate; read here,
//                         never written, and only when it is newer than the job
//
// Two writers, two files, so neither can overwrite what the other recorded.
// Everything here is hud's own: nothing is imported from outside hud/.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON } from './readjson.mjs';

export const JOB_SCHEMA = 'hud.post-job/1';

/** The job's files under a review run. */
export function jobFiles(run) {
  const w = path.join(run, 'work');
  return {
    record: path.join(w, 'post.job.json'),
    result: path.join(w, 'post.job.result.json'),
    log: path.join(w, 'post.job.log'),
    stderr: path.join(w, 'post.job.stderr'),
    gate: path.join(w, 'post.gate.json'),
    payload: path.join(w, 'post.payload.json'),
  };
}

/** Writes JSON whole (temp file, then rename), so a reader never sees half of it. */
export function writeJSONAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** true while a process with this pid exists (EPERM: it exists, not ours). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** The last n non-empty lines of a file, or '' when it is missing or empty. */
export function tail(file, n = 20) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  return text.split('\n').filter((l) => l.trim()).slice(-n).join('\n');
}

/**
 * The approval gate's names and wait from the policy frontmatter
 * (<root>/review-policy.md): approve_gate_check and approve_gate_block_checks,
 * a bare name or a [list], quoted or not. Read for the "waiting on" reply only;
 * post.mjs reads the policy itself for every decision. These are not all the
 * gate waits on: it also waits on the PR's required checks (bar review-gated
 * ones), so the reply names them as a class beside these.
 */
export function gateChecks(root) {
  let text = '';
  try { text = fs.readFileSync(path.join(root, 'review-policy.md'), 'utf8'); } catch { return { checks: [], waitMin: null }; }
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return { checks: [], waitMin: null };
  const unquote = (v) => v.trim().replace(/^(["'])(.*)\1$/, '$2');
  const names = (v) => (/^\[.*\]$/.test(v.trim()) ? (v.trim().slice(1, -1).match(/"[^"]*"|'[^']*'|[^,]+/g) ?? []) : [v]).map(unquote).filter(Boolean);
  const checks = [];
  let waitMin = 240;
  for (const line of fm[1].split('\n')) {
    const m = line.match(/^(\w+):\s*(.*?)\s*(#.*)?$/);
    if (!m) continue;
    if (m[1] === 'approve_gate_check' || m[1] === 'approve_gate_block_checks') checks.push(...names(m[2]));
    // The job sends with --background, so its wait is the pending maximum.
    else if (m[1] === 'approve_gate_pending_max_min' && unquote(m[2]) !== '' && Number.isFinite(Number(unquote(m[2])))) waitMin = Number(unquote(m[2]));
  }
  return { checks, waitMin: checks.length ? waitMin : null };
}

/** post.gate.json when post.mjs wrote it during this job (not left by an earlier send). */
function gateOf(files, started) {
  let st;
  try { st = fs.statSync(files.gate); } catch { return null; }
  const since = Date.parse(started ?? '');
  if (Number.isFinite(since) && st.mtimeMs < since - 1000) return null;
  return readJSON(files.gate) ?? null;
}

const gateLine = (gate) => {
  if (!gate) return 'gate: none recorded';
  if (gate.event === 'held') return `gate: held: ${gate.reason ?? 'no reason recorded'}`;
  return gate.approve ? `gate: passed${gate.head ? ` at ${gate.head}` : ''}` : `gate: APPROVE posted as ${gate.event ?? 'COMMENT'}: ${gate.reason ?? 'no reason recorded'}`;
};

/**
 * What the run's post job came to.
 * @returns {{state: 'none'|'running'|'posted'|'downgraded'|'held'|'failed', job?: object, result?: object, gate?: object, url?: string}}
 */
export function jobStatus(run, { alive = pidAlive } = {}) {
  const files = jobFiles(run);
  const job = readJSON(files.record);
  if (!job) return { state: 'none' };
  const result = readJSON(files.result);
  const gate = gateOf(files, job.started);
  if (!result) {
    // pid null: the starter has not recorded it yet, a moment after spawning.
    if (job.pid == null || alive(job.pid)) return { state: 'running', job, gate };
    return { state: 'failed', job, gate };
  }
  const posted = /^posted (\S+): (\S+)$/m.exec(String(result.text ?? ''));
  if (result.exit === 0) {
    if (gate && gate.approve === false && gate.event !== 'held') return { state: 'downgraded', job, result, gate, url: posted?.[2] };
    return { state: 'posted', job, result, gate, url: posted?.[2] };
  }
  if (gate?.event === 'held') return { state: 'held', job, result, gate };
  return { state: 'failed', job, result, gate };
}

/**
 * The tool reply for a job status. Running says what it waits on (the gate's
 * checks when the staged event is an APPROVE and the policy gates it);
 * a failure always carries the exit code, the stderr tail and the gate.
 */
export function statusText(st, { ref, root, files }) {
  const { job, result, gate } = st;
  if (st.state === 'none') return { text: `no post job for ${ref}; review_post starts one`, isError: false };
  if (st.state === 'running') {
    const payload = readJSON(files.payload);
    const { checks, waitMin } = gateChecks(root);
    const head = `pid ${job.pid ?? 'starting'}, started ${job.started}`;
    const first = payload?.event === 'APPROVE' && checks.length
      // The policy's names are not the whole gate: it also waits on the PR's
      // required checks (bar review-gated ones), which only post.mjs resolves.
      ? `posting; waiting on the approval gate (required checks and ${checks.join(', ')}) (${head}; the gate waits up to ${waitMin} min for checks still pending: a failing one posts a COMMENT, and one still pending then holds the post)`
      : `posting; still running (${head})`;
    return { text: `${first}\nreview_post_status ${ref} reports the outcome. Log: ${job.log}, stderr: ${job.stderr}`, isError: false };
  }
  if (st.state === 'posted') return { text: String(result.text ?? `posted: ${st.url ?? 'no url printed'}`), isError: false };
  if (st.state === 'downgraded') return { text: `downgraded: APPROVE posted as ${gate.event ?? 'COMMENT'} (${st.url ?? 'no url printed'}): ${gate.reason ?? 'no reason recorded'}\n\n${result.text ?? ''}`.trimEnd(), isError: false };
  if (st.state === 'held') return { text: `held, nothing posted: ${gate.reason ?? 'no reason recorded'}. The run stays rendered; review_post again later.\n\n${result.text ?? ''}`.trimEnd(), isError: true };
  // failed
  const errTail = tail(job.stderr) || 'stderr empty';
  if (!result) {
    const out = tail(job.log, 5);
    const posted = /^posted (\S+): (\S+)$/m.exec(out);
    const known = posted ? `the log shows it posted ${posted[1]}: ${posted[2]}, but close-out did not run` : 'whether the review posted is not known, so check the PR';
    return { text: `post failed (exit none): the post job (pid ${job.pid}) ended without recording a result; it was killed or crashed. ${known}.\nstderr (${job.stderr}):\n${errTail}\n${gateLine(gate)}`, isError: true };
  }
  const exit = result.signal ? `signal ${result.signal}` : `exit ${result.exit ?? 'none'}`;
  const posted = /^posted (\S+): (\S+)$/m.exec(String(result.text ?? ''));
  const what = posted ? `, though it printed posted ${posted[1]}: ${posted[2]}` : '';
  return { text: `post failed (${exit})${what}.\nstderr (${job.stderr}):\n${errTail}\n${gateLine(gate)}${result.error ? `\n${result.error}` : ''}`, isError: true };
}
