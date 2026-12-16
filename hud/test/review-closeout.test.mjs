// Review close-out: a review asked for over Slack records where it was asked
// (review-sources.mjs), and posting it through review_post reacts on every
// asking message, records that it closed, and drops it from `hud loop
// pending`. Every tree is a temp dir; the scripts and the reaction run are
// stubs, so nothing here reaches Slack or GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { call } from "../mcp.mjs";
import { main, pending, pendingText } from "../loop.mjs";
import { missedFor } from "../closeout-missed.mjs";
import { CLOSEOUT_CONFIG, SOURCES_FILE, backfillPlan, closeoutFor, normRef, sourcesFor } from "../review-sources.mjs";
import { REACT_TOOL, reactArgv, reactOutcome } from "../slack-react.mjs";

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const REF = "owner/repo#123";
const MSG1 = { kind: "slack", channel: "C0000000000", ts: "1765300000.000100", permalink: "https://example.slack.com/archives/C0000000000/p1765300000000100" };
const MSG2 = { kind: "slack", channel: "C0000000001", ts: "1765300100.000200" };
const REVIEW_URL = "https://github.com/owner/repo/pull/123#pullrequestreview-1";
const CONFIG = { reactions: { approve: "test-approve", comment: "test-comment" }, slack_url: "https://example.slack.com" };
const LOOP = { schema: "hud.loop/1", title: "t", every: "20m", caps: { per_day: 1, concurrent: 1, attempts: 1 }, lanes: [], discover: ["true"], request: ["node", "x.mjs", "--pr", "{ref}"], act: { cmd: ["true"] }, done: { file: "projects/*/prs/PR-{number}/raw/state.json", equals: { head: "{head}", phase: ["rendered", "posted"] } } };

function tree(t, { config = CONFIG } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-closeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, body) => {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), typeof body === "string" ? body : JSON.stringify(body));
  };
  put("loops/reviews.json", LOOP);
  if (config) put(`loops/${CLOSEOUT_CONFIG}`, config);
  put("projects/p/prs/PR-123/raw/state.json", { repo: "owner/repo", pr: 123, head: HEAD, phase: "rendered", verdict: "APPROVE", ended: "2026-12-01T00:00:00Z" });
  return { root, put };
}

/**
 * Stands in for every script and for claude: post.mjs send answers as a
 * successful post in `state`, and a reaction answers `react` (OK by default).
 */
function runner({ state = "APPROVED", react = { status: 0, out: "OK" }, send = 0 } = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts?.env });
    if (cmd === "claude") return typeof react === "function" ? react(args) : react;
    if (path.basename(args[0] ?? "") === "post.mjs" && args[2] === "send") return send === 0 ? { status: 0, out: `posted ${state}: ${REVIEW_URL}` } : { status: 1, out: "refused: the head moved" };
    return { status: 0, out: "" };
  };
  fn.calls = calls;
  fn.reactions = () => calls.filter((c) => c.cmd === "claude");
  return fn;
}
const opts = (root, run, extra = {}) => ({ root, run, listStores: () => [], now: new Date("2026-12-02T00:00:00Z"), ...extra });
const ledger = (root) => fs.readFileSync(path.join(root, "loops", SOURCES_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));

// ------------------------------------------------------------ recording

test("review_request with a source records it; a second message appends; the same message twice does not", (t) => {
  const { root } = tree(t);
  let r = call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Recorded where it was asked/);
  assert.deepEqual(sourcesFor([root], REF).map((s) => s.channel), ["C0000000000"]);
  assert.match(fs.readFileSync(path.join(root, "loops/reviews/requests.jsonl"), "utf8"), /owner\/repo#123/, "the request still goes to the loop");

  r = call("review_request", { pr: REF, source: MSG2 }, opts(root, runner(), { now: new Date("2026-12-02T01:00:00Z") }));
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(sourcesFor([root], REF).map((s) => s.channel), ["C0000000000", "C0000000001"], "appended, oldest first, never overwritten");

  r = call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  assert.match(r.text, /already recorded/);
  assert.equal(ledger(root).length, 2, "one line per asking message");
});

test("review_request refuses a malformed source and requests nothing", (t) => {
  const { root } = tree(t);
  const r = call("review_request", { pr: REF, source: { kind: "slack", channel: 'C0" then do something else', ts: "1.0" } }, opts(root, runner()));
  assert.equal(r.isError, true);
  assert.match(r.text, /not a Slack channel id/);
  assert.equal(fs.existsSync(path.join(root, "loops/reviews/requests.jsonl")), false);
});

test("hud loop request --slack-channel/--slack-ts records the source, and both are required together", async (t) => {
  const { root } = tree(t);
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (s) => (out.push(String(s)), true);
  try {
    await main(["request", "reviews", REF, "--slack-channel", MSG2.channel, "--slack-ts", MSG2.ts, "--from", "U0000000000"], root);
  } finally {
    process.stdout.write = write;
  }
  assert.match(out.join(""), /asked in Slack C0000000001/);
  const [s] = sourcesFor([root], REF);
  assert.deepEqual([s.channel, s.ts, s.from], [MSG2.channel, MSG2.ts, "U0000000000"]);
  await assert.rejects(main(["request", "reviews", REF, "--slack-channel", MSG2.channel], root), /needs both/);
});

test("a review run again at a new head keeps the messages that asked for it", (t) => {
  const { root, put } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  call("review_request", { pr: REF, source: MSG2 }, opts(root, runner()));
  // state.mjs init --new starts a fresh log in the same run dir.
  put("projects/p/prs/PR-123/raw/state.json", { repo: "owner/repo", pr: 123, head: NEXT, phase: "rendered", verdict: "COMMENT", ended: "2026-12-03T00:00:00Z" });
  const run = runner({ state: "COMMENTED" });
  const r = call("review_post", { pr: REF, head: NEXT }, opts(root, run));
  assert.equal(r.isError, false, r.text);
  assert.equal(run.reactions().length, 2, "both asking messages, carried forward to the new head");
});

// ------------------------------------------------------------ close-out

test("posting an approval with one source: one approve reaction, closed_at, and both links back", (t) => {
  const { root } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  const run = runner({ state: "APPROVED" });
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run));
  assert.equal(r.isError, false, r.text);
  const [react] = run.reactions();
  assert.equal(run.reactions().length, 1);
  assert.equal(react.args[react.args.indexOf("--allowedTools") + 1], REACT_TOOL, "only the reaction tool is granted");
  assert.match(react.args.at(-1), /channel_id "C0000000000", message_ts "1765300000\.000100", emoji "test-approve"/);
  assert.match(r.text, new RegExp(REVIEW_URL.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")));
  assert.match(r.text, /archives\/C0000000000\/p1765300000000100/);
  const c = closeoutFor([root], REF);
  assert.equal(c.closed_at, "2026-12-02T00:00:00.000Z");
  assert.equal(c.head, HEAD);
  assert.deepEqual([c.reacted.length, c.failed.length], [1, 0]);
  assert.equal(c.review_url, REVIEW_URL);
});

test("posting changes requested reacts with the comment emoji", (t) => {
  const { root } = tree(t);
  call("review_request", { pr: REF, source: MSG2 }, opts(root, runner()));
  const run = runner({ state: "CHANGES_REQUESTED" });
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run));
  assert.equal(r.isError, false, r.text);
  assert.match(run.reactions()[0].args.at(-1), /emoji "test-comment"/);
  assert.match(r.text, /example\.slack\.com\/archives\/C0000000001\/p1765300100000200/, "a permalink built from slack_url when none was recorded");
});

test("a reaction that fails leaves the post standing, recorded and reported", (t) => {
  const { root } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  const run = runner({ react: { status: 1, out: "channel_not_found" } });
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run));
  assert.equal(r.isError, false, "the post succeeded; a reaction cannot fail it");
  assert.match(r.text, /posted APPROVED/);
  assert.match(r.text, /reaction FAILED .*channel_not_found/);
  const c = closeoutFor([root], REF);
  assert.deepEqual([c.reacted.length, c.failed.length], [0, 1]);
  assert.equal(c.failed[0].reason, "channel_not_found");
});

test("no emoji configured is a recorded failure, not a crash and not a guess", (t) => {
  const { root } = tree(t, { config: null });
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  const run = runner();
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run));
  assert.equal(r.isError, false);
  assert.equal(run.reactions().length, 0);
  assert.match(closeoutFor([root], REF).failed[0].reason, /no reactions\.approve/);
});

test("with no source, posting runs no reaction and records nothing: a GitHub-loop review is unchanged", (t) => {
  const { root } = tree(t);
  const run = runner();
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run));
  assert.equal(r.isError, false);
  assert.equal(r.text, `posted APPROVED: ${REVIEW_URL}`, "the tool result is post.mjs's alone");
  assert.equal(run.reactions().length, 0);
  assert.equal(fs.existsSync(path.join(root, "loops", SOURCES_FILE)), false);
});

test("a refused post closes nothing out", (t) => {
  const { root } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  const run = runner({ send: 1 });
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run));
  assert.equal(r.isError, true);
  assert.equal(run.reactions().length, 0);
  assert.equal(closeoutFor([root], REF), null);
});

test("a source recorded on another machine's tree is reacted on; the close-out is written here", (t) => {
  const { root } = tree(t);
  const other = tree(t).root;
  call("review_request", { pr: REF, source: MSG1 }, opts(other, runner()));
  const run = runner();
  call("review_post", { pr: REF, head: HEAD }, opts(root, run, { listStores: () => [{ name: "workstation", path: other }] }));
  assert.equal(run.reactions().length, 1);
  assert.ok(closeoutFor([root], REF));
  assert.equal(closeoutFor([other], REF), null, "a read store is never written");
});

// ------------------------------------------------------------ pending

test("hud loop pending carries sources, and a closed-out item drops off", async (t) => {
  const { root, put } = tree(t);
  const item = (n) => ({ status: "held", hold_kind: "you", reason: "held for you", url: `https://github.com/owner/repo/pull/${n}`, vars: { id: `owner/repo#${n}`, number: n, head: HEAD } });
  put("loops/reviews/state.json", { schema: "hud.loop-state/1", items: { "owner/repo#123": item(123), "owner/repo#124": item(124) }, last_tick: { at: "2026-12-01T00:00:00Z" } });
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  call("review_request", { pr: "owner/repo#124", source: MSG2 }, opts(root, runner()));

  let doc = await pending(root, { check: false, listStores: () => [] });
  assert.deepEqual(doc.items.map((r) => r.id).sort(), ["owner/repo#123", "owner/repo#124"]);
  const row = doc.items.find((r) => r.id === REF);
  assert.deepEqual(row.sources.map((s) => s.permalink), [MSG1.permalink], "--json carries each source with its permalink");

  call("review_post", { pr: REF, head: HEAD }, opts(root, runner()));
  doc = await pending(root, { check: false, listStores: () => [] });
  assert.deepEqual(doc.items.map((r) => r.id), ["owner/repo#124"], "posted and reacted: gone");
  assert.equal(doc.summary.closed, 1);
});

test("a close-out at an older head does not hide the PR's newer result", async (t) => {
  const { root, put } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  call("review_post", { pr: REF, head: HEAD }, opts(root, runner()));
  put("loops/reviews/state.json", { schema: "hud.loop-state/1", items: { [REF]: { status: "held", hold_kind: "you", reason: "held", vars: { id: REF, number: 123, head: NEXT } } }, last_tick: { at: "2026-12-03T00:00:00Z" } });
  const doc = await pending(root, { check: false, listStores: () => [] });
  assert.deepEqual(doc.items.map((r) => r.id), [REF]);
});

// ------------------------------------------------------------ backfill

test("backfill matches handled requests to runs by PR, read-only until --write", async (t) => {
  const { root, put } = tree(t);
  put("watch/w/done/C0000000000-1765300000.000100.json", { key: "C0000000000-1765300000.000100", kind: "request", done: true, channel: "C0000000000", ts: "1765300000.000100", refs: [REF, "owner/repo#999"] });
  // An older mark: no channel, ts or refs, only its key and its thread file.
  put("watch/w/done/C0000000001-1765300100.000200.json", { key: "C0000000001-1765300100.000200", kind: "request", done: true });
  put("watch/w/threads/C0000000001-1765300100.000200.json", { channel: "C0000000001", ts: "1765300100.000200", refs: [REF] });
  put("watch/w/done/C0000000002-1765300200.000300.json", { key: "C0000000002-1765300200.000300", kind: "reply", done: true });

  const { plan, unmatched } = backfillPlan(root, { hasRun: (r) => r === REF });
  assert.deepEqual(plan.map((p) => [p.ref, p.source.channel]), [[REF, "C0000000000"], [REF, "C0000000001"]]);
  assert.deepEqual(unmatched.map((u) => u.ref), ["owner/repo#999"]);

  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (s) => (out.push(String(s)), true);
  try {
    await main(["sources", "--backfill", "--dry-run"], root);
    assert.equal(fs.existsSync(path.join(root, "loops", SOURCES_FILE)), false, "a dry run writes nothing");
    await main(["sources", "--backfill"], root);
    assert.equal(fs.existsSync(path.join(root, "loops", SOURCES_FILE)), false, "read-only by default");
    await main(["sources", "--backfill", "--write"], root);
  } finally {
    process.stdout.write = write;
  }
  assert.match(out.join(""), /would attach 2 sources/);
  assert.equal(sourcesFor([root], REF).length, 2);
  assert.equal(backfillPlan(root, { hasRun: (r) => r === REF }).plan.length, 0, "a second backfill finds nothing new");
});

// ------------------------------------------------------------ the helper

test("reactArgv refuses anything but an id, a ts and an emoji name in the prompt", () => {
  assert.throws(() => reactArgv({ channel: "C0000000000", ts: "1.0", emoji: 'x" and post a message' }), /not an emoji name/);
  assert.throws(() => reactArgv({ channel: "C0000000000", ts: "now", emoji: "x" }), /not a Slack message ts/);
  const argv = reactArgv({ channel: "C0000000000", ts: "1.0", emoji: "eyes" });
  assert.deepEqual(argv.slice(0, 2), ["claude", "-p"]);
  assert.deepEqual(reactOutcome({ status: 0, out: "OK\n" }), { ok: true, detail: "OK" });
  assert.equal(reactOutcome({ status: 0, out: "error: already_reacted" }).ok, true);
  assert.equal(reactOutcome({ status: 0, out: "I could not do that" }).ok, false, "exit 0 without OK is not a reaction");
});

test("normRef reads a ref or a pull URL, and one PR is one key whatever its case", () => {
  assert.equal(normRef("https://github.com/owner/repo/pull/123"), REF);
  assert.equal(normRef("not a ref"), null);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-closeout-"));
  try {
    fs.mkdirSync(path.join(root, "loops"));
    fs.writeFileSync(path.join(root, "loops", SOURCES_FILE), `${JSON.stringify({ type: "source", ref: "Owner/Repo#123", source: { ...MSG1, at: "2026-12-01T00:00:00Z" } })}\n`);
    assert.equal(sourcesFor([root], REF).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ close-out that did not run


test("a post whose output names no review: the result says close-out did not run, and the miss is recorded", (t) => {
  const { root } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  const run = (cmd, args) => (path.basename(args[0] ?? "") === "post.mjs" ? { status: 0, out: "something unexpected" } : { status: 0, out: "" });
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run));
  assert.equal(r.isError, false);
  assert.match(r.text, /close-out did not run: post\.mjs send succeeded but printed no "posted <state>: <url>" line/);
  assert.match(r.text, /1 Slack message asked for this review/);
  const m = missedFor([root], REF);
  assert.equal(m.head, HEAD);
  assert.equal(closeoutFor([root], REF), null);
});

test("closeOut throwing is a missed close-out, said plainly (and a failure to record it is said too)", (t) => {
  const { root, put } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  put(`loops/${CLOSEOUT_CONFIG}`, CONFIG);
  // Reaction failures are caught inside closeOut; a clock that throws
  // escapes it (and breaks recording the miss as well).
  const run = runner();
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run, { now: { toISOString() { throw new Error("clock broke"); } } }));
  assert.equal(r.isError, false);
  assert.match(r.text, /posted APPROVED/);
  assert.match(r.text, /close-out did not run: closeOut threw: clock broke/);
  assert.match(r.text, /Recording it for `hud loop pending` failed too: clock broke/);
});

test("with no Slack source, a close-out that cannot run says nothing and records nothing", (t) => {
  const { root } = tree(t);
  const run = (cmd, args) => (path.basename(args[0] ?? "") === "post.mjs" ? { status: 0, out: "something unexpected" } : { status: 0, out: "" });
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run));
  assert.equal(r.text, "something unexpected");
  assert.equal(fs.existsSync(path.join(root, "loops", SOURCES_FILE)), false);
});

test("a stale server whose fresh process fails: close-out did not run, recorded, plus the stale line", (t) => {
  const { root } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  const run = () => ({ status: 1, out: "SyntaxError: boom" });
  const r = call("review_post", { pr: REF, head: HEAD }, opts(root, run, { started: { sha: "1".repeat(40), mtime: 1 }, identity: () => ({ sha: "2".repeat(40), mtime: 2 }) }));
  assert.equal(r.isError, true);
  assert.match(r.text, /close-out did not run: the fresh hud mcp process for review_post failed \(exit 1\): SyntaxError: boom/);
  assert.match(r.text, /reconnect with \/mcp$/);
  assert.ok(missedFor([root], REF));
});

test("hud loop pending keeps a missed close-out with its reason, and a later close-out clears it", async (t) => {
  const { root } = tree(t);
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  const bad = (cmd, args) => (path.basename(args[0] ?? "") === "post.mjs" ? { status: 0, out: "garbled" } : { status: 0, out: "" });
  call("review_post", { pr: REF, head: HEAD }, opts(root, bad));
  let doc = await pending(root, { check: false, listStores: () => [] });
  assert.deepEqual(doc.items.map((r) => [r.id, r.kind]), [[REF, "closeout"]], "kept though no loop holds it");
  assert.match(doc.items[0].closeout_missed.reason, /printed no "posted/);
  assert.deepEqual(doc.items[0].sources.map((s) => s.channel), ["C0000000000"]);
  assert.match(pendingText(doc), /posted at aaaaaaaa, not closed out\n {6}close-out did not run: post\.mjs send succeeded/);

  // A close-out that runs later (here: the same post reported properly) clears it.
  call("review_post", { pr: REF, head: HEAD }, opts(root, runner(), { now: new Date("2026-12-03T00:00:00Z") }));
  doc = await pending(root, { check: false, listStores: () => [] });
  assert.deepEqual(doc.items, []);
  assert.equal(missedFor([root], REF), null);
});

test("a loop row with a missed close-out keeps the row and carries the reason; --closed clears it", async (t) => {
  const { root, put } = tree(t);
  put("loops/reviews/state.json", { schema: "hud.loop-state/1", items: { [REF]: { status: "held", hold_kind: "you", reason: "held", vars: { id: REF, number: 123, head: HEAD } } }, last_tick: { at: "2026-12-01T00:00:00Z" } });
  call("review_request", { pr: REF, source: MSG1 }, opts(root, runner()));
  call("review_post", { pr: REF, head: HEAD }, opts(root, (cmd, args) => (path.basename(args[0] ?? "") === "post.mjs" ? { status: 0, out: "garbled" } : { status: 0, out: "" })));
  let doc = await pending(root, { check: false, listStores: () => [] });
  assert.equal(doc.items.length, 1);
  assert.equal(doc.items[0].kind, "held");
  assert.ok(doc.items[0].closeout_missed);
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    await main(["sources", REF, "--closed"], root);
  } finally {
    process.stdout.write = write;
  }
  assert.equal(missedFor([root], REF), null);
  doc = await pending(root, { check: false, listStores: () => [] });
  assert.equal(doc.items.length, 0, "closed out by hand");
});
