// The Slack watch's decision branches, one behaviour per test: reading a
// channel's history, turning hits into items, and merging the backlog. Each
// asserts what comes out, never how. The broad scenarios live in
// slack-watch.test.mjs; these fill in the branches those leave unexercised.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { backlogMerge, historyHits, parseChannelRead, toItems } from "../loops/slack-watch.mjs";

const msg = (ts, user, text) => `=== Message from Someone (${user}) at 2026-06-01 10:00:00 UTC === \nMessage TS: ${ts}\n> ${text}`;
const channelRead = (msgs) => JSON.stringify({ messages: `Channel: #x\n\n${msgs.join("\n\n")}`, pagination_info: "" });

/** A reader stub answering each slack_read_channel from pages[channel], exiting with `status`. */
const reader = (pages, { status = 0 } = {}) => async (argv) => {
  const reads = JSON.parse(argv.at(-1).split("\nCalls: ")[1]);
  const lines = [];
  reads.forEach((x, i) => {
    lines.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: `t${i}`, name: x.tool, input: x.input }] } }));
    const text = pages[x.input.channel_id];
    if (text !== undefined) lines.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text }] }] } }));
  });
  return { status, stdout: lines.join("\n") };
};

// -------------------------------------------------------- parseChannelRead

test("parseChannelRead: no result at all reads as no messages", () => {
  assert.deepEqual(parseChannelRead(null), { messages: [], next: null });
});

test("parseChannelRead: a JSON result whose messages are not text has no messages", () => {
  assert.deepEqual(parseChannelRead(JSON.stringify({ messages: [{ ts: "1.0" }] })).messages, []);
});

test("parseChannelRead: a JSON result whose pagination is not text has no next page", () => {
  assert.equal(parseChannelRead(JSON.stringify({ messages: msg("1.0", "U_A", "hi"), pagination_info: { cursor: "P2" } })).next, null);
});

test("parseChannelRead: a message block without a ts is dropped", () => {
  const body = `=== Message from Someone (U_A) at 2026-06-01 10:00:00 UTC === \n> no ts here\n\n${msg("2.0", "U_B", "kept")}`;
  assert.deepEqual(parseChannelRead(JSON.stringify({ messages: body })).messages.map((m) => m.ts), ["2.0"]);
});

test("parseChannelRead: a header naming no one at all is an unknown bot sender", () => {
  const body = "=== Message from an integration at 2026-06-01 10:00:00 UTC === \nMessage TS: 3.0\n> deployed";
  assert.deepEqual(parseChannelRead(JSON.stringify({ messages: body })).messages, [{ ts: "3.0", from: "unknown", bot: "yes", text: "deployed" }]);
});

// ------------------------------------------------------------- historyHits

test("historyHits: a watch with no searches reads no history", async () => {
  assert.deepEqual(await historyHits({ self: "U_ME" }, {}, { runClaude: reader({}), lookback: "0" }), []);
});

test("historyHits: a history search naming only `channels` reads them", async () => {
  const cfg = { self: "U_ME", searches: [{ id: "asks", history: true, channels: ["C_ONE"] }] };
  const hits = await historyHits(cfg, {}, { runClaude: reader({ C_ONE: channelRead([msg("5.0", "U_A", "o/r#9 please")]) }), lookback: "0" });
  assert.deepEqual(hits.map((h) => [h.channel, h.refs.join(" ")]), [["C_ONE", "o/r#9"]]);
});

test("historyHits: a reader that fails warns of every channel and gives no hits", async () => {
  const cfg = { self: "U_ME", searches: [{ id: "asks", history: true, in: ["C_ONE"] }] };
  const warnings = [];
  await historyHits(cfg, {}, { runClaude: reader({ C_ONE: channelRead([msg("5.0", "U_A", "o/r#9")]) }, { status: 1 }), lookback: "0", warnings });
  assert.deepEqual(warnings, ["could not read the history of C_ONE; its search still ran"]);
});

test("historyHits: two messages at the same ts in different channels keep the order they were read", async () => {
  const cfg = { self: "U_ME", searches: [{ id: "asks", history: true, in: ["C_ONE", "C_TWO"] }] };
  const pages = { C_ONE: channelRead([msg("5.0", "U_A", "o/r#1")]), C_TWO: channelRead([msg("5.0", "U_B", "o/r#2")]) };
  const hits = await historyHits(cfg, {}, { runClaude: reader(pages), lookback: "0" });
  assert.deepEqual(hits.map((h) => h.channel), ["C_ONE", "C_TWO"]);
});

// ----------------------------------------------------------------- toItems

const hit = (over = {}) => ({ source: "asks", channel: "C_ONE", ts: "6.0", thread: null, from: "U_A", class: "request", text: "o/r#9", ...over });

test("toItems: a hit without a class is an item with class -", () => {
  assert.equal(toItems([hit({ class: "" })], [], { self: "U_ME" })[0].class, "-");
});

test("toItems: a reply naming a pull request is about that one, not the thread's", () => {
  const threads = [{ channel: "C_ONE", ts: "1.0", refs: ["o/r#1", "o/r#2"] }];
  const items = toItems([hit({ thread: "1.0", class: "reply-fixed", text: "#2 is fixed" })], threads, { self: "U_ME" });
  assert.equal(items[0].refs, "o/r#2");
});

test("toItems: a reply in a thread recorded without refs is about nothing named", () => {
  const items = toItems([hit({ thread: "1.0", class: "reply-other", text: "thanks" })], [{ channel: "C_ONE", ts: "1.0" }], { self: "U_ME" });
  assert.equal(items[0].refs, "");
});

// ------------------------------------------------------------- backlogMerge

test("backlogMerge: two asks at the same ts keep the order they were found", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-backlog-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = new Date(10_000 * 1000);
  const items = [
    { id: "slack:C_TWO:9000.0", key: "C_TWO-9000.0", channel: "C_TWO", ts: "9000.0" },
    { id: "slack:C_ONE:9000.0", key: "C_ONE-9000.0", channel: "C_ONE", ts: "9000.0" },
  ];
  assert.deepEqual(backlogMerge(root, "w", items, { now }).map((i) => i.channel), ["C_TWO", "C_ONE"]);
});

test("backlogMerge: asks found newest first come back oldest first", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-backlog-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = new Date(10_000 * 1000);
  const items = [
    { id: "slack:C_ONE:9500.0", key: "C_ONE-9500.0", channel: "C_ONE", ts: "9500.0" },
    { id: "slack:C_ONE:9000.0", key: "C_ONE-9000.0", channel: "C_ONE", ts: "9000.0" },
    { id: "slack:C_ONE:9200.0", key: "C_ONE-9200.0", channel: "C_ONE", ts: "9200.0" },
  ];
  assert.deepEqual(backlogMerge(root, "w", items, { now }).map((i) => i.ts), ["9000.0", "9200.0", "9500.0"]);
});
