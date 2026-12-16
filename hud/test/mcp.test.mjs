// hud mcp: the review_preview and review_post tools. The scripts they run are
// stubbed; the HUD tree is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { call, findRun, handle, machineryIdentity, staleness, TOOLS } from "../mcp.mjs";

const SHA = "a".repeat(40);
function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-mcp-"));
  const put = (p, s) => {
    fs.mkdirSync(path.join(root, path.dirname(p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), JSON.stringify(s));
  };
  put("projects/a/prs/PR-7/raw/state.json", { repo: "o/r", pr: 7, head: SHA, ended: "2026-01-02T00:00:00Z" });
  put("projects/b/prs/PR-7/raw/state.json", { repo: "o/r", pr: 7, head: SHA, ended: "2026-01-03T00:00:00Z" });
  put("projects/c/prs/PR-7/raw/state.json", { repo: "o/other", pr: 7, ended: "2026-01-09T00:00:00Z" });
  put("projects/b/prs/PR-7/raw/evidence/target.json", { repo_dir: "/repo" });
  return root;
}
const stub = (status = 0) => {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts?.cwd });
    return { status, out: `${path.basename(args[0] ?? cmd)} ${args.slice(1).join(" ")}` };
  };
  fn.calls = calls;
  return fn;
};

test("findRun: the newest run of that repo and number, not another repo's", () => {
  const root = tree();
  assert.equal(findRun(root, "o/r#7").run, path.join(root, "projects/b/prs/PR-7/raw"));
  assert.equal(findRun(root, "o/r#8"), null);
  assert.equal(findRun(root, "not a ref"), null);
});

test("review_preview rechecks from the review's repo, records a review posted by hand, then freshness, postable and stage", () => {
  const root = tree();
  const run = stub();
  const r = call("review_preview", { pr: "o/r#7" }, { root, run });
  assert.equal(r.isError, false);
  assert.deepEqual(run.calls.map((c) => path.basename(c.args[0])), ["review-evidence.sh", "posted-at-head.mjs", "freshness.mjs", "postable.mjs", "post.mjs"]);
  assert.equal(run.calls[0].cwd, "/repo");
  assert.deepEqual(run.calls[1].args.slice(-1), ["--record"]);
  assert.deepEqual(run.calls[4].args.slice(-1), ["stage"]);
});

test("review_preview reports a refused stage as an error", () => {
  const r = call("review_preview", { pr: "o/r#7" }, { root: tree(), run: stub(1) });
  assert.equal(r.isError, true);
});

test("review_post sends only with a full sha, and only through post.mjs send", () => {
  const root = tree();
  const run = stub();
  assert.match(call("review_post", { pr: "o/r#7", head: "abc" }, { root, run }).text, /full 40-character sha/);
  assert.equal(run.calls.length, 0);
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root, run });
  assert.equal(r.isError, false);
  assert.deepEqual(run.calls[0].args.slice(-2), ["send", SHA]);
});

test("unknown PRs and malformed refs are refused without running anything", () => {
  const run = stub();
  assert.match(call("review_preview", { pr: "o/r#99" }, { root: tree(), run }).text, /no review of o\/r#99/);
  assert.match(call("review_preview", { pr: "nope" }, { root: tree(), run }).text, /owner\/repo#N/);
  assert.equal(run.calls.length, 0);
});

test("JSON-RPC: initialize, tools/list, tools/call, unknown method, notification", () => {
  assert.equal(handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }).result.serverInfo.name, "hud");
  assert.deepEqual(handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }).result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  const r = handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "review_preview", arguments: { pr: "bad" } } }, { root: tree(), run: stub() });
  assert.equal(r.result.isError, true);
  assert.equal(handle({ jsonrpc: "2.0", id: 4, method: "nope" }).error.code, -32601);
  assert.equal(handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
});

test("review_request queues the PR on the one loop that takes requests, and refuses otherwise", () => {
  const root = tree();
  const def = (request) => JSON.stringify({ schema: "hud.loop/1", title: "t", every: "20m", caps: { per_day: 1, concurrent: 1, attempts: 1 }, lanes: [], discover: ["true"], ...(request ? { request } : {}), act: { cmd: ["true"] }, done: { file: "x" } });
  fs.mkdirSync(path.join(root, "loops"));
  fs.writeFileSync(path.join(root, "loops/plain.json"), def(null));
  assert.match(call("review_request", { pr: "o/r#7" }, { root }).text, /no single loop takes requests/);
  fs.writeFileSync(path.join(root, "loops/reviews.json"), def(["node", "x.mjs", "--pr", "{ref}"]));
  const r = call("review_request", { pr: "o/r#7" }, { root });
  assert.equal(r.isError, false, r.text);
  assert.match(fs.readFileSync(path.join(root, "loops/reviews/requests.jsonl"), "utf8"), /"ref":"o\/r#7"/);
  assert.match(call("review_request", { pr: "o/r#7", loop: "plain" }, { root }).text, /does not take requests/);
});

test("review_request with a Slack source marks the request as a Slack ask, so it waits at a head someone else reviewed", () => {
  const root = tree();
  fs.mkdirSync(path.join(root, "loops"));
  fs.writeFileSync(path.join(root, "loops/reviews.json"), JSON.stringify({ schema: "hud.loop/1", title: "t", every: "20m", caps: { per_day: 1, concurrent: 1, attempts: 1 }, lanes: [], discover: ["true"], request: ["node", "x.mjs", "--pr", "{ref}"], act: { cmd: ["true"] }, done: { file: "x" } }));
  const r = call("review_request", { pr: "o/r#7", source: { kind: "slack", channel: "C0000000000", ts: "1765300000.000100" } }, { root });
  assert.equal(r.isError, false, r.text);
  const rows = fs.readFileSync(path.join(root, "loops/reviews/requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(rows.at(-1).slack, { channel: "C0000000000", ts: "1765300000.000100" });
  call("review_request", { pr: "o/r#8" }, { root });
  const hand = fs.readFileSync(path.join(root, "loops/reviews/requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
  assert.equal(hand.slack, undefined, "a request with no source is a hand request");
});

// ------------------------------------------------------------ stale server


const OLD = { sha: "1".repeat(40), mtime: 1 };
const NEW = { sha: "2".repeat(40), mtime: 2 };

test("staleness: same code says nothing; a moved checkout names both shas and /mcp", () => {
  assert.equal(staleness(OLD, { ...OLD }), null);
  assert.equal(staleness(OLD, NEW), "hud mcp started at 111111111111, checkout is at 222222222222; reconnect with /mcp");
  assert.match(staleness(OLD, { ...OLD, mtime: 5 }), /with hud modules changed since; reconnect with \/mcp/);
  const id = machineryIdentity();
  assert.ok(id.mtime > 0, "reads the hud modules' mtimes");
});

test("a current server runs review_post in place", () => {
  const run = stub();
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root: tree(), run, started: OLD, identity: () => ({ ...OLD }) });
  assert.deepEqual(run.calls.map((c) => path.basename(c.args[0])), ["post.mjs"]);
  assert.doesNotMatch(r.text, /reconnect/);
});

test("a stale server hands review_post to a fresh mcp.mjs --call and says it is stale", () => {
  const root = tree();
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts?.env });
    return { status: 0, out: `noise\nhud-mcp-call ${JSON.stringify({ text: "posted APPROVED: https://example.test/r/1", isError: false })}` };
  };
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root, run, started: OLD, identity: () => NEW });
  assert.equal(calls.length, 1, "nothing runs in the stale process");
  assert.equal(path.basename(calls[0].args[0]), "mcp.mjs");
  assert.deepEqual(calls[0].args.slice(1, 3), ["--call", "review_post"]);
  assert.deepEqual(JSON.parse(calls[0].args[3]), { pr: "o/r#7", head: SHA });
  assert.equal(calls[0].env.HUD_ROOT, root);
  assert.equal(r.isError, false);
  assert.match(r.text, /^posted APPROVED: https:\/\/example\.test\/r\/1\n\nhud mcp started at 111111111111, checkout is at 222222222222; reconnect with \/mcp$/);
});

test("--call runs the tool in that process and prints one marked line", async () => {
  const { spawnSync } = await import("node:child_process");
  const here = path.dirname(new URL(import.meta.url).pathname);
  const r = spawnSync(process.execPath, [path.join(here, "..", "mcp.mjs"), "--call", "review_preview", JSON.stringify({ pr: "bad" })], { encoding: "utf8", env: { ...process.env, HUD_ROOT: tree() } });
  const line = r.stdout.trim().split("\n").pop();
  assert.ok(line.startsWith("hud-mcp-call "));
  assert.deepEqual(JSON.parse(line.slice("hud-mcp-call ".length)), { text: "pr must look like owner/repo#N", isError: true });
});

// ------------------------------------------------------------ review_post alone
//
// review_post with no review_preview before it, against the real post.mjs
// send and a fake `gh` on PATH: every refusal preview would give, it gives.

function postFixture({ author = "someone", policy = "---\ndiscuss_only: [quiet*]\nown: stage\n---\n", payload = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-mcp-post-"));
  const run = path.join(root, "projects/p/prs/PR-7/raw");
  fs.mkdirSync(path.join(run, "work"), { recursive: true });
  fs.mkdirSync(path.join(run, "evidence/pr"), { recursive: true });
  fs.writeFileSync(path.join(run, "state.json"), JSON.stringify({ repo: "o/r", pr: 7, head: SHA, phase: "rendered", verdict: "APPROVE", viewer: "me", ended: "2026-01-02T00:00:00Z" }));
  fs.writeFileSync(path.join(run, "evidence/pr/context.json"), JSON.stringify({ pr: { author } }));
  fs.writeFileSync(path.join(run, "work/post.payload.json"), JSON.stringify({ repo: "o/r", pr: 7, head: SHA, author, own_pr: false, stage_only: false, event: "APPROVE", approved_over_failing: null, staged_at: "2026-01-02T00:00:00Z", since: "2026-01-01T00:00:00Z", viewer: "me", body: "TL;DR: fine.", comments: [], ...payload }));
  if (policy !== null) fs.writeFileSync(path.join(root, "review-policy.md"), policy);
  return root;
}

/** A fake gh on PATH that answers `pr view` with `live` and logs every call. */
function fakeGhPath(t, live) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "hud-mcp-gh-"));
  const log = path.join(bin, "calls.log");
  fs.writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "pr") { process.stdout.write(${JSON.stringify(JSON.stringify({ state: "OPEN", headRefOid: SHA, autoMergeRequest: null, reviews: [], statusCheckRollup: [], ...live }))}); process.exit(0); }
if (process.argv[2] === "api" && process.argv[3] === "graphql") { process.stdout.write(${JSON.stringify(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: live.threads ?? [] } } } } }))}); process.exit(0); }
process.stdout.write(JSON.stringify({ html_url: "https://example.test/r/1", state: "APPROVED" }));
`, { mode: 0o755 });
  const path0 = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${path0}`;
  t.after(() => { process.env.PATH = path0; });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
}

const posts = (calls) => calls().filter((l) => l.startsWith("api ") && !l.startsWith("api graphql")).length;

test("review_post alone refuses a discuss-only author (policy changed since staging)", (t) => {
  const calls = fakeGhPath(t, {});
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root: postFixture({ policy: "---\ndiscuss_only: [some*]\n---\n" }), listStores: () => [] });
  assert.equal(r.isError, true);
  assert.match(r.text, /someone is discuss-only in the policy/);
  assert.equal(posts(calls), 0);
});

test("review_post alone refuses a head that moved", (t) => {
  const calls = fakeGhPath(t, { headRefOid: "b".repeat(40) });
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root: postFixture(), listStores: () => [] });
  assert.equal(r.isError, true);
  assert.match(r.text, /head moved to b{40}/);
  assert.equal(posts(calls), 0);
});

test("review_post alone refuses new human activity since the review that the body does not name", (t) => {
  const calls = fakeGhPath(t, { reviews: [{ author: { login: "peer" }, submittedAt: "2026-01-01T12:00:00Z", state: "COMMENTED" }] });
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root: postFixture(), listStores: () => [] });
  assert.equal(r.isError, true);
  assert.match(r.text, /peer reviewed since the review, and the staged body does not name them/);
  assert.equal(posts(calls), 0);
});

test("review_post alone refuses an approval over a failing check with auto-merge on", (t) => {
  const calls = fakeGhPath(t, { autoMergeRequest: { enabledAt: "2026-01-02T00:00:00Z" }, statusCheckRollup: [{ __typename: "CheckRun", name: "ci / test", status: "COMPLETED", conclusion: "FAILURE" }] });
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root: postFixture(), listStores: () => [] });
  assert.equal(r.isError, true);
  assert.match(r.text, /failing now that the staged approval did not weigh \(ci \/ test\)/);
  assert.equal(posts(calls), 0);
});

test("review_post alone posts when every check holds", (t) => {
  const calls = fakeGhPath(t, {});
  const root = postFixture();
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root, listStores: () => [] });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /posted APPROVED: https:\/\/example\.test\/r\/1/);
  assert.equal(posts(calls), 1);
});

test("review_post alone refuses an approval over another reviewer's changes-requested it does not settle", (t) => {
  const calls = fakeGhPath(t, { reviews: [{ author: { login: "octo-reviewer" }, submittedAt: "2000-01-01T00:00:00Z", state: "CHANGES_REQUESTED", commit: { oid: "old" } }] });
  const r = call("review_post", { pr: "o/r#7", head: SHA }, { root: postFixture(), listStores: () => [] });
  assert.equal(r.isError, true);
  assert.match(r.text, /octo-reviewer's changes-requested stands; settle it in post\.md with `Settles @octo-reviewer: <why>`/);
  assert.equal(posts(calls), 0);
});

// review_preview through the real post.mjs stage: the recheck, freshness and
// postable are stubbed, stage runs as it would.
test("review_preview surfaces stage's refusal of an approval over an unsettled objection", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = postFixture();
  const run = path.join(root, "projects/p/prs/PR-7/raw");
  fs.rmSync(path.join(run, "work/post.payload.json"));
  fs.writeFileSync(path.join(run, "work/post.md"), "TL;DR: fine. octo-reviewer asked for a nil check.");
  fs.writeFileSync(path.join(run, "work/freshness.json"), JSON.stringify({ state: { value: "OPEN", open: true }, head: { then: SHA, now: SHA, moved: false }, verdict_cap: null }));
  fs.writeFileSync(path.join(run, "evidence/pr/context.json"), JSON.stringify({
    pr: { author: "someone" },
    reviews: { status: "ok", items: [{ kind: "review", author: "octo-reviewer", is_bot: false, state: "CHANGES_REQUESTED", at: "2026-01-01T00:00:00Z", commit: "old" }] },
    threads: { status: "ok", items: [] },
  }));
  const exec = (cmd, args, opts) => {
    if (path.basename(args[0] ?? "") !== "post.mjs") return { status: 0, out: `${path.basename(args[0] ?? cmd)} stubbed` };
    const r = spawnSync(cmd, args, { encoding: "utf8", env: opts?.env });
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
  };
  const r = call("review_preview", { pr: "o/r#7" }, { root, run: exec });
  assert.equal(r.isError, true);
  assert.match(r.text, /refused: octo-reviewer's changes-requested stands; settle it in post\.md with `Settles @octo-reviewer: <why>`, or post COMMENT\/REQUEST_CHANGES/);
});
