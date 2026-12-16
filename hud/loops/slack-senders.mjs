// slack-senders.mjs — who a Slack ask counts from, for slack-watch. Decides
// which hits become requests: a message a person posted through an app (Slack
// flags it as a bot message though it carries the person's id), an ask in a
// watched team channel from a VIP sender, a mention of the operator there.
// Every rule is the watch file's `senders` block; nothing here names a
// workspace, channel or person.
//
//   "senders": {
//     "apps": "people" | "vip" | "none",     // default "people"
//     "vip": ["<user id>", ...],
//     "groups": ["<user group id>", ...],
//     "group_members_cmd": ["<cmd>", "{group}"],   // prints member ids
//     "github_teams": ["<org>/<team slug>", ...],
//     "ttl_hours": 24
//   }
//
// What it learns is cached under watch/<loop>/senders.json with an expiry:
// whether an author is a person (from their profile's bot and app-user flags,
// never from a name), each group's members, and each GitHub team member's
// Slack id. A group no tool here can resolve, or a team member with no exact
// mapping, counts as empty and is reported; it never fails the pass.
import fs from "node:fs";
import path from "node:path";

export const APPS = ["people", "vip", "none"];
const HOUR = 60 * 60 * 1000;
const USER = /^[UW][A-Z0-9]{2,31}$/;

const readJSON = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
};

/** The senders block with its defaults, and what is wrong with it. */
export function sendersConfig(cfg) {
  const s = cfg?.senders ?? {};
  const errors = [];
  const apps = s.apps ?? "people";
  if (!APPS.includes(apps)) errors.push(`senders.apps must be one of ${APPS.join(", ")}, not ${JSON.stringify(s.apps)}`);
  const list = (k) => (Array.isArray(s[k]) ? s[k].map(String) : []);
  return {
    apps: APPS.includes(apps) ? apps : "people",
    vip: list("vip"),
    groups: list("groups"),
    githubTeams: list("github_teams"),
    groupCmd: Array.isArray(s.group_members_cmd) && s.group_members_cmd.length ? s.group_members_cmd.map(String) : null,
    ttl: (Number(s.ttl_hours) > 0 ? Number(s.ttl_hours) : 24) * HOUR,
    errors,
  };
}

export const cacheFile = (dir) => path.join(dir, "senders.json");
export function loadCache(dir) {
  const c = readJSON(cacheFile(dir));
  return { users: c?.users ?? {}, groups: c?.groups ?? {}, github: c?.github ?? {} };
}
export function saveCache(dir, cache) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cacheFile(dir), `${JSON.stringify(cache, null, 2)}\n`);
}
const fresh = (entry, ttl, now) => entry && now.getTime() - Date.parse(entry.at) < ttl;

/**
 * Whether a profile tool result describes a person: false for a bot or an app
 * user, true when the profile says neither, null when it does not say.
 */
export function personFromProfile(text) {
  const t = String(text ?? "");
  const flag = (name) => {
    const m = new RegExp(`${name}\\W{0,8}(true|yes|false|no)\\b`, "i").exec(t);
    return m ? /^(true|yes)$/i.test(m[1]) : null;
  };
  const bot = flag("is[_ ]bot");
  const app = flag("is[_ ]app[_ ]user");
  if (bot === true || app === true) return false;
  if (bot === false) return true;
  return null;
}

/**
 * A Slack user id for an email from a user-search tool result: only when the
 * result names exactly one user and carries that exact email.
 */
export function userForEmail(text, email) {
  const t = String(text ?? "");
  if (!email || !t.toLowerCase().includes(String(email).toLowerCase())) return null;
  const ids = [...new Set([...t.matchAll(/\b([UW][A-Z0-9]{8,11})\b/g)].map((m) => m[1]))];
  return ids.length === 1 ? ids[0] : null;
}

/**
 * Refreshes what the cache lacks or holds past its expiry, through commands
 * (no model): each group's members via group_members_cmd, each GitHub team's
 * logins and their public emails via gh. Returns what a Slack read still has
 * to answer (emails to map) and the warnings so far.
 *
 *   runCmd(argv) -> Promise<{ status, stdout, stderr }>
 */
export async function refreshCommands(sc, cache, { runCmd, now = new Date() }) {
  const warnings = [];
  for (const g of sc.groups) {
    if (fresh(cache.groups[g], sc.ttl, now)) continue;
    if (!sc.groupCmd) {
      cache.groups[g] = { at: now.toISOString(), members: [], error: "no senders.group_members_cmd to resolve it" };
      continue;
    }
    const r = await runCmd(sc.groupCmd.map((a) => a.replaceAll("{group}", g)));
    const members = r.status === 0 ? String(r.stdout).split(/\s+/).filter((x) => USER.test(x)) : [];
    cache.groups[g] = { at: now.toISOString(), members, ...(r.status === 0 ? {} : { error: String(r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.status}` }) };
  }
  const emails = [];
  for (const team of sc.githubTeams) {
    const [org, slug] = team.split("/");
    if (!org || !slug) {
      warnings.push(`senders.github_teams entry ${JSON.stringify(team)} is not <org>/<team slug>`);
      continue;
    }
    const key = `team:${team}`;
    if (!fresh(cache.github[key], sc.ttl, now)) {
      const r = await runCmd(["gh", "api", `orgs/${org}/teams/${slug}/members`, "--paginate", "--jq", ".[].login"]);
      cache.github[key] = { at: now.toISOString(), logins: r.status === 0 ? String(r.stdout).split(/\s+/).filter(Boolean) : [], ...(r.status === 0 ? {} : { error: String(r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.status}` }) };
    }
    for (const login of cache.github[key].logins) {
      const e = cache.github[`login:${login}`];
      if (fresh(e, sc.ttl, now) && (e.slack || e.reason !== "pending")) continue;
      const r = await runCmd(["gh", "api", `users/${login}`, "--jq", '.email // ""']);
      const email = r.status === 0 ? String(r.stdout).trim() : "";
      if (!email) cache.github[`login:${login}`] = { at: now.toISOString(), slack: null, reason: "no public email on the GitHub profile" };
      else {
        cache.github[`login:${login}`] = { at: now.toISOString(), slack: null, email, reason: "pending" };
        emails.push({ login, email });
      }
    }
  }
  return { emails, warnings };
}

/** Records the Slack reads' answers for the emails refreshCommands asked about. */
export function applyEmailReads(cache, reads, now = new Date()) {
  for (const { login, email, text } of reads) {
    const id = userForEmail(text, email);
    cache.github[`login:${login}`] = { at: now.toISOString(), email, slack: id, ...(id ? {} : { reason: "no single Slack user with that exact email" }) };
  }
}

/** The VIP senders: vip ids, group members and mapped GitHub team members. */
export function vipSet(sc, cache) {
  const out = new Set(sc.vip);
  for (const g of sc.groups) for (const m of cache.groups[g]?.members ?? []) out.add(m);
  for (const team of sc.githubTeams) {
    for (const login of cache.github[`team:${team}`]?.logins ?? []) {
      const id = cache.github[`login:${login}`]?.slack;
      if (id) out.add(id);
    }
  }
  return out;
}

/** Everything a person should hear about: groups that did not resolve, team members not mapped. */
export function senderWarnings(sc, cache) {
  const out = [];
  for (const g of sc.groups) {
    const e = cache.groups[g];
    if (e?.error) out.push(`group ${g} could not be resolved (${e.error}); it counts as empty`);
  }
  for (const team of sc.githubTeams) {
    const e = cache.github[`team:${team}`];
    if (e?.error) out.push(`GitHub team ${team} could not be listed (${e.error}); it counts as empty`);
    const unmapped = (e?.logins ?? []).filter((l) => !cache.github[`login:${l}`]?.slack);
    if (unmapped.length) out.push(`GitHub team ${team}: ${unmapped.length} member(s) with no exact Slack mapping, skipped: ${unmapped.join(", ")}`);
  }
  return out;
}

/** Authors whose person-or-not the cache cannot answer now. */
export function authorsToLookUp(sc, cache, authors, now = new Date()) {
  if (sc.apps === "none") return [];
  return [...new Set(authors)].filter((a) => USER.test(a) && !fresh(cache.users[a], sc.ttl, now));
}

export function applyProfiles(cache, reads, now = new Date()) {
  for (const { user, text } of reads) cache.users[user] = { at: now.toISOString(), person: personFromProfile(text) };
}

/**
 * Whether one search hit counts as an ask, and why not when it does not.
 *
 *   hit     { from, bot, text }        bot: the detector's flag, "yes" | "no"
 *   search  the hit's search entry     from: "vip", mentions: true
 *   raw     the message's own text, when read
 */
export function admits(hit, search, { sc, cache, vips, self }) {
  const author = hit.from;
  const vip = vips.has(author);
  if (search?.from === "vip" && !vip) {
    const text = String(hit.raw ?? hit.text ?? "");
    const mentioned = search.mentions === true && (text.includes(`<@${self}>`) || sc.groups.some((g) => text.includes(`<!subteam^${g}`)));
    if (!mentioned) return { ok: false, why: "not from a VIP sender" };
  }
  if (hit.bot === "yes") {
    if (sc.apps === "none") return { ok: false, why: "an app message, and senders.apps is none" };
    if (sc.apps === "vip" && !vip) return { ok: false, why: "an app message from a sender who is not a VIP" };
    if (sc.apps === "people" && !vip) {
      const person = cache.users[author]?.person;
      if (person !== true) return { ok: false, why: person === false ? "posted by a bot or app user" : "could not tell from the profile whether the author is a person" };
    }
  }
  return { ok: true };
}
