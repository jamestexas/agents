// viewer.mjs: who the operator is, when it is not whoever the GitHub token belongs to.
//
// The review scripts decide "mine" (my reviews, threads awaiting me, whether
// I already posted at this head) from the operator's login. By default that is
// the token's login (`gh api user`, GraphQL `viewer`). A token minted for an
// app makes that the app, or makes `gh api user` fail outright. HUD_OPERATOR
// names the person instead:
//
//   HUD_OPERATOR=octo-cat
//
// Set, it wins over the token's login everywhere. Unset, nothing changes. A
// value that is not a GitHub login is refused rather than ignored, because
// falling back to the token's login is the silent wrong answer this prevents.
// hud/operator.mjs reads the same variable for the HUD; this repository's two
// licences keep them separate files, and the variable is the contract.

import { runGh } from './gh-run.mjs';

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** The operator's login from HUD_OPERATOR, or null when unset. Throws on a value that is not a login. */
export function operatorLogin(env = process.env) {
  const v = String(env.HUD_OPERATOR ?? '').trim();
  if (!v) return null;
  if (!LOGIN.test(v)) throw new Error(`HUD_OPERATOR=${JSON.stringify(v)} is not a GitHub login`);
  return v;
}

/**
 * The operator's login: HUD_OPERATOR when set, else the token's own login
 * through `gh api user`; null when neither answers.
 */
export function viewerLogin({ env = process.env, gh = runGh } = {}) {
  const op = operatorLogin(env);
  if (op) return op;
  const r = gh(['api', 'user', '--jq', '.login']);
  const login = String(r?.stdout ?? '').trim();
  return r?.status === 0 && login ? login : null;
}
