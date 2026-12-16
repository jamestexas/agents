// loops/slack-watch.mjs: the watch that runs outside any session. Discover
// runs a headless detector and turns what it reports into loop items; act
// handles one item. Claude, the hud CLI, gh and notify are all injected, so
// nothing here touches Slack, GitHub or a model.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, advanceCursors, detectorArgv, discover, parseHits, refsIn, toItems } from "../loops/slack-watch.mjs";
import { validateDef } from "../loop.mjs";

const CONFIG = {
  self: "U_ME",
  loop: "reviews",
  searches: [
    { id: "requests", keywords: ["example.com/o/r/pull"], in: ["C_ONE", "C_TWO"] },
    { id: "dms", keywords: ["example.com/o/r/pull"], channel_types: "im,mpim" },
  ],
  commands: { channel: "D_SELF", prefix: ["cc:", "cc "] },
  github: "me-gh",
  teams: ["o/our-team"],
  thread_days: 7,
  detector: { model: "haiku", budget_usd: "0.10" },
  notify: ["notify-me", "{text}"],
};

const root = (t) => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "hud-watch-"));
  t.after(() => fs.rmSync(r, { recursive: true, force: true }));
  return r;
};

test("parseHits reads HIT and CURSOR lines and ignores anything else", () => {
  const out = [
    "Here is the report:",
    "HIT source=requests channel=C_ONE ts=100.1 thread=- from=U_A class=request text=:pr: https://example.com/o/r/pull/7 - a thing",
    "HIT source=thread channel=C_ONE ts=101.2 thread=90.0 from=U_B class=reply-fixed text=pushed a fix, can you re-check?",
    "CURSOR source=requests ts=100.1",
    "CURSOR source=thread:C_ONE:90.0 ts=101.2",
  ].join("\n");
  const { hits, cursors } = parseHits(out);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0], { source: "requests", channel: "C_ONE", ts: "100.1", thread: null, from: "U_A", class: "request", text: ":pr: https://example.com/o/r/pull/7 - a thing" });
  assert.equal(hits[1].thread, "90.0");
  assert.deepEqual(cursors, { requests: "100.1", "thread:C_ONE:90.0": "101.2" });
});

test("refsIn finds owner/repo#N and pull URLs, once each", () => {
  assert.deepEqual(refsIn("see <https://github.com/o/r/pull/7|o/r#7> and o/s#3 and https://github.com/o/r/pull/7"), ["o/r#7", "o/s#3"]);
});

test("refsIn finds a pull URL glued to an emoji code before it, with or without a label", () => {
  assert.deepEqual(refsIn(":pr:<https://github.com/o/r/pull/12> : please take a look"), ["o/r#12"]);
  assert.deepEqual(refsIn(":pr:<https://github.com/o/r/pull/12|o/r#12>: please"), ["o/r#12"]);
});

test("toItems: a top-level post with a PR is a request, a PR already watched included (act adds it as a source); a thread reply or your own post is not", () => {
  const threads = [{ channel: "C_ONE", ts: "90.0", refs: ["o/r#5"] }];
  const hits = [
    { source: "requests", channel: "C_ONE", ts: "100.1", thread: null, from: "U_A", class: "request", text: "https://github.com/o/r/pull/7" },
    { source: "requests", channel: "C_TWO", ts: "100.2", thread: "80.0", from: "U_A", class: "request", text: "that one: https://github.com/o/r/pull/8" },
    { source: "requests", channel: "C_TWO", ts: "100.3", thread: null, from: "U_A", class: "request", text: "again https://github.com/o/r/pull/5" },
    { source: "requests", channel: "C_TWO", ts: "100.4", thread: null, from: "U_ME", class: "request", text: "mine https://github.com/o/r/pull/9" },
  ];
  const items = toItems(hits, threads, CONFIG);
  assert.deepEqual(items.map((i) => [i.kind, i.refs]), [["request", "o/r#7"], ["request", "o/r#5"]]);
  assert.equal(items[0].id, "slack:C_ONE:100.1");
  assert.equal(items[0].generation, "100.1");
});

test("toItems: a reply in a watched thread by someone else is a reply item; your own is not", () => {
  const threads = [{ channel: "C_ONE", ts: "90.0", refs: ["o/r#5"] }];
  const hits = [
    { source: "thread:C_ONE:90.0", channel: "C_ONE", ts: "101.2", thread: "90.0", from: "U_B", class: "reply-question", text: "why this way?" },
    { source: "thread:C_ONE:90.0", channel: "C_ONE", ts: "101.3", thread: "90.0", from: "U_ME", class: "reply-other", text: "because" },
  ];
  const items = toItems(hits, threads, CONFIG);
  assert.deepEqual(items.map((i) => [i.kind, i.class, i.refs]), [["reply", "reply-question", "o/r#5"]]);
});

test("toItems: a command is yours, in the command channel, with a prefix", () => {
  const hits = [
    { source: "commands", channel: "D_SELF", ts: "102.0", thread: null, from: "U_ME", class: "command", text: "cc: status" },
    { source: "commands", channel: "D_SELF", ts: "102.1", thread: null, from: "U_X", class: "command", text: "cc: pause" },
    { source: "commands", channel: "D_SELF", ts: "102.2", thread: null, from: "U_ME", class: "command", text: "a note to self" },
  ];
  assert.deepEqual(toItems(hits, [], CONFIG).map((i) => [i.kind, i.text]), [["command", "cc: status"]]);
});

test("detectorArgv: a headless, read-only, budgeted run with every source and watched thread in the prompt", () => {
  const argv = detectorArgv(CONFIG, { requests: "99.0" }, [{ channel: "C_ONE", ts: "90.0", refs: ["o/r#5"] }]);
  assert.equal(argv[0], "claude");
  assert.ok(argv.includes("-p"));
  assert.equal(argv[argv.indexOf("--model") + 1], "haiku");
  assert.equal(argv[argv.indexOf("--max-budget-usd") + 1], "0.10");
  const tools = argv[argv.indexOf("--allowedTools") + 1];
  assert.match(tools, /slack_read_channel/);
  assert.match(tools, /slack_search_public_and_private/);
  assert.doesNotMatch(tools, /add_reaction|send_message/, "the detector only reads");
  const prompt = argv.at(-1);
  assert.match(prompt, /"id":"requests"/);
  assert.match(prompt, /"since":"99.0"/);
  assert.match(prompt, /"channel":"C_ONE","ts":"90.0"/);
  assert.match(prompt, /D_SELF/);
});

test("discover: items from the detector, cursors saved only after a good run, and an idle pass is an empty list", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const good = async () => ({ status: 0, stdout: "HIT source=requests channel=C_ONE ts=100.1 thread=- from=U_A class=request text=https://github.com/o/r/pull/7\nCURSOR source=requests ts=100.1\n" });
  const items = await discover({ root: r, config: cfg, name: "w", runClaude: good });
  assert.deepEqual(items.map((i) => i.id), ["slack:C_ONE:100.1"]);
  const state = JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "cursors.json"), "utf8"));
  assert.equal(state.requests, "100.1");
  const bad = async () => ({ status: 1, stdout: "", stderr: "boom" });
  await assert.rejects(discover({ root: r, config: cfg, name: "w", runClaude: bad }), /detector failed: boom/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "cursors.json"), "utf8")).requests, "100.1", "a failed run moves no cursor");
  const idle = async () => ({ status: 0, stdout: "CURSOR source=requests ts=100.1\n" });
  const now = new Date(200 * 1000);
  assert.deepEqual((await discover({ root: r, config: cfg, name: "w", runClaude: idle, now })).map((i) => i.id), ["slack:C_ONE:100.1"], "not acted on yet: offered again");
  fs.mkdirSync(path.join(r, "watch", "w", "done"), { recursive: true });
  fs.writeFileSync(path.join(r, "watch", "w", "done", `${items[0].key}.json`), "{}");
  assert.deepEqual(await discover({ root: r, config: cfg, name: "w", runClaude: idle, now }), [], "acted on: gone, and an idle pass is an empty list");
});

test("discover keeps every ask until it is acted on: 8 found at once with 2 taken per tick are all offered until each has a done mark", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const now = new Date(1765400000 * 1000);
  const ts = (i) => `17653${i}0000.00000${i}`;
  const hits = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `HIT source=requests channel=C_ONE ts=${ts(i)} thread=- from=U_A class=request text=https://github.com/o/r/pull/${i}`);
  let first = true;
  const detector = async (argv) => {
    if (argv.includes("stream-json")) return { status: 0, stdout: "" };
    const out = first ? [...hits, `CURSOR source=requests ts=${ts(8)}`] : [`CURSOR source=requests ts=${ts(8)}`];
    first = false;
    return { status: 0, stdout: out.join("\n") };
  };
  const doneDir = path.join(r, "watch", "w", "done");
  fs.mkdirSync(doneDir, { recursive: true });
  const acted = [];
  for (let tick = 0; tick < 6; tick++) {
    const items = await discover({ root: r, config: cfg, name: "w", runClaude: detector, now });
    if (tick === 0) assert.equal(items.length, 8);
    // The loop takes two (concurrent: 2), oldest first; the rest wait.
    for (const it of items.slice(0, 2)) {
      acted.push(it.refs);
      fs.writeFileSync(path.join(doneDir, `${it.key}.json`), "{}");
    }
  }
  assert.deepEqual(acted, [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `o/r#${i}`), "every ask acted on once, in order");
  assert.equal(JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "cursors.json"), "utf8")).requests, ts(8));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "backlog.json"), "utf8")), []);
});

test("discover drops a backlog ask never acted on past backlog_days, and says so in the warnings", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify({ ...CONFIG, backlog_days: 2 }));
  const once = async (argv) => (argv.includes("stream-json") ? { status: 0, stdout: "" } : { status: 0, stdout: "HIT source=requests channel=C_ONE ts=1765300000.000001 thread=- from=U_A class=request text=https://github.com/o/r/pull/7\n" });
  assert.equal((await discover({ root: r, config: cfg, name: "w", runClaude: once, now: new Date(1765300100 * 1000) })).length, 1);
  const idle = async () => ({ status: 0, stdout: "" });
  assert.deepEqual(await discover({ root: r, config: cfg, name: "w", runClaude: idle, now: new Date((1765300000 + 3 * 86400) * 1000) }), []);
  const w = JSON.parse(fs.readFileSync(path.join(r, "loops", "w", "discover-warnings.json"), "utf8"));
  assert.ok(w.warnings.some((x) => /never acted on within 2 day/.test(x)), JSON.stringify(w));
});

test("discover drops a watched thread past its window", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const dir = path.join(r, "watch", "w", "threads");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "C_ONE-90.0.json"), JSON.stringify({ channel: "C_ONE", ts: "90.0", refs: ["o/r#5"], until: "2000-01-01T00:00:00Z" }));
  let prompt = "";
  await discover({ root: r, config: cfg, name: "w", runClaude: async (argv) => ((prompt = argv.at(-1)), { status: 0, stdout: "" }) });
  assert.equal(fs.existsSync(path.join(dir, "C_ONE-90.0.json")), false);
  assert.doesNotMatch(prompt, /"ts":"90.0"/);
});

const calls = () => {
  const log = [];
  return {
    log,
    runHud: async (args) => (log.push(["hud", ...args]), { status: 0, stdout: "requested\n" }),
    runClaude: async (argv) => (log.push(["claude", argv.at(-1)]), { status: 0, stdout: "OK\n" }),
    runNotify: async (argv) => (log.push(["notify", ...argv]), { status: 0 }),
    prState: async (ref) => (ref === "o/r#6" ? "MERGED" : "OPEN"),
    prInfo: async (ref) => (ref === "o/r#6" ? { state: "MERGED", requested: ["o/our-team"], reviewed: [] } : { state: "OPEN", requested: ["o/our-team"], reviewed: [] }),
  };
};
const actOn = (r, cfg, item, c) => act({ root: r, config: cfg, name: "w", item, now: new Date("2026-06-01T00:00:00Z"), ...c });

test("act on a request: queues each open PR, reacts, watches the thread, and leaves a done mark", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  await actOn(r, cfg, { kind: "request", key: "C_ONE-100.1", channel: "C_ONE", ts: "100.1", refs: "o/r#7 o/r#6", text: "x" }, c);
  assert.deepEqual(c.log.filter((l) => l[0] === "hud"), [["hud", "loop", "request", "reviews", "o/r#7", "--slack-channel", "C_ONE", "--slack-ts", "100.1"]], "a merged PR is not queued; the queued one names its message");
  const react = c.log.find((l) => l[0] === "claude");
  assert.match(react[1], /add_reaction/);
  assert.match(react[1], /C_ONE/);
  assert.match(react[1], /100\.1/);
  assert.match(react[1], /emoji "eyes"/, "the start reaction defaults to eyes");
  const thread = JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "threads", "C_ONE-100.1.json"), "utf8"));
  assert.deepEqual(thread.refs, ["o/r#7"], "only the PRs it queued are watched");
  assert.equal(thread.until, "2026-06-08T00:00:00.000Z");
  const mark = JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "done", "C_ONE-100.1.json"), "utf8"));
  assert.deepEqual([mark.channel, mark.ts, mark.refs], ["C_ONE", "100.1", ["o/r#7"]], "the mark names its message and what it queued, for a backfill");
});

test("act on a reply: a fix re-queues, a question reaches the operator, a thanks or merged PRs end the watch", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const threads = path.join(r, "watch", "w", "threads");
  fs.mkdirSync(threads, { recursive: true });
  const watch = (refs) => fs.writeFileSync(path.join(threads, "C_ONE-90.0.json"), JSON.stringify({ channel: "C_ONE", ts: "90.0", refs, until: "2026-06-08T00:00:00Z" }));
  const reply = (cls, text = "t") => ({ kind: "reply", key: `C_ONE-${cls}`, channel: "C_ONE", ts: "101.0", thread: "90.0", class: cls, refs: "o/r#5", text });

  watch(["o/r#5"]);
  let c = calls();
  await actOn(r, cfg, reply("reply-fixed"), c);
  assert.deepEqual(c.log.filter((l) => l[0] === "hud"), [["hud", "loop", "request", "reviews", "o/r#5", "--slack-channel", "C_ONE", "--slack-ts", "90.0"]], "a re-queue names the thread's asking message");

  c = calls();
  await actOn(r, cfg, reply("reply-question", "why this way?"), c);
  const n = c.log.find((l) => l[0] === "notify");
  assert.match(n.at(-1), /o\/r#5/);
  assert.match(n.at(-1), /why this way\?/);
  assert.ok(fs.existsSync(path.join(threads, "C_ONE-90.0.json")), "a question keeps the watch");

  c = calls();
  await actOn(r, cfg, reply("reply-done"), c);
  assert.equal(fs.existsSync(path.join(threads, "C_ONE-90.0.json")), false, "a thanks ends it");

  watch(["o/r#6"]);
  c = calls();
  await actOn(r, cfg, reply("reply-other"), c);
  assert.equal(fs.existsSync(path.join(threads, "C_ONE-90.0.json")), false, "every PR merged or closed ends it");
});

test("act on a command hands it to the operator's notify, verbatim", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  await actOn(r, cfg, { kind: "command", key: "D_SELF-102.0", channel: "D_SELF", ts: "102.0", text: "cc: status" }, c);
  assert.deepEqual(c.log.filter((l) => l[0] === "notify"), [["notify", "notify-me", "command from Slack (D_SELF 102.0): cc: status"]]);
  assert.equal(c.log.some((l) => l[0] === "hud"), false);
});

test("every item field an act names has a value, since the loop refuses an empty placeholder", () => {
  const threads = [{ channel: "C_ONE", ts: "90.0", refs: ["o/r#5"] }];
  const hits = [
    { source: "requests", channel: "C_ONE", ts: "100.1", thread: null, from: "U_A", class: "request", text: "https://github.com/o/r/pull/7" },
    { source: "thread:C_ONE:90.0", channel: "C_ONE", ts: "101.2", thread: "90.0", from: "U_B", class: "reply-fixed", text: "" },
    { source: "commands", channel: "D_SELF", ts: "102.0", thread: null, from: "U_ME", class: "command", text: "cc: status" },
  ];
  for (const it of toItems(hits, threads, CONFIG)) {
    for (const k of ["kind", "key", "channel", "ts", "thread", "from", "class", "refs", "text"]) assert.ok(it[k] !== undefined && it[k] !== null && it[k] !== "", `${it.kind}.${k} is empty`);
  }
});

test("the loop definition LOOPS.md gives for the watch is valid", () => {
  const doc = fs.readFileSync(new URL("../docs/LOOPS.md", import.meta.url), "utf8");
  const at = doc.indexOf("### `loops/slack-watch.mjs`");
  const block = doc.slice(at).match(/```json\n([\s\S]*?)```/)[1];
  assert.deepEqual(validateDef(JSON.parse(block), "watch").errors, []);
});

// ---- only PRs that ask for you

const infoOf = (m) => async (ref) => (ref in m ? m[ref] : null);
const requestItem = (channel, refs) => ({ kind: "request", key: `${channel}-200.0`, channel, ts: "200.0", refs, text: "x" });
const doneOf = (r, key) => JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "done", `${key}.json`), "utf8"));

test("act on a request: a PR is queued only when it requests you or one of your teams", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  c.prInfo = infoOf({
    "o/r#10": { state: "OPEN", requested: ["o/our-team"], reviewed: [] },
    "o/r#11": { state: "OPEN", requested: ["me-gh"], reviewed: [] },
    "o/r#12": { state: "OPEN", requested: ["o/other-team", "o/another-team", "someone"], reviewed: [] },
    "o/r#13": { state: "OPEN", requested: ["our-team"], reviewed: [] },
  });
  await actOn(r, cfg, requestItem("C_ONE", "o/r#10 o/r#11 o/r#12 o/r#13"), c);
  assert.deepEqual(c.log.filter((l) => l[0] === "hud").map((l) => l[4]), ["o/r#10", "o/r#11", "o/r#13"], "a team matches with or without its org");
  const d = doneOf(r, "C_ONE-200.0");
  assert.deepEqual(d.skipped, [{ ref: "o/r#12", reason: "not requested from you or your teams" }]);
});

test("act on a request: a PR you already reviewed counts as yours, since a review clears the request", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  c.prInfo = infoOf({ "o/r#14": { state: "OPEN", requested: ["o/other-team"], reviewed: ["me-gh"] } });
  await actOn(r, cfg, requestItem("C_ONE", "o/r#14"), c);
  assert.deepEqual(c.log.filter((l) => l[0] === "hud").map((l) => l[4]), ["o/r#14"]);
});

test("act on a request: nothing for you means no queue, no reaction, no thread, and a done mark that says why", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  c.prInfo = infoOf({ "o/r#12": { state: "OPEN", requested: ["o/other-team"], reviewed: [] } });
  await actOn(r, cfg, requestItem("C_ONE", "o/r#12"), c);
  assert.equal(c.log.length, 0, "no hud, claude or notify call");
  assert.equal(fs.existsSync(path.join(r, "watch", "w", "threads", "C_ONE-200.0.json")), false);
  assert.deepEqual(doneOf(r, "C_ONE-200.0"), { key: "C_ONE-200.0", kind: "request", done: true, channel: "C_ONE", ts: "200.0", refs: [], at: "2026-06-01T00:00:00.000Z", skipped: [{ ref: "o/r#12", reason: "not requested from you or your teams" }] });
});

test("act on a request: a direct message to you is exempt, since asking you directly is the request", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  c.prInfo = infoOf({ "o/r#12": { state: "OPEN", requested: ["o/other-team"], reviewed: [] } });
  await actOn(r, cfg, requestItem("D_FRIEND", "o/r#12"), c);
  assert.deepEqual(c.log.filter((l) => l[0] === "hud").map((l) => l[4]), ["o/r#12"]);
});

test("act on a request: a PR that can't be read is not queued, and the done mark says so", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  c.prInfo = infoOf({});
  await actOn(r, cfg, requestItem("C_ONE", "o/r#15"), c);
  assert.equal(c.log.some((l) => l[0] === "hud"), false);
  assert.deepEqual(doneOf(r, "C_ONE-200.0").skipped, [{ ref: "o/r#15", reason: "could not read the pull request" }]);
});

// ------------------------------------------------- cursors after a stop
//
// A watch stopped for hours must still find what was posted meanwhile. The
// detector is a small model, so nothing about where a pass starts is left to
// it: the time bound is the search tool's `after` parameter (a Unix ts), not
// the `after:` date modifier, which is day-grained and skips the cursor's
// whole day; results are read oldest first, every page; and the cursor is
// moved by code to the newest message actually reported, never to a ts the
// model only claims to have seen.

test("detectorArgv: a search is bounded by the after parameter, read oldest first, every page", () => {
  const prompt = detectorArgv(CONFIG, { requests: "1765300000.000100" }, []).at(-1);
  assert.match(prompt, /`after` parameter/);
  assert.match(prompt, /never the `after:` filter/);
  assert.match(prompt, /sort_dir asc/);
  assert.match(prompt, /next page/i);
  assert.match(prompt, /"since":"1765300000.000100"/);
});

test("detectorArgv: history on a channel search also reads those channels for pull links the search missed; off, or without channels, it does not", () => {
  const withHistory = { ...CONFIG, searches: [{ ...CONFIG.searches[0], history: true }, { ...CONFIG.searches[1], history: true }] };
  const prompt = detectorArgv(withHistory, {}, []).at(-1);
  assert.match(prompt, /"id":"requests"[^}]*"history":true/);
  assert.doesNotMatch(prompt, /"id":"dms"[^}]*"history"/, "a DM search names no channels to read");
  assert.match(prompt, /slack_read_channel on each channel in its `in`/);
  assert.match(prompt, /whether or not the search returned it/);
  assert.match(prompt, /Report a message once/);
  assert.doesNotMatch(detectorArgv(CONFIG, {}, []).at(-1), /"history":true/);
});

test("detectorArgv: a source with no cursor starts a bounded lookback ago, not at the beginning of time", () => {
  const now = new Date("2026-06-01T12:00:00Z");
  const prompt = detectorArgv(CONFIG, {}, [], { now }).at(-1);
  const since = String(Math.floor(now.getTime() / 1000) - 24 * 3600);
  assert.match(prompt, new RegExp(`"id":"requests"[^}]*"since":"${since}"`));
  assert.doesNotMatch(prompt, /"since":null/);
  const short = detectorArgv({ ...CONFIG, lookback_hours: 2 }, {}, [], { now }).at(-1);
  assert.match(short, new RegExp(`"since":"${Math.floor(now.getTime() / 1000) - 2 * 3600}"`));
});

test("advanceCursors: a source moves to its newest reported message, never past it and never back", () => {
  const hits = [
    { source: "requests", ts: "1765300100.000200" },
    { source: "requests", ts: "1765300090.000900" },
    { source: "commands", ts: "99.5" },
  ];
  const next = advanceCursors({ requests: "1765300000.000100", commands: "100.0", dms: "5.0" }, hits, { requests: "1765399999.0", dms: "9999.0" });
  assert.equal(next.requests, "1765300100.000200", "the newest hit, not the later ts the model claimed");
  assert.equal(next.commands, "100.0", "never backwards");
  assert.equal(next.dms, "5.0", "no hits: the cursor stays, whatever the model reported");
  assert.equal(advanceCursors({}, [{ source: "x", ts: "10.000010" }, { source: "x", ts: "10.000009" }], {}).x, "10.000010", "microseconds compare as numbers");
});

test("discover after a long stop: requests posted while stopped are found, and the cursor ends at the newest of them", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  fs.mkdirSync(path.join(r, "watch", "w"), { recursive: true });
  fs.writeFileSync(path.join(r, "watch", "w", "cursors.json"), JSON.stringify({ requests: "1765300000.000100" }));
  let prompt = "";
  const detector = async (argv) => {
    if (!argv.includes("stream-json")) prompt = argv.at(-1);
    return {
      status: 0,
      stdout: [
        "HIT source=requests channel=C_ONE ts=1765310000.000001 thread=- from=U_A class=request text=https://github.com/o/r/pull/7",
        "HIT source=requests channel=C_TWO ts=1765320000.000002 thread=- from=U_B class=request text=please look at o/r#8",
        "CURSOR source=requests ts=1765399999.000000",
      ].join("\n"),
    };
  };
  const items = await discover({ root: r, config: cfg, name: "w", runClaude: detector });
  assert.match(prompt, /"since":"1765300000.000100"/, "the pass starts where the last one ended, hours ago");
  assert.deepEqual(items.map((i) => i.refs), ["o/r#7", "o/r#8"]);
  const saved = JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "cursors.json"), "utf8"));
  assert.equal(saved.requests, "1765320000.000002");
});
