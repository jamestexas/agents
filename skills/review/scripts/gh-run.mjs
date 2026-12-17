// The one way the review scripts call gh and read what it printed.
//
// Node's spawnSync caps stdout at 1 MiB by default and, past it, kills the
// child and returns status null with error ENOBUFS. A REST page of check runs
// on a busy commit is larger than that (73 runs came to 1.7 MB), so every
// read used to fail there, and fail as a bare "exit null". The buffer here is
// far past any page gh returns, and a spawn error is named in stderr.
import { spawnSync } from 'node:child_process';

export const GH_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Run gh with args. Returns {status, stdout, stderr}; when the spawn itself
 * failed (ENOBUFS, ETIMEDOUT, ENOENT) the error's code and message are
 * appended to stderr and status is never 0.
 */
export function runGh(args, { input, env, timeout = 60000, maxBuffer = GH_MAX_BUFFER } = {}) {
  const r = spawnSync('gh', args, { encoding: 'utf8', input, timeout, maxBuffer, ...(env ? { env: { ...process.env, ...env } } : {}) });
  const err = r.error ? `gh: ${r.error.code ?? 'error'}: ${r.error.message}` : '';
  const stderr = [r.stderr ?? '', err].filter(Boolean).join('\n');
  return { status: r.error ? (r.status || 1) : r.status, stdout: r.stdout ?? '', stderr };
}
