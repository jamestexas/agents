// How often a page polls a card: the default, and what a stanza's `refresh`
// may say. The registry reads both and the `cmd` kind reads the default. They
// were in the registry, which imports every kind, so the `cmd` kind and the
// registry imported each other.

/** Seconds between a page's polls of a card that declares no `refresh`. */
export const DEFAULT_REFRESH_S = 60;

/**
 * A `refresh` value in seconds: a whole number of seconds or minutes, `"15s"`
 * or `"2m"`, at least one second. Anything else — a bare number, a fraction,
 * a word — is null, and the card is misconfigured rather than polled at a
 * cadence nobody wrote.
 */
export function parseRefresh(v) {
  const m = typeof v === "string" ? /^([1-9][0-9]*)([sm])$/.exec(v) : null;
  if (!m) return null;
  return Number(m[1]) * (m[2] === "m" ? 60 : 1);
}
