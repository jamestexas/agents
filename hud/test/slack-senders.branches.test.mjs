// Who a Slack ask counts from: the senders block, the VIP set, the command
// refresh and the admit rule, one behaviour per test. Each asserts the
// decision or what the cache and warnings say, never how. The end-to-end
// scenarios live in slack-watch-senders.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";

import { admits, applyEmailReads, personFromProfile, refreshCommands, senderWarnings, sendersConfig, userForEmail, vipSet } from "../loops/slack-senders.mjs";

const NOW = new Date("2026-06-17T10:00:00Z");
const HOUR = 60 * 60 * 1000;
const emptyCache = () => ({ users: {}, groups: {}, github: {} });
/** A command stub: answers[argv joined by spaces] -> { status, stdout, stderr }, else exit 0 with nothing. */
const cmds = (answers = {}) => {
  const calls = [];
  const fn = async (argv) => {
    calls.push(argv.join(" "));
    return answers[argv.join(" ")] ?? { status: 0, stdout: "", stderr: "" };
  };
  fn.calls = calls;
  return fn;
};

// ----------------------------------------------------------- sendersConfig

test("sendersConfig: an unknown apps value is reported", () => {
  assert.deepEqual(sendersConfig({ senders: { apps: "all" } }).errors, ['senders.apps must be one of people, vip, none, not "all"']);
});

test("sendersConfig: an unknown apps value falls back to people", () => {
  assert.equal(sendersConfig({ senders: { apps: "all" } }).apps, "people");
});

test("sendersConfig: a positive ttl_hours sets the cache's expiry", () => {
  assert.equal(sendersConfig({ senders: { ttl_hours: 2 } }).ttl, 2 * HOUR);
});

// ------------------------------------------------- personFromProfile, email

test("personFromProfile: no profile at all does not say", () => {
  assert.equal(personFromProfile(null), null);
});

test("userForEmail: no result at all maps no one", () => {
  assert.equal(userForEmail(null, "sam@example.com"), null);
});

test("userForEmail: a result that does not carry the email maps no one", () => {
  assert.equal(userForEmail("U_AAAAAAAA0 other@example.com", "sam@example.com"), null);
});

test("applyEmailReads: an email no single user carries is recorded unmapped, with why", () => {
  const cache = emptyCache();
  applyEmailReads(cache, [{ login: "sam", email: "sam@example.com", text: "no users found" }], NOW);
  assert.equal(cache.github["login:sam"].reason, "no single Slack user with that exact email");
});

// --------------------------------------------------------- refreshCommands

const sc = (over = {}) => ({ ...sendersConfig({}), ...over });

test("refreshCommands: a group still fresh in the cache is not asked again", async () => {
  const cache = emptyCache();
  cache.groups.S_G = { at: NOW.toISOString(), members: ["U_AAA"] };
  const run = cmds();
  await refreshCommands(sc({ groups: ["S_G"], groupCmd: ["members", "{group}"] }), cache, { runCmd: run, now: NOW });
  assert.deepEqual(run.calls, []);
});

test("refreshCommands: a group command that fails records the group empty, with its error", async () => {
  const cache = emptyCache();
  await refreshCommands(sc({ groups: ["S_G"], groupCmd: ["members", "{group}"] }), cache, { runCmd: cmds({ "members S_G": { status: 2, stdout: "", stderr: "no such group\n" } }), now: NOW });
  assert.deepEqual(cache.groups.S_G, { at: NOW.toISOString(), members: [], error: "no such group" });
});

test("refreshCommands: a group command that fails silently is named by its exit code", async () => {
  const cache = emptyCache();
  await refreshCommands(sc({ groups: ["S_G"], groupCmd: ["members", "{group}"] }), cache, { runCmd: cmds({ "members S_G": { status: 3, stdout: "", stderr: "" } }), now: NOW });
  assert.equal(cache.groups.S_G.error, "exit 3");
});

test("refreshCommands: a GitHub team entry that is not org/slug is warned of", async () => {
  const { warnings } = await refreshCommands(sc({ githubTeams: ["owners"] }), emptyCache(), { runCmd: cmds(), now: NOW });
  assert.deepEqual(warnings, ['senders.github_teams entry "owners" is not <org>/<team slug>']);
});

test("refreshCommands: a team that cannot be listed records no logins, with its error", async () => {
  const cache = emptyCache();
  const run = cmds({ "gh api orgs/o/teams/t/members --paginate --jq .[].login": { status: 1, stdout: "HTTP 404", stderr: "" } });
  await refreshCommands(sc({ githubTeams: ["o/t"] }), cache, { runCmd: run, now: NOW });
  assert.deepEqual(cache.github["team:o/t"], { at: NOW.toISOString(), logins: [], error: "HTTP 404" });
});

test("refreshCommands: a team listing that fails silently is named by its exit code", async () => {
  const cache = emptyCache();
  const run = cmds({ "gh api orgs/o/teams/t/members --paginate --jq .[].login": { status: 4, stdout: "", stderr: "" } });
  await refreshCommands(sc({ githubTeams: ["o/t"] }), cache, { runCmd: run, now: NOW });
  assert.equal(cache.github["team:o/t"].error, "exit 4");
});

test("refreshCommands: a member already mapped and fresh is not looked up again", async () => {
  const cache = emptyCache();
  cache.github["team:o/t"] = { at: NOW.toISOString(), logins: ["sam"] };
  cache.github["login:sam"] = { at: NOW.toISOString(), slack: "U_SAM0000001" };
  const run = cmds();
  await refreshCommands(sc({ githubTeams: ["o/t"] }), cache, { runCmd: run, now: NOW });
  assert.deepEqual(run.calls, []);
});

test("refreshCommands: a fresh member still pending a Slack answer is looked up again", async () => {
  const cache = emptyCache();
  cache.github["team:o/t"] = { at: NOW.toISOString(), logins: ["sam"] };
  cache.github["login:sam"] = { at: NOW.toISOString(), slack: null, email: "sam@example.com", reason: "pending" };
  const run = cmds({ 'gh api users/sam --jq .email // ""': { status: 0, stdout: "sam@example.com\n", stderr: "" } });
  const { emails } = await refreshCommands(sc({ githubTeams: ["o/t"] }), cache, { runCmd: run, now: NOW });
  assert.deepEqual(emails, [{ login: "sam", email: "sam@example.com" }]);
});

test("refreshCommands: a profile lookup that fails records no public email", async () => {
  const cache = emptyCache();
  cache.github["team:o/t"] = { at: NOW.toISOString(), logins: ["sam"] };
  await refreshCommands(sc({ githubTeams: ["o/t"] }), cache, { runCmd: cmds({ 'gh api users/sam --jq .email // ""': { status: 1, stdout: "", stderr: "x" } }), now: NOW });
  assert.equal(cache.github["login:sam"].reason, "no public email on the GitHub profile");
});

// ------------------------------------------------------ vipSet, warnings

test("vipSet: a group the cache has not resolved adds no one", () => {
  assert.deepEqual([...vipSet(sc({ vip: ["U_VIP"], groups: ["S_G"] }), emptyCache())], ["U_VIP"]);
});

test("vipSet: a team the cache has not listed adds no one", () => {
  assert.deepEqual([...vipSet(sc({ githubTeams: ["o/t"] }), emptyCache())], []);
});

test("senderWarnings: a team that could not be listed is reported", () => {
  const cache = emptyCache();
  cache.github["team:o/t"] = { at: NOW.toISOString(), logins: [], error: "HTTP 404" };
  assert.deepEqual(senderWarnings(sc({ githubTeams: ["o/t"] }), cache), ["GitHub team o/t could not be listed (HTTP 404); it counts as empty"]);
});

test("senderWarnings: a team the cache has never listed warns of nothing", () => {
  assert.deepEqual(senderWarnings(sc({ githubTeams: ["owners"] }), emptyCache()), []);
});

// ------------------------------------------------------------------ admits

const ctx = (over = {}) => ({ sc: sc(), cache: emptyCache(), vips: new Set(), self: "U_ME", ...over });

test("admits: a VIP-only search reads the detector's text when the message was not read", () => {
  assert.equal(admits({ from: "U_A", bot: "no", text: "<@U_ME> o/r#9" }, { from: "vip", mentions: true }, ctx()).ok, true);
});

test("admits: a VIP-only search with no text at all is not from a VIP", () => {
  assert.deepEqual(admits({ from: "U_A", bot: "no" }, { from: "vip", mentions: true }, ctx()), { ok: false, why: "not from a VIP sender" });
});

test("admits: a VIP-only search admits a mention of the operator's group", () => {
  assert.equal(admits({ from: "U_A", bot: "no", raw: "<!subteam^S_G> o/r#9" }, { from: "vip", mentions: true }, ctx({ sc: sc({ groups: ["S_G"] }) })).ok, true);
});

test("admits: with apps vip, an app message from someone not a VIP is refused", () => {
  assert.deepEqual(admits({ from: "U_A", bot: "yes", text: "o/r#9" }, {}, ctx({ sc: sc({ apps: "vip" }) })), { ok: false, why: "an app message from a sender who is not a VIP" });
});

test("admits: with apps vip, an app message from a VIP is admitted", () => {
  assert.equal(admits({ from: "U_A", bot: "yes", text: "o/r#9" }, {}, ctx({ sc: sc({ apps: "vip" }), vips: new Set(["U_A"]) })).ok, true);
});

test("admits: with apps people, an app message whose author's profile did not say is refused", () => {
  assert.deepEqual(admits({ from: "U_A", bot: "yes", text: "o/r#9" }, {}, ctx()), { ok: false, why: "could not tell from the profile whether the author is a person" });
});
