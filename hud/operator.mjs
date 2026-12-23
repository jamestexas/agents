// operator.mjs: who "me" is, when it is not whoever the GitHub token belongs to.
//
// The HUD decides "mine" in several places: review requests for me, my last
// review, replies since it, the follow-up timeline. By default "me" is the
// token's own login (GraphQL `viewer`, and `@me` in a search). A token minted
// for an app, rather than a person, makes that the app, and every one of those
// decisions silently goes wrong. HUD_OPERATOR names the person instead:
//
//   HUD_OPERATOR=octo-cat
//
// When it is set, every GraphQL answer's `viewer.login` reads as that login,
// and `:@me` in a search query (review-requested:@me, author:@me) is
// rewritten to it. Unset, nothing changes. A value that is not a GitHub login
// is refused rather than ignored: falling back to the token's login would be
// the silent wrong answer this exists to prevent.
//
// skills/review/scripts/viewer.mjs reads the same variable for the review
// scripts. The two are separate because hud/ imports nothing from outside
// itself (hud/docs/LICENSING.md); the environment variable is the contract.

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** The operator's login from HUD_OPERATOR, or null when unset. Throws on a value that is not a login. */
export function operator(env = process.env) {
  const v = String(env.HUD_OPERATOR ?? "").trim();
  if (!v) return null;
  if (!LOGIN.test(v)) throw new Error(`HUD_OPERATOR=${JSON.stringify(v)} is not a GitHub login`);
  return v;
}

/** A GraphQL `data` object with `viewer.login` read as the operator, when one is set. */
export function asOperator(data, env = process.env) {
  const op = operator(env);
  if (!op || !data || typeof data !== "object" || !data.viewer || typeof data.viewer !== "object") return data;
  return { ...data, viewer: { ...data.viewer, login: op } };
}

/** A search query with each `:@me` qualifier naming the operator, when one is set. */
export function withOperator(q, env = process.env) {
  const op = operator(env);
  return op ? String(q).replace(/:@me(?=$|[\s)])/g, `:${op}`) : q;
}
