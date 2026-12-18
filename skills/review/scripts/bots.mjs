// Whether a review, comment or activity item came from a bot: the context's
// own is_bot flag, an activity item's `bot`, or a login that names a bot or app.
// One definition, so the review state and the posting gates agree on who
// counts as a person.
//
// The login rule is data, ../data/checks.json, shared with the hud's
// pull-request command, which reads the same file: a login ending with one of
// `bot_login_suffixes`, or beginning with one of `bot_login_names` followed by
// a word boundary, case ignored.
import fs from 'node:fs';

const RULES = JSON.parse(fs.readFileSync(new URL('../data/checks.json', import.meta.url), 'utf8'));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const BOT_LOGIN_RE = new RegExp(`((${RULES.bot_login_suffixes.map(esc).join('|')})$|^(${RULES.bot_login_names.map(esc).join('|')})\\b)`, 'i');
export const isBotLogin = (login) => BOT_LOGIN_RE.test(login ?? '');
export const isBot = (item) => item?.is_bot === true || item?.bot === true || isBotLogin(item?.author);
