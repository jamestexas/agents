// loops/slack-watch.mjs: the watch that runs outside any session. Discover
// runs a headless detector and turns what it reports into loop items; act
// handles one item. Claude, the hud CLI, gh and notify are all injected, so
// nothing here touches Slack, GitHub or a model.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, advanceCursors, detectorArgv, discover, HISTORY_PAGES, hudCommand, historyHits, parseChannelRead, parseHits, prInfoFrom, prStateFrom, refsIn, toItems } from "../loops/slack-watch.mjs";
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

test("act on a request: queues each open PR, watches the thread, and leaves a done mark, reacting nothing until the review starts", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  await actOn(r, cfg, { kind: "request", key: "C_ONE-100.1", channel: "C_ONE", ts: "100.1", refs: "o/r#7 o/r#6", text: "x" }, c);
  assert.deepEqual(c.log.filter((l) => l[0] === "hud"), [["hud", "loop", "request", "reviews", "o/r#7", "--slack-channel", "C_ONE", "--slack-ts", "100.1"]], "a merged PR is not queued; the queued one names its message");
  assert.equal(c.log.some((l) => l[0] === "claude"), false, "the reviews loop reacts when it dispatches, not the watch when it queues");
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

test("act on a request: a read that fails leaves the ask pending, with nothing done, for a later tick to retry", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const mark = path.join(r, "watch", "w", "done", "C_ONE-200.0.json");
  // A rate-limited or failed read (null), and one that throws, beside a PR
  // that reads fine: nothing is queued, so the retry starts clean.
  for (const failing of [infoOf({ "o/r#10": { state: "OPEN", requested: ["o/our-team"], reviewed: [] } }), async (ref) => { if (ref === "o/r#15") throw new Error("API rate limit exceeded"); return { state: "OPEN", requested: ["o/our-team"], reviewed: [] }; }]) {
    const c = calls();
    c.prInfo = failing;
    await assert.rejects(actOn(r, cfg, requestItem("C_ONE", "o/r#10 o/r#15"), c), /could not read o\/r#15; the ask stays pending/);
    assert.equal(c.log.length, 0, "no queue, no reaction, no notify");
    assert.equal(fs.existsSync(mark), false, "no done mark: the backlog offers it again");
    assert.equal(fs.existsSync(path.join(r, "watch", "w", "threads", "C_ONE-200.0.json")), false);
  }
  // The next tick reads it: queued, and only now done.
  const c = calls();
  c.prInfo = infoOf({ "o/r#10": { state: "OPEN", requested: ["o/our-team"], reviewed: [] }, "o/r#15": { state: "OPEN", requested: ["me-gh"], reviewed: [] } });
  await actOn(r, cfg, requestItem("C_ONE", "o/r#10 o/r#15"), c);
  assert.deepEqual(c.log.filter((l) => l[0] === "hud").map((l) => l[4]), ["o/r#10", "o/r#15"]);
  assert.deepEqual(doneOf(r, "C_ONE-200.0").refs, ["o/r#10", "o/r#15"]);
});

test("act on a request: only a definitive answer settles a PR it will not queue: not found, merged or closed", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const c = calls();
  c.prInfo = infoOf({ "o/r#15": { state: "NOT_FOUND" }, "o/r#16": { state: "CLOSED" }, "o/r#17": { state: "MERGED" } });
  await actOn(r, cfg, requestItem("C_ONE", "o/r#15 o/r#16 o/r#17"), c);
  assert.equal(c.log.some((l) => l[0] === "hud"), false);
  assert.deepEqual(doneOf(r, "C_ONE-200.0").skipped, [
    { ref: "o/r#15", reason: "no such pull request" },
    { ref: "o/r#16", reason: "the pull request is closed" },
    { ref: "o/r#17", reason: "the pull request is merged" },
  ]);
});

test("act on a reply: a state read that fails keeps the watch and leaves the reply pending", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(CONFIG));
  const threads = path.join(r, "watch", "w", "threads");
  fs.mkdirSync(threads, { recursive: true });
  fs.writeFileSync(path.join(threads, "C_ONE-90.0.json"), JSON.stringify({ channel: "C_ONE", ts: "90.0", refs: ["o/r#5"], until: "2026-06-08T00:00:00Z" }));
  const c = calls();
  c.prState = async () => null;
  await assert.rejects(actOn(r, cfg, { kind: "reply", key: "C_ONE-101.0", channel: "C_ONE", ts: "101.0", thread: "90.0", class: "reply-fixed", refs: "o/r#5", text: "pushed" }, c), /could not read o\/r#5; the ask stays pending/);
  assert.ok(fs.existsSync(path.join(threads, "C_ONE-90.0.json")), "an unread PR is not a closed one: the watch stands");
  assert.equal(fs.existsSync(path.join(r, "watch", "w", "done", "C_ONE-101.0.json")), false);
  assert.equal(c.log.length, 0);
  c.prState = async () => "NOT_FOUND";
  await actOn(r, cfg, { kind: "reply", key: "C_ONE-101.0", channel: "C_ONE", ts: "101.0", thread: "90.0", class: "reply-fixed", refs: "o/r#5", text: "pushed" }, c);
  assert.equal(fs.existsSync(path.join(threads, "C_ONE-90.0.json")), false, "a PR that does not exist ends the watch like a closed one");
});

test("prInfoFrom / prStateFrom: gh's answer read as a pull request, not found (404), or unreadable", () => {
  const ok = { status: 0, stdout: JSON.stringify({ state: "OPEN", reviewRequests: [{ login: "me-gh" }, { slug: "o/our-team" }], latestReviews: [{ author: { login: "octo-cat" } }] }), stderr: "" };
  assert.deepEqual(prInfoFrom(ok), { state: "OPEN", requested: ["me-gh", "o/our-team"], reviewed: ["octo-cat"] });
  const notFound = [
    "GraphQL: Could not resolve to a PullRequest with the number of 999. (repository.pullRequest)",
    "GraphQL: Could not resolve to a Repository with the name 'o/gone'. (repository)",
    "HTTP 404: Not Found (https://api.github.com/graphql)",
  ];
  for (const stderr of notFound) {
    assert.deepEqual(prInfoFrom({ status: 1, stdout: "", stderr }), { state: "NOT_FOUND" }, stderr);
    assert.equal(prStateFrom({ status: 1, stdout: "", stderr }), "NOT_FOUND", stderr);
  }
  const unreadable = [
    { status: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1." },
    { status: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded (https://api.github.com/graphql)" },
    { status: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" },
    { status: 1, stdout: "", stderr: "" },
    { status: 0, stdout: "not json", stderr: "" },
    { status: 0, stdout: "null", stderr: "" },
    { status: 0, stdout: "{}", stderr: "" },
  ];
  for (const r of unreadable) assert.equal(prInfoFrom(r), null, JSON.stringify(r));
  for (const r of unreadable.slice(0, 4)) assert.equal(prStateFrom(r), null, JSON.stringify(r));
  assert.equal(prStateFrom({ status: 0, stdout: "MERGED\n", stderr: "" }), "MERGED");
  assert.equal(prStateFrom({ status: 0, stdout: "\n", stderr: "" }), null, "an empty answer is not an answer");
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

// A slack_read_channel result as the tool returns it: JSON with the
// messages as text, newest first, and a cursor when there is another page.
const msg = (ts, user, text, extra = "") => `=== Message from Someone <someone@example.com> (${user}) at 2026-06-01 10:00:00 UTC === \nMessage TS: ${ts}\n${text.split("\n").map((l) => `> ${l}`).join("\n")}${extra}`;
const channelRead = (msgs, cursor = null) =>
  JSON.stringify({ messages: `Channel: #x (C_ONE)\n\n${msgs.join("\n\n")}`, pagination_info: cursor ? `There are more messages available. To view the next page, use cursor: \`${cursor}\`\n` : "" });

test("parseChannelRead: each message's ts, sender and text, the thread and reaction summaries dropped, and the next page's cursor", () => {
  const { messages, next } = parseChannelRead(
    channelRead([msg("200.2", "U_A", ":pr:<https://github.com/o/r/pull/12> : please", "\n> Thread: 2 replies (latest: x)\n> Reactions: eyes (1)"), msg("100.1", "U_B", "line one\nline two")], "CUR1"),
  );
  assert.deepEqual(messages, [
    { ts: "200.2", from: "U_A", bot: "no", text: ":pr:<https://github.com/o/r/pull/12> : please" },
    { ts: "100.1", from: "U_B", bot: "no", text: "line one\nline two" },
  ]);
  assert.equal(next, "CUR1");
  assert.equal(parseChannelRead(channelRead([])).next, null);
  assert.equal(parseChannelRead("=== Message from An App (B0000000001) at x ===\nMessage TS: 1.1\n> hi").messages[0].bot, "yes", "no user id: an app message");
});

/** A reader stub answering slack_read_channel from pages[channel][cursor ?? ""]. */
function historyClaude(pages, { detector = "" } = {}) {
  const calls = [];
  const fn = async (argv) => {
    if (!argv.includes("stream-json")) return { status: 0, stdout: detector };
    const reads = JSON.parse(argv.at(-1).split("\nCalls: ")[1]);
    calls.push(reads);
    const lines = [];
    reads.forEach((x, i) => {
      lines.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: `t${i}`, name: x.tool, input: x.input }] } }));
      const text = x.input.message_ts === undefined ? pages[x.input.channel_id]?.[x.input.cursor ?? ""] : undefined;
      if (text !== undefined) lines.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text }] }] } }));
    });
    return { status: 0, stdout: lines.join("\n") };
  };
  fn.calls = calls;
  return fn;
}
const HISTORY = { ...CONFIG, searches: [{ ...CONFIG.searches[0], history: true }, CONFIG.searches[1]] };

test("historyHits: code reads every page of each history channel since the cursor and keeps the top-level messages linking a pull request, mine and older ones left out", async () => {
  const claude = historyClaude({
    C_ONE: { "": channelRead([msg("300.3", "U_A", ":pr:<https://github.com/o/r/pull/12> : take a look"), msg("250.0", "U_B", "lunch?")], "P2"), P2: channelRead([msg("210.0", "U_ME", "https://github.com/o/r/pull/1"), msg("150.0", "U_C", "https://github.com/o/r/pull/2")]) },
    C_TWO: { "": channelRead([msg("220.0", "U_D", "o/r#5 please")]) },
  });
  const warnings = [];
  const hits = await historyHits(HISTORY, { requests: "200.0" }, { runClaude: claude, lookback: "0", warnings });
  assert.deepEqual(hits.map((h) => [h.source, h.channel, h.ts, h.from, h.refs.join(" ")]), [
    ["requests", "C_TWO", "220.0", "U_D", "o/r#5"],
    ["requests", "C_ONE", "300.3", "U_A", "o/r#12"],
  ]);
  assert.deepEqual(warnings, []);
  assert.equal(claude.calls.length, 2, "page two is one more reader run");
  assert.deepEqual(claude.calls[0].map((x) => [x.input.channel_id, x.input.oldest]), [["C_ONE", "200.0"], ["C_TWO", "200.0"]], "only history searches' channels, from their cursor; the DM search reads nothing");
  assert.equal(claude.calls[1][0].input.cursor, "P2");
  assert.deepEqual(await historyHits(CONFIG, {}, { runClaude: claude, lookback: "0" }), [], "no history flag: no reads");
});

test("historyHits: a channel it could not read, or could not finish, gives no hits and a warning, so the cursor never passes an unread message", async () => {
  const endless = {};
  for (let i = 0; i <= HISTORY_PAGES; i++) endless[i ? `P${i}` : ""] = channelRead([msg(`${900 - i}.0`, "U_A", "https://github.com/o/r/pull/9")], `P${i + 1}`);
  const warnings = [];
  const hits = await historyHits(HISTORY, {}, { runClaude: historyClaude({ C_ONE: endless }), lookback: "0", warnings });
  assert.deepEqual(hits, []);
  assert.equal(warnings.length, 2);
  assert.match(warnings.join("\n"), /could not read the history of C_TWO/);
  assert.match(warnings.join("\n"), /history of C_ONE runs past 10 pages/);
});

test("discover with history: a link Slack search missed becomes an ask, a message both found is one ask, and the cursor moves past it", async (t) => {
  const r = root(t);
  const cfg = path.join(r, "watch.json");
  fs.writeFileSync(cfg, JSON.stringify(HISTORY));
  const claude = historyClaude(
    { C_ONE: { "": channelRead([msg("300.3", "U_A", ":pr:<https://github.com/o/r/pull/12> : take a look"), msg("200.1", "U_B", "https://github.com/o/r/pull/7")]) }, C_TWO: { "": channelRead([]) } },
    { detector: "HIT source=requests channel=C_ONE ts=200.1 thread=- from=U_B class=request text=https://github.com/o/r/pull/7\nCURSOR source=requests ts=200.1\n" },
  );
  const items = await discover({ root: r, config: cfg, name: "w", runClaude: claude, now: new Date(400 * 1000) });
  assert.deepEqual(items.map((i) => [i.id, i.refs]), [["slack:C_ONE:200.1", "o/r#7"], ["slack:C_ONE:300.3", "o/r#12"]]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r, "watch", "w", "cursors.json"), "utf8")).requests, "300.3");
  assert.ok(claude.calls.every((reads) => reads.every((x) => x.input.message_ts === undefined)), "history hits carry their message: no extra message read");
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

test("the watch config's hud path may start with ~/; unset, it is hud on PATH", () => {
  assert.equal(hudCommand({ hud: "~/.local/bin/hud" }), path.join(os.homedir(), ".local/bin/hud"));
  assert.equal(hudCommand({ hud: "/opt/hud/hud" }), "/opt/hud/hud");
  assert.equal(hudCommand({}), "hud");
});
