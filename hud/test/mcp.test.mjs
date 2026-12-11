// hud mcp: the review_preview and review_post tools. The scripts they run are
// stubbed; the HUD tree is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { call, findRun, handle, TOOLS } from "../mcp.mjs";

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
