// slack-watch: who an ask counts from (senders), refs read from the message
// itself, a channel watch for VIP asks, and close-out per asking message.
// Claude (detector and reader), gh, the hud CLI and every command are
// stubbed; every tree is a temp dir. Nothing here reaches Slack or GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, detectorArgv, discover, refsIn } from "../loops/slack-watch.mjs";
import { personFromProfile, userForEmail } from "../loops/slack-senders.mjs";
import { addSource, closeOut, closeoutFor } from "../review-sources.mjs";
import { main, pending } from "../loop.mjs";

const NOW = new Date("2026-12-02T00:00:00Z");
const MSG = "1765300000.000100";
const BASE = { self: "U0000000009", loop: "reviews", github: "me-gh", teams: ["owner/our-team"], notify: ["notify-me", "{text}"] };
const DMS = { id: "dms", keywords: ["github.com/", "/pull/"], channel_types: "im,mpim" };
const TEAM = { id: "team-asks", channels: ["C0000000001"], from: "vip", keywords: ["github.com/", "/pull/"] };

function tree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-senders-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const hitLine = (h) => `HIT source=${h.source} channel=${h.channel} ts=${h.ts} thread=- from=${h.from} bot=${h.bot ?? "no"} class=request text=${h.text}`;

/**
 * A claude stub: the detector call answers `hits`; the reader call answers
 * each requested read from `messages` (by channel+ts) and `profiles` (by
 * user), as stream-json, the way `claude -p --output-format stream-json`
 * reports tool calls and their results.
 */
function claude({ hits = [], messages = {}, profiles = {}, users = {} } = {}) {
  const calls = { detector: [], reader: [] };
  const fn = async (argv) => {
    if (!argv.includes("stream-json")) {
      calls.detector.push(argv);
      return { status: 0, stdout: hits.map(hitLine).join("\n") };
    }
    calls.reader.push(argv);
    const reads = JSON.parse(argv.at(-1).split("\nCalls: ")[1]);
    const lines = [];
    reads.forEach((x, i) => {
      const id = `t${i}`;
      const text = x.input.user_id !== undefined ? profiles[x.input.user_id] : x.input.message_ts !== undefined ? messages[`${x.input.channel_id}:${x.input.message_ts}`] : users[x.input.keywords?.[0]];
      lines.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: x.tool, input: x.input }] } }));
      if (text !== undefined) lines.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } }));
    });
    lines.push(JSON.stringify({ type: "result", result: "DONE" }));
    return { status: 0, stdout: lines.join("\n") };
  };
  fn.calls = calls;
  return fn;
}
const PERSON = "Profile\nIs Bot: false\nIs App User: false";
const BOT = "Profile\nis_bot: true";
const cmd = (map = {}) => async (argv) => {
  const k = argv.join(" ");
  for (const [p, out] of Object.entries(map)) if (k.includes(p)) return { status: 0, stdout: out, stderr: "" };
  return { status: 1, stdout: "", stderr: "not stubbed" };
};

// ------------------------------------------------------------ senders

test("an app message from a person is an ask with apps: people; from a bot user it is not; apps: none leaves app messages out", async (t) => {
  const run = async (apps, author, profile) => {
    const root = tree(t);
    const c = claude({ hits: [{ source: "dms", channel: "D0000000001", ts: MSG, from: author, bot: "yes", text: "please review" }], messages: { [`D0000000001:${MSG}`]: "please review https://github.com/owner/repo/pull/123" }, profiles: { [author]: profile } });
    const items = await discover({ root, config: { ...BASE, searches: [DMS], senders: { apps } }, name: "w", runClaude: c, runCmd: cmd(), now: NOW });
    return { items, c };
  };
  let { items, c } = await run("people", "U0000000001", PERSON);
  assert.deepEqual(items.map((i) => i.refs), ["owner/repo#123"]);
  assert.match(c.calls.detector[0].at(-1), /"include_bots":true/, "the search asks for app messages");
  ({ items } = await run("people", "U0000000002", BOT));
  assert.deepEqual(items, [], "a bot user's message is not an ask");
  ({ items, c } = await run("none", "U0000000001", PERSON));
  assert.deepEqual(items, []);
  assert.match(c.calls.detector[0].at(-1), /"include_bots":false/);
});

test("a person's profile is looked up once and cached; a later pass asks Slack nothing about them", async (t) => {
  const root = tree(t);
  const hits = [{ source: "dms", channel: "D0000000001", ts: MSG, from: "U0000000001", bot: "yes", text: "x" }];
  const cfg = { ...BASE, searches: [DMS] };
  const c1 = claude({ hits, profiles: { U0000000001: PERSON } });
  await discover({ root, config: cfg, name: "w", runClaude: c1, runCmd: cmd(), now: NOW });
  assert.match(c1.calls.reader[0].at(-1), /slack_read_user_profile/);
  const c2 = claude({ hits: [{ ...hits[0], ts: "1765300001.000100" }] });
  await discover({ root, config: cfg, name: "w", runClaude: c2, runCmd: cmd(), now: new Date(NOW.getTime() + 3600_000) });
  assert.doesNotMatch(c2.calls.reader[0].at(-1), /slack_read_user_profile/, "cached: only the message is read");
});

test("a channel watch admits a VIP from a group; a non-VIP only when it mentions you and mentions is on", async (t) => {
  const go = async (search, hits, messages) => {
    const root = tree(t);
    const config = { ...BASE, searches: [search], senders: { groups: ["S0000000001"], group_members_cmd: ["members", "{group}"] } };
    return discover({ root, config, name: "w", runClaude: claude({ hits, messages }), runCmd: cmd({ "members S0000000001": "U0000000001\nU0000000003\n" }), now: NOW });
  };
  const vip = { source: "team-asks", channel: "C0000000001", ts: MSG, from: "U0000000001", text: "please review" };
  const other = { source: "team-asks", channel: "C0000000001", ts: "1765300002.000100", from: "U0000000002", text: "please review" };
  const messages = { [`C0000000001:${MSG}`]: "https://github.com/owner/repo/pull/1", "C0000000001:1765300002.000100": "<@U0000000009> https://github.com/owner/repo/pull/2" };
  assert.deepEqual((await go(TEAM, [vip, other], messages)).map((i) => i.refs), ["owner/repo#1"], "the non-VIP is left out");
  assert.deepEqual((await go({ ...TEAM, mentions: true }, [vip, other], messages)).map((i) => i.refs), ["owner/repo#1", "owner/repo#2"], "a mention of you counts with mentions on");
});

test("a group that cannot be resolved is reported in hud loop list, and the loop stays ok", async (t) => {
  const root = tree(t);
  fs.mkdirSync(path.join(root, "loops"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops", "w.json"), JSON.stringify({ schema: "hud.loop/1", every: "5m", discover: ["true"], act: { cmd: ["true"] }, done: { file: "watch/w/done/{key}.json" } }));
  await discover({ root, config: { ...BASE, searches: [TEAM], senders: { groups: ["S0000000001"] } }, name: "w", runClaude: claude(), runCmd: cmd(), now: NOW });
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (s) => (out.push(String(s)), true);
  try {
    await main(["list"], root);
  } finally {
    process.stdout.write = write;
  }
  const text = out.join("");
  assert.match(text, /^w\s+ok /m);
  assert.match(text, /warning: group S0000000001 could not be resolved .* counts as empty/);
});

test("GitHub team members map to Slack users only by an exact email match; the rest are reported", async (t) => {
  const root = tree(t);
  const runCmd = cmd({ "orgs/owner/teams/team-slug/members": "alice\nbob\n", "users/alice": "alice@example.test\n", "users/bob": "\n" });
  const c = claude({ users: { "alice@example.test": "Alice U0000000011 alice@example.test" } });
  await discover({ root, config: { ...BASE, searches: [TEAM], senders: { github_teams: ["owner/team-slug"] } }, name: "w", runClaude: c, runCmd, now: NOW });
  const cache = JSON.parse(fs.readFileSync(path.join(root, "watch", "w", "senders.json"), "utf8"));
  assert.equal(cache.github["login:alice"].slack, "U0000000011");
  assert.equal(cache.github["login:bob"].slack, null);
  const w = JSON.parse(fs.readFileSync(path.join(root, "loops", "w", "discover-warnings.json"), "utf8")).warnings;
  assert.ok(w.some((x) => /1 member\(s\) with no exact Slack mapping, skipped: bob/.test(x)), w.join("\n"));
  assert.equal(userForEmail("Alice U0000000011 U0000000012 alice@example.test", "alice@example.test"), null, "two users: no mapping");
});

test("personFromProfile reads the bot and app-user flags, never a name", () => {
  assert.equal(personFromProfile("is_bot: false"), true);
  assert.equal(personFromProfile('{"is_bot": true}'), false);
  assert.equal(personFromProfile("Is Bot: No\nIs App User: Yes"), false);
  assert.equal(personFromProfile("Display name: Build Bot"), null, "a name says nothing");
});

// ------------------------------------------------------------ refs

test("refs come from the message as read, not the detector's shortened echo", async (t) => {
  const root = tree(t);
  const c = claude({ hits: [{ source: "dms", channel: "D0000000001", ts: MSG, from: "U0000000001", text: "can you look at these five" }], messages: { [`D0000000001:${MSG}`]: "<https://github.com/owner/repo/pull/1|owner/repo#1> owner/other#2 https://github.com/owner/repo/pull/3 owner/repo#4 https://github.com/owner/repo/pull/5 and again owner/repo#1" } });
  const items = await discover({ root, config: { ...BASE, searches: [DMS] }, name: "w", runClaude: c, runCmd: cmd(), now: NOW });
  assert.deepEqual(items.map((i) => i.refs), ["owner/repo#1 owner/other#2 owner/repo#3 owner/repo#4 owner/repo#5"], "every form, in order, once each");
  assert.equal(c.calls.reader.length, 1, "one reader run for the pass");
});

test("refsIn reads a bare #N only against a thread's one repo", () => {
  assert.deepEqual(refsIn("skip #7, it merged"), []);
  assert.deepEqual(refsIn("skip #7, it merged", { repo: "owner/repo" }), ["owner/repo#7"]);
  assert.deepEqual(refsIn("owner/repo#7 and #8", { repo: "owner/repo" }), ["owner/repo#7", "owner/repo#8"]);
});

// ------------------------------------------------------------ act

const actCalls = () => {
  const log = [];
  return {
    log,
    runHud: async (args) => (log.push(["hud", ...args]), { status: 0, stdout: "" }),
    runClaude: async (argv) => (log.push(["claude", argv.at(-1)]), { status: 0, stdout: "OK" }),
    runNotify: async (argv) => (log.push(["notify", ...argv]), { status: 0 }),
    prState: async () => "OPEN",
    prInfo: async () => ({ state: "OPEN", requested: ["owner/our-team"], reviewed: [] }),
  };
};
const requestItem = (ts, refs) => ({ kind: "request", key: `D0000000001-${ts}`, channel: "D0000000001", ts, from: "U0000000001", refs, text: "x" });

test("five refs in one message: five requests in order, each naming that message", async (t) => {
  const root = tree(t);
  const c = actCalls();
  await act({ root, config: BASE, name: "w", item: requestItem(MSG, "owner/repo#1 owner/other#2 owner/repo#3 owner/repo#4 owner/repo#5"), now: NOW, ...c });
  const hud = c.log.filter((l) => l[0] === "hud");
  assert.deepEqual(hud.map((l) => l[4]), ["owner/repo#1", "owner/other#2", "owner/repo#3", "owner/repo#4", "owner/repo#5"]);
  assert.ok(hud.every((l) => l.includes("D0000000001") && l.includes(MSG)), "each request records the same asking message");
});

test("a second message for a ref already watched adds a source and queues nothing", async (t) => {
  const root = tree(t);
  let c = actCalls();
  await act({ root, config: BASE, name: "w", item: requestItem(MSG, "owner/repo#123"), now: NOW, ...c });
  c = actCalls();
  await act({ root, config: BASE, name: "w", item: requestItem("1765300100.000200", "owner/repo#123"), now: NOW, ...c });
  assert.equal(c.log.filter((l) => l[0] === "hud").length, 0, "no second request");
  const ledger = fs.readFileSync(path.join(root, "loops", "_sources.jsonl"), "utf8");
  assert.match(ledger, /"ts":"1765300100.000200"/, "the second message is a source of the PR");
});

test("a message naming more PRs than max_refs reaches the operator and queues nothing", async (t) => {
  const root = tree(t);
  const c = actCalls();
  await act({ root, config: { ...BASE, max_refs: 2 }, name: "w", item: requestItem(MSG, "owner/repo#1 owner/repo#2 owner/repo#3"), now: NOW, ...c });
  assert.equal(c.log.filter((l) => l[0] === "hud").length, 0);
  assert.match(c.log.find((l) => l[0] === "notify").at(-1), /names 3 PRs, over max_refs 2/);
});

test("a reply naming refs re-checks them: a merged one is not queued again", async (t) => {
  const root = tree(t);
  const threads = path.join(root, "watch", "w", "threads");
  fs.mkdirSync(threads, { recursive: true });
  fs.writeFileSync(path.join(threads, `D0000000001-${MSG}.json`), JSON.stringify({ channel: "D0000000001", ts: MSG, refs: ["owner/repo#1", "owner/repo#2"], until: "2026-12-09T00:00:00Z" }));
  const c = actCalls();
  c.prState = async (r) => (r === "owner/repo#1" ? "MERGED" : "OPEN");
  await act({ root, config: BASE, name: "w", item: { kind: "reply", key: "k", channel: "D0000000001", ts: "1765300200.000100", thread: MSG, class: "reply-fixed", refs: "owner/repo#1 owner/repo#2", text: "pushed fixes" }, now: NOW, ...c });
  assert.deepEqual(c.log.filter((l) => l[0] === "hud").map((l) => l[4]), ["owner/repo#2"]);
});

// ------------------------------------------------------------ close-out per message

function ledgerTree(t, refs, config = { reactions: { approve: "test-approve", comment: "test-comment" } }) {
  const root = tree(t);
  fs.mkdirSync(path.join(root, "loops"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops", "_closeout.json"), JSON.stringify(config));
  for (const r of refs) addSource(root, r, { kind: "slack", channel: "C0000000001", ts: MSG }, { now: NOW });
  return root;
}
/** Runs reactions (recorded) and gh state lookups (answered from `states`). */
const closeRun = (states = {}) => {
  const reacts = [];
  const fn = (argv) => {
    if (argv[0] === "gh") {
      const ref = `${argv[argv.indexOf("-R") + 1]}#${argv[3]}`;
      return { status: 0, out: states[ref] ?? "OPEN" };
    }
    reacts.push(argv.at(-1).match(/emoji "([^"]+)"/)[1]);
    return { status: 0, out: "OK" };
  };
  fn.reacts = reacts;
  return fn;
};
const post = (root, ref, state, run) => closeOut({ root, ref, head: "a".repeat(40), state, reviewUrl: "https://github.com/owner/repo/pull/1#review", run, now: NOW });

test("a three-ref message gets one final reaction, once every PR is settled", async (t) => {
  const root = ledgerTree(t, ["owner/repo#1", "owner/repo#2", "owner/repo#3"]);
  const run = closeRun({ "owner/repo#2": "MERGED" });
  const first = post(root, "owner/repo#1", "APPROVED", run);
  assert.deepEqual(run.reacts, [], "two still open: no final reaction, and no progress unconfigured");
  assert.deepEqual(first.waiting[0].open, ["owner/repo#3"], "#2 merged, #3 still open");
  post(root, "owner/repo#3", "APPROVED", run);
  assert.deepEqual(run.reacts, ["test-approve"], "approved, merged, approved: approve, once");
  post(root, "owner/repo#3", "APPROVED", run);
  assert.deepEqual(run.reacts, ["test-approve"], "a later post never reacts a second final time");
});

test("approve plus changes requested on one message ends in the comment emoji; progress marks the first post when configured", async (t) => {
  const root = ledgerTree(t, ["owner/repo#1", "owner/repo#2"], { reactions: { approve: "test-approve", comment: "test-comment" }, progress: "test-progress" });
  const run = closeRun();
  post(root, "owner/repo#1", "APPROVED", run);
  assert.deepEqual(run.reacts, ["test-progress"]);
  post(root, "owner/repo#2", "CHANGES_REQUESTED", run);
  assert.deepEqual(run.reacts, ["test-progress", "test-comment"]);
  assert.ok(closeoutFor([root], "owner/repo#2").reacted.some((x) => x.stage === "final"));
});

test("hud loop pending shows a multi-ref message as one ask, with the PRs still open", async (t) => {
  const root = ledgerTree(t, ["owner/repo#1", "owner/repo#2"]);
  const item = (n) => ({ status: "held", hold_kind: "you", reason: "held", vars: { id: `owner/repo#${n}`, number: n, head: "b".repeat(40) } });
  fs.mkdirSync(path.join(root, "loops", "reviews"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops", "reviews.json"), JSON.stringify({ schema: "hud.loop/1", every: "5m", discover: ["true"], act: { cmd: ["true"] }, done: { file: "x/{id}" } }));
  fs.writeFileSync(path.join(root, "loops", "reviews", "state.json"), JSON.stringify({ schema: "hud.loop-state/1", items: { "owner/repo#1": item(1), "owner/repo#2": item(2) }, last_tick: { at: "2026-12-01T00:00:00Z" } }));
  post(root, "owner/repo#1", "APPROVED", closeRun());
  const doc = await pending(root, { check: false, listStores: () => [] });
  assert.equal(doc.asks.length, 1, "one row for the message, not one per PR");
  assert.deepEqual(doc.asks[0].refs, ["owner/repo#1", "owner/repo#2"]);
  assert.deepEqual(doc.asks[0].open, ["owner/repo#2"]);
});

test("the detector spec carries a channel watch's channels as its search filter", () => {
  const prompt = detectorArgv({ ...BASE, searches: [TEAM] }, {}, [], { now: NOW }).at(-1);
  assert.match(prompt, /"id":"team-asks","keywords":\["github.com\/","\/pull\/"\],"in":\["C0000000001"\]/);
});
