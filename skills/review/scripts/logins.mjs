// logins.mjs — whether a piece of text names a person. One matcher for every
// check that asks "does this body acknowledge @login": a substring check
// (`body.includes(login)`) lets @annette acknowledge ann, and a case-sensitive
// one misses @Ann.
//
// The match is bounded on both sides and case-insensitive (GitHub logins are):
//   - before the @ (or the bare login): start of text or a character that
//     cannot be part of a login or an address, so `x@ann.example` is not a
//     mention of ann;
//   - after the login: anything that cannot continue a login (letters,
//     digits, `_`, `-`), and not `[bot]`, so @ann does not match @annette,
//     @ann-b or @ann[bot].
//
// By default the @ is required. `{ at: false }` also accepts the bare login,
// still bounded. It covers what followup.mjs's `names` accepts (optional @,
// bounded, case-insensitive) and every legitimate match of post.mjs's
// case-sensitive substring checks, and adds case-insensitivity to the
// latter. The one thing both accept that this does not: the login right
// after a word character and an @, as in an address (`x@ann.example`).
//
// Swap-in note (call sites not changed here): post.mjs's
// `body.includes(who)` checks and followup.mjs's `names` can both become
// `mentions(body, who, { at: false })`; `mentions(body, who)` is the
// stricter form for a required @-acknowledgment.

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The regex mentions() uses, for callers that need it directly. */
export function mentionRe(login, { at = true } = {}) {
  const who = escapeRe(login);
  return new RegExp(`(?:^|[^\\w@-])${at ? '@' : '@?'}${who}(?![\\w-]|\\[bot\\])`, 'i');
}

/**
 * Whether `text` mentions `login`.
 * @param {string} text
 * @param {string} login
 * @param {{at?: boolean}} [opts] at: false also accepts the bare login
 * @returns {boolean}
 */
export function mentions(text, login, opts = {}) {
  if (typeof login !== 'string' || !login.trim()) return false;
  if (text === null || text === undefined) return false;
  return mentionRe(login.trim().replace(/^@/, ''), opts).test(String(text));
}

/**
 * The logins `text` does not mention, deduplicated case-insensitively, in the
 * order given: the check to run on the final outgoing body, after rendering.
 * @param {string} text
 * @param {string[]} logins
 * @param {{at?: boolean}} [opts]
 * @returns {string[]}
 */
export function missingMentions(text, logins = [], opts = {}) {
  const seen = new Set();
  const out = [];
  for (const who of logins) {
    const k = String(who ?? '').toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    if (!mentions(text, who, opts)) out.push(who);
  }
  return out;
}
