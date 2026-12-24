// A Slack ask's 👀 is ours to keep honest: it goes on when the reviews loop
// actually starts a review (the loop's act.on_dispatch hook, through `hud loop
// sources <ref> --start`), never when the watch merely queues the ask, and an
// ask that ends with no post from us is closed out too (the start reaction
// removed, one neutral reaction added). `hud loop status <watch>` lists the
// asks still showing a claim. Every tree is a temp dir and every Slack, gh and
// claude call is a stub: nothing here reaches Slack, GitHub or a model.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLOSEOUT_CONFIG, SOURCES_FILE, ackStart, addSource, askOutcome, closeOut, danglingAcks, settleAsk } from "../review-sources.mjs";
import { unreactArgv } from "../slack-react.mjs";
import { act, discover } from "../loops/slack-watch.mjs";
import { statusText, tick, validateDef } from "../loop.mjs";
import { hasLine } from "./wait.mjs";

const MSG = { kind: "slack", channel: "C0000000000", ts: "1765300000.000100" };
const MSG2 = { kind: "slack", channel: "C0000000001", ts: "1765300100.000200" };
const NOW = new Date("2026-12-02T00:00:00Z");
const LATER = new Date("2026-12-02T01:00:00Z");

function tree(t, closeout = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-acks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "loops"), { recursive: true });
  if (closeout) fs.writeFileSync(path.join(root, "loops", CLOSEOUT_CONFIG), JSON.stringify(closeout));
  return root;
}
const ledger = (root) => {
  try {
    return fs.readFileSync(path.join(root, "loops", SOURCES_FILE), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
/** A reaction runner stub: records each argv's prompt, answers OK. */
const reactor = (answer = { status: 0, out: "OK" }) => {
  const calls = [];
  const run = async (argv) => (calls.push(argv), typeof answer === "function" ? answer(argv) : answer);
  run.calls = calls;
  run.prompts = () => calls.map((a) => a.at(-1));
  return run;
};

// ------------------------------------------------------------ start at dispatch

test("ackStart reacts the start emoji (default eyes) on each asking message once, and records it", async (t) => {
  const root = tree(t);
  addSource(root, "o/r#123", MSG, { now: NOW });
  addSource(root, "o/r#123", MSG2, { now: NOW });
  const run = reactor();
  const out = await ackStart({ root, ref: "o/r#123", run, now: NOW });
  assert.equal(out.length, 2);
  assert.equal(run.calls.length, 2);
  assert.match(run.prompts()[0], /slack_add_reaction.*C0000000000.*1765300000\.000100.*emoji "eyes"/);
  const acks = ledger(root).filter((r) => r.type === "ack");
  assert.deepEqual(acks.map((a) => [a.channel, a.ts, a.emoji, a.ok]), [["C0000000000", "1765300000.000100", "eyes", true], ["C0000000001", "1765300100.000200", "eyes", true]]);
  await ackStart({ root, ref: "o/r#123", run, now: LATER });
  assert.equal(run.calls.length, 2, "a message already showing our start reaction is not reacted on again");
});

test("ackStart takes the start emoji from _closeout.json, and a PR nobody asked for in Slack reacts nothing", async (t) => {
  const root = tree(t, { reactions: { start: "hourglass" } });
  addSource(root, "o/r#123", MSG, { now: NOW });
  const run = reactor();
  await ackStart({ root, ref: "o/r#123", run, now: NOW });
  assert.match(run.prompts()[0], /emoji "hourglass"/);
  assert.deepEqual(await ackStart({ root, ref: "o/r#9", run, now: NOW }), []);
  assert.equal(run.calls.length, 1);
});

test("a follow-up or re-review dispatched after the ask was closed out does not claim it again", async (t) => {
  const root = tree(t, { reactions: { approve: "test-approve", comment: "test-comment" } });
  addSource(root, "o/r#123", MSG, { now: NOW });
  await ackStart({ root, ref: "o/r#123", run: reactor(), now: NOW });
  closeOut({ root, ref: "o/r#123", head: "h", state: "APPROVED", reviewUrl: null, run: () => ({ status: 0, out: "OK" }), now: NOW });
  const run = reactor();
  assert.deepEqual(await ackStart({ root, ref: "o/r#123", run, now: LATER }), []);
  assert.equal(run.calls.length, 0);
});

test("a failed start reaction is recorded, not counted as a claim, and tried again on the next dispatch", async (t) => {
  const root = tree(t);
  addSource(root, "o/r#123", MSG, { now: NOW });
  await ackStart({ root, ref: "o/r#123", run: reactor({ status: 1, out: "boom" }), now: NOW });
  assert.equal(ledger(root).find((r) => r.type === "ack").ok, false);
  assert.deepEqual(danglingAcks([root]), [], "a reaction that never landed claims nothing");
  const run = reactor();
  await ackStart({ root, ref: "o/r#123", run, now: LATER });
  assert.equal(run.calls.length, 1);
});

test("the loop runs act.on_dispatch for each act it starts, with the act's vars, and never for an item it holds", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-acks-loop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, "hook.txt");
  fs.mkdirSync(path.join(root, "loops"));
  const raw = {
    schema: "hud.loop/1",
    title: "t",
    every: "20m",
    caps: { per_day: 5, concurrent: 5, attempts: 1 },
    discover: ["true"],
    act: { cmd: ["node", "-e", "0"], timeout: "1m", on_dispatch: ["sh", "-c", `printf "%s|%s\\n" "$0" "$1" >> ${out}`, "{id}", "{session}"] },
    done: { file: "out/{number}.json" },
  };
  assert.deepEqual(validateDef(raw, "reviews").errors, []);
  fs.writeFileSync(path.join(root, "loops/reviews.json"), JSON.stringify(raw));
  const found = [
    { id: "o/r#1", generation: "g1", number: 1 },
    { id: "o/r#2", generation: "g1", number: 2, hold: "someone else's changes requested", hold_kind: "you" },
    { id: "o/r#3", generation: "g1", number: 3, skip: "a draft" },
  ];
  const p = await tick(root, "reviews", { discover: async () => found });
  for (let i = 0; i < 100 && !hasLine(out); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  const lines = fs.readFileSync(out, "utf8").trim().split("\n");
  assert.equal(lines.length, 1, "held and skipped items get no hook");
  const session = JSON.parse(fs.readFileSync(path.join(root, "loops/reviews/state.json"), "utf8")).items["o/r#1"].session;
  assert.equal(lines[0], `o/r#1|${session}`);
  assert.equal(p.dispatch.length, 1);
});

test("act.on_dispatch must be a command", () => {
  const raw = { schema: "hud.loop/1", title: "t", every: "20m", discover: ["true"], act: { cmd: ["true"], on_dispatch: "hud" }, done: { file: "x" } };
  assert.ok(validateDef(raw, "x").errors.some((e) => e.startsWith("act.on_dispatch")));
});

// ------------------------------------------------------------ the watch no longer claims at queue time

const WATCH = { self: "U0000000009", loop: "reviews", searches: [{ id: "requests", keywords: ["pull"], in: ["C0000000000"] }], github: "octo-cat", teams: [], thread_days: 7 };

test("the watch's request act queues the ask and reacts nothing: the review has not started", async (t) => {
  const root = tree(t);
  const log = [];
  await act({
    root,
    config: WATCH,
    name: "watch",
    item: { kind: "request", key: "C0000000000-1765300000.000100", channel: "C0000000000", ts: "1765300000.000100", from: "U0000000001", refs: "o/r#123", text: "x" },
    now: NOW,
    runHud: async (args) => (log.push(["hud", ...args]), { status: 0, stdout: "" }),
    runClaude: async (argv) => (log.push(["claude", argv.at(-1)]), { status: 0, stdout: "OK" }),
    prInfo: async () => ({ state: "OPEN", requested: ["octo-cat"], reviewed: [] }),
  });
  assert.equal(log.filter((l) => l[0] === "hud").length, 1, "queued");
  assert.deepEqual(log.filter((l) => l[0] === "claude"), [], "no reaction until the reviews loop dispatches");
});

test("a second ask for a PR whose review is already running gets the start reaction at once; one still queued does not", async (t) => {
  const root = tree(t);
  fs.mkdirSync(path.join(root, "watch/watch/threads"), { recursive: true });
  fs.writeFileSync(path.join(root, "watch/watch/threads/C0000000000-1765300000.000100.json"), JSON.stringify({ channel: MSG.channel, ts: MSG.ts, refs: ["o/r#123", "o/r#7"], until: "2027-01-01T00:00:00Z" }));
  fs.mkdirSync(path.join(root, "loops/reviews"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops/reviews/state.json"), JSON.stringify({ name: "reviews", items: { "o/r#123": { status: "running" }, "o/r#7": { status: "queued" } } }));
  const prompts = [];
  await act({
    root,
    config: WATCH,
    name: "watch",
    item: { kind: "request", key: "x", channel: MSG2.channel, ts: MSG2.ts, from: "U0000000001", refs: "o/r#123 o/r#7", text: "x" },
    now: NOW,
    runHud: async () => ({ status: 0, stdout: "" }),
    runClaude: async (argv) => (prompts.push(argv.at(-1)), { status: 0, stdout: "OK" }),
    prInfo: async () => ({ state: "OPEN", requested: ["octo-cat"], reviewed: [] }),
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], new RegExp(`${MSG2.channel}.*${MSG2.ts.replace(".", "\\.")}.*emoji "eyes"`));
  // A third message asking only for the queued PR: its review has not started.
  await act({
    root,
    config: WATCH,
    name: "watch",
    item: { kind: "request", key: "y", channel: "C0000000002", ts: "1765300200.000300", from: "U0000000001", refs: "o/r#7", text: "x" },
    now: NOW,
    runHud: async () => ({ status: 0, stdout: "" }),
    runClaude: async (argv) => (prompts.push(argv.at(-1)), { status: 0, stdout: "OK" }),
    prInfo: async () => ({ state: "OPEN", requested: ["octo-cat"], reviewed: [] }),
  });
  assert.equal(prompts.length, 1, "a PR still queued gets no claim");
});

// ------------------------------------------------------------ settling without a post

const ack = async (root, ref, src = MSG, at = NOW) => {
  addSource(root, ref, src, { now: at });
  await ackStart({ root, ref, run: reactor(), now: at });
};

test("askOutcome: an ask whose review is still running waits, with no gh read", async (t) => {
  const root = tree(t);
  await ack(root, "o/r#123");
  const reads = [];
  const o = await askOutcome([root], MSG, { statusOf: () => "running", prState: async (r) => (reads.push(r), "MERGED") });
  assert.equal(o.settled, false);
  assert.deepEqual(reads, []);
});

test("askOutcome: merged while our review ran (or after we rendered and did not post) settles with no post", async (t) => {
  const root = tree(t);
  await ack(root, "o/r#123");
  for (const status of ["done", "held", "failed", null]) {
    const o = await askOutcome([root], MSG, { statusOf: () => status, prState: async () => "MERGED" });
    assert.deepEqual([o.settled, o.kind], [true, "settled"], `status ${status}`);
    assert.deepEqual(o.refs, [{ ref: "o/r#123", how: "merged" }]);
  }
  const open = await askOutcome([root], MSG, { statusOf: () => "held", prState: async () => "OPEN" });
  assert.equal(open.settled, false, "a rendered verdict on an open PR still waits on you");
  const unknown = await askOutcome([root], MSG, { statusOf: () => "done", prState: async () => null });
  assert.equal(unknown.settled, false, "gh gave no answer: nothing is decided");
});

test("askOutcome: a deadlettered or skipped item settles with no post, open PR or not", async (t) => {
  const root = tree(t);
  await ack(root, "o/r#123");
  for (const status of ["deadletter", "skipped"]) {
    const o = await askOutcome([root], MSG, { statusOf: () => status, prState: async () => "OPEN" });
    assert.deepEqual([o.settled, o.kind, o.refs[0].how], [true, "settled", status]);
  }
});

test("askOutcome: a message for two PRs, one posted and one merged after it, settles with close-out's final reaction", async (t) => {
  const root = tree(t, { reactions: { approve: "test-approve", comment: "test-comment" } });
  await ack(root, "o/r#1");
  addSource(root, "o/r#2", MSG, { now: NOW });
  closeOut({ root, ref: "o/r#1", head: "h", state: "APPROVED", reviewUrl: null, run: () => ({ status: 0, out: "OPEN" }), now: NOW });
  const o = await askOutcome([root], MSG, { statusOf: () => "done", prState: async () => "MERGED" });
  assert.deepEqual([o.settled, o.kind], [true, "approve"]);
});

test("settleAsk removes the start reaction (with a remove_tool) and adds the neutral one; the ask stops dangling", async (t) => {
  const root = tree(t, { remove_tool: "mcp__example__slack_remove_reaction", reactions: { settled: "test-settled" } });
  await ack(root, "o/r#123");
  assert.equal(danglingAcks([root]).length, 1);
  const run = reactor();
  const rec = await settleAsk({ root, source: MSG, kind: "settled", reason: "o/r#123 merged", run, now: LATER });
  assert.equal(run.calls.length, 2);
  assert.match(run.prompts()[0], /mcp__example__slack_remove_reaction.*emoji "eyes"/);
  assert.match(run.prompts()[1], /slack_add_reaction.*emoji "test-settled"/);
  assert.equal(rec.removed, true);
  assert.deepEqual(danglingAcks([root]), []);
  assert.equal((await settleAsk({ root, source: MSG, kind: "settled", reason: "again", run, now: LATER })), null, "settled once");
  assert.equal(run.calls.length, 2);
});

test("settleAsk with no remove_tool leaves the start reaction, says so, and still adds the neutral default", async (t) => {
  const root = tree(t);
  await ack(root, "o/r#123");
  const run = reactor();
  const rec = await settleAsk({ root, source: MSG, kind: "settled", reason: "deadletter", run, now: LATER });
  assert.equal(run.calls.length, 1);
  assert.match(run.prompts()[0], /emoji "heavy_minus_sign"/);
  assert.equal(rec.removed, false);
  assert.match(rec.remove_reason, /remove_tool/);
});

test("settleAsk on a message that never got our start reaction adds nothing", async (t) => {
  const root = tree(t);
  addSource(root, "o/r#123", MSG, { now: NOW });
  const run = reactor();
  assert.equal(await settleAsk({ root, source: MSG, kind: "settled", reason: "merged", run, now: LATER }), null);
  assert.equal(run.calls.length, 0);
});

test("a review posted after our start reaction is not dangling", async (t) => {
  const root = tree(t, { reactions: { approve: "test-approve", comment: "test-comment" } });
  await ack(root, "o/r#123");
  closeOut({ root, ref: "o/r#123", head: "h", state: "APPROVED", reviewUrl: null, run: () => ({ status: 0, out: "OK" }), now: LATER });
  assert.deepEqual(danglingAcks([root]), []);
});

test("unreactArgv refuses a tool that is not an MCP tool name, and a bad emoji", () => {
  assert.throws(() => unreactArgv({ channel: "C0000000000", ts: "1.2", emoji: "eyes", tool: "rm -rf" }), /tool/);
  assert.throws(() => unreactArgv({ channel: "C0000000000", ts: "1.2", emoji: "Not An Emoji", tool: "mcp__x__y" }), /emoji/);
  const argv = unreactArgv({ channel: "C0000000000", ts: "1.2", emoji: "eyes", tool: "mcp__x__y" });
  assert.equal(argv[argv.indexOf("--allowedTools") + 1], "mcp__x__y");
});

// ------------------------------------------------------------ the watch drives the settle

function watchTree(t, closeout = {}) {
  const root = tree(t, closeout);
  const state = { name: "reviews", items: { "o/r#123": { status: "done", generation: "g1" } } };
  fs.mkdirSync(path.join(root, "loops/reviews"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops/reviews/state.json"), JSON.stringify(state));
  fs.writeFileSync(path.join(root, "loops/reviews.json"), JSON.stringify({ schema: "hud.loop/1", title: "r", every: "20m", discover: ["true"], act: { cmd: ["true"] }, done: { file: "x" } }));
  return root;
}
const idle = async () => ({ status: 0, stdout: "" });

test("discover offers a settle item for an acked ask whose PR merged with no post, and only every settle_every", async (t) => {
  const root = watchTree(t);
  await ack(root, "o/r#123");
  const reads = [];
  const prState = async (r) => (reads.push(r), "MERGED");
  const items = await discover({ root, config: WATCH, name: "watch", runClaude: idle, prState, now: LATER });
  const s = items.filter((i) => i.kind === "settle");
  assert.equal(s.length, 1);
  assert.deepEqual([s[0].channel, s[0].ts, s[0].refs, s[0].class], [MSG.channel, MSG.ts, "o/r#123", "settled"]);
  for (const k of ["kind", "key", "channel", "ts", "thread", "from", "class", "refs", "text"]) assert.ok(s[0][k], `settle.${k} has a value`);
  assert.deepEqual(reads, ["o/r#123"]);
  await discover({ root, config: WATCH, name: "watch", runClaude: idle, prState, now: new Date(LATER.getTime() + 60_000) });
  assert.deepEqual(reads, ["o/r#123"], "within settle_every: no gh read");
});

test("discover offers nothing for an ask still under review, and reads no PR when nothing is acked", async (t) => {
  const root = watchTree(t);
  const reads = [];
  assert.deepEqual(await discover({ root, config: WATCH, name: "watch", runClaude: idle, prState: async (r) => (reads.push(r), "MERGED"), now: LATER }), []);
  assert.deepEqual(reads, []);
  await ack(root, "o/r#123");
  fs.writeFileSync(path.join(root, "loops/reviews/state.json"), JSON.stringify({ name: "reviews", items: { "o/r#123": { status: "running" } } }));
  assert.deepEqual(await discover({ root, config: WATCH, name: "watch", runClaude: idle, prState: async (r) => (reads.push(r), "MERGED"), now: LATER }), []);
});

test("the watch's settle act closes the ask out and leaves its done mark", async (t) => {
  const root = watchTree(t, { reactions: { settled: "test-settled" } });
  await ack(root, "o/r#123");
  const [item] = (await discover({ root, config: WATCH, name: "watch", runClaude: idle, prState: async () => "CLOSED", now: LATER })).filter((i) => i.kind === "settle");
  const prompts = [];
  await act({ root, config: WATCH, name: "watch", item, now: LATER, runClaude: async (argv) => (prompts.push(argv.at(-1)), { status: 0, stdout: "OK" }) });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /emoji "test-settled"/);
  assert.ok(fs.existsSync(path.join(root, "watch/watch/done", `${item.key}.json`)));
  assert.deepEqual(danglingAcks([root]), []);
});

// ------------------------------------------------------------ status

test("hud loop status <watch> lists asks with no post from us, and counts the dangling acks", async (t) => {
  const root = watchTree(t);
  fs.writeFileSync(path.join(root, "loops/watch.json"), JSON.stringify({ schema: "hud.loop/1", title: "w", every: "3m", discover: ["true"], act: { cmd: ["true"] }, done: { file: "watch/watch/done/{key}.json" } }));
  const done = path.join(root, "watch/watch/done");
  fs.mkdirSync(done, { recursive: true });
  const mark = (src, refs) => fs.writeFileSync(path.join(done, `${src.channel}-${src.ts}.json`), JSON.stringify({ key: `${src.channel}-${src.ts}`, kind: "request", done: true, channel: src.channel, ts: src.ts, refs }));
  mark(MSG, ["o/r#123"]);
  mark(MSG2, ["o/r#7"]);
  await ack(root, "o/r#123");
  addSource(root, "o/r#7", MSG2, { now: NOW });
  const text = statusText(root, "watch", null, LATER);
  assert.match(text, /asks with no post from us: 2 \(1 dangling ack\)/);
  assert.match(text, /C0000000000 1765300000\.000100 .*o\/r#123 \(done\).*eyes/);
  assert.match(text, /C0000000001 1765300100\.000200 .*o\/r#7/);
});
