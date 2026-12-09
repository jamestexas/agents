// Whether a review, comment or activity item came from a bot: the context's
// own is_bot flag, an activity item's `bot`, or a login that names a bot or app.
// One definition, so the review state and the posting gates agree on who
// counts as a person.
export const BOT_LOGIN_RE = /(-app$|\[bot\]$|^(reviewbot|autorev|depthfirst|github-actions|dependabot)\b)/i;
export const isBotLogin = (login) => BOT_LOGIN_RE.test(login ?? '');
export const isBot = (item) => item?.is_bot === true || item?.bot === true || isBotLogin(item?.author);
