// A GitHub rate-limit refusal is named (which limit, until when) and waited
// out: the discoverer records until-when, and the loop's passes skip discover
// until then instead of asking GitHub again every tick.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { GhError, MAX_WAIT_S, SECONDARY_WAIT_S, ghMessage, graphql, main, rateLimitOf, splitInclude, splitPages } from "../loops/github-prs.mjs";
import { tick } from "../loop/tick.mjs";
import { statusText } from "../loop/report.mjs";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const RESET = Date.parse("2026-06-01T12:40:00Z") / 1000;

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hud-ratelimit-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

/** What the loop's events showed: gh printed one line and no headers. */
const bare = (text = "API rate limit already exceeded for user ID 12345.") => new GhError({ args: ["api", "graphql"], status: null, headers: {}, body: "", stderr: `gh: ${text}` });

const quiet = async (fn) => {
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    return await fn();
  } finally {
    process.stdout.write = write;
  }
};

// ------------------------------------------------------------ reading gh -i

test("splitInclude reads gh --include's status line and headers, lowercased, and the body", () => {
  const out = "HTTP/2.0 403 Forbidden\nContent-Type: application/json\r\nRetry-After: 60\r\nX-Ratelimit-Remaining: 4038\r\nX-Ratelimit-Resource: graphql\r\n\r\n{\"message\":\"You have exceeded a secondary rate limit.\"}";
  const r = splitInclude(out);
  assert.equal(r.status, 403);
  assert.equal(r.headers["retry-after"], "60");
  assert.equal(r.headers["x-ratelimit-resource"], "graphql");
  assert.equal(r.body, "{\"message\":\"You have exceeded a secondary rate limit.\"}");
  assert.deepEqual(splitInclude("{\"data\":{}}"), { status: null, headers: {}, body: "{\"data\":{}}" }, "output without headers is all body");
});

test("splitPages reads --paginate --include: each page's headers, then its --jq lines", () => {
  // The shape gh 2.x prints: status line ends \n, headers \r\n, a blank line between pages.
  const page = (n, lines) => `HTTP/2.0 200 OK\nLink: <https://api.github.com/x?page=${n}>; rel="next"\r\nX-Ratelimit-Resource: core\r\nX-Ratelimit-Remaining: ${4900 - n}\r\n\r\n${lines.join("\n")}\n`;
  const pages = splitPages(`${page(1, ["octo-cat", "sam"])}\n${page(2, ["pat"])}`);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.flatMap((p) => p.body.split("\n").filter(Boolean)), ["octo-cat", "sam", "pat"]);
  assert.equal(pages.at(-1).headers["x-ratelimit-remaining"], "4898");
});

test("ghMessage says gh: once, never gh: gh:", () => {
  assert.equal(ghMessage("gh: API rate limit exceeded for user ID 1.\n"), "gh: API rate limit exceeded for user ID 1.");
  assert.equal(ghMessage("warning\ngh: Not Found (HTTP 404)"), "gh: Not Found (HTTP 404)");
  assert.equal(ghMessage("", "spawn gh ENOENT"), "gh: spawn gh ENOENT");
});

// -------------------------------------------------------------- naming it

test("rateLimitOf: remaining 0 in the headers is the primary limit of that resource, until its reset", () => {
  const l = rateLimitOf({ status: 200, headers: { "x-ratelimit-resource": "graphql", "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(RESET) }, body: "{\"errors\":[{\"type\":\"RATE_LIMITED\",\"message\":\"API rate limit exceeded for user ID 1.\"}]}", stderr: "gh: API rate limit exceeded for user ID 1." }, NOW);
  assert.equal(l.kind, "primary");
  assert.equal(l.resource, "graphql");
  assert.equal(l.until, RESET * 1000);
});

test("rateLimitOf: retry-after, a 429, or 'secondary rate limit' is the secondary limit; retry-after sets until", () => {
  const ra = rateLimitOf({ status: 403, headers: { "retry-after": "90", "x-ratelimit-remaining": "4038", "x-ratelimit-resource": "graphql" }, body: "", stderr: "gh: HTTP 403" }, NOW);
  assert.equal(ra.kind, "secondary");
  assert.equal(ra.until, NOW + 90_000);
  assert.equal(rateLimitOf({ status: 429, headers: {}, body: "", stderr: "gh: HTTP 429" }, NOW).kind, "secondary");
  const text = rateLimitOf({ status: 403, headers: {}, body: "{\"message\":\"You have exceeded a secondary rate limit.\"}", stderr: "gh: You have exceeded a secondary rate limit. (HTTP 403)" }, NOW);
  assert.equal(text.kind, "secondary");
  assert.equal(text.until, null, "no header: the caller picks the wait");
});

test("rateLimitOf: 'already exceeded' with points left in the headers is a short-term limit, not the hourly one", () => {
  const l = rateLimitOf({ status: 200, headers: { "x-ratelimit-resource": "graphql", "x-ratelimit-remaining": "4038", "x-ratelimit-limit": "5000" }, body: "", stderr: "gh: API rate limit already exceeded for user ID 1." }, NOW);
  assert.equal(l.kind, "secondary");
  assert.equal(l.remaining, 4038);
});

test("rateLimitOf: no headers and only gh's one line is a rate limit not yet named; anything else is none", () => {
  assert.equal(rateLimitOf(bare().response, NOW).kind, null);
  assert.equal(rateLimitOf({ status: 404, headers: {}, body: "", stderr: "gh: Not Found (HTTP 404)" }, NOW), null);
  assert.equal(rateLimitOf({ status: 502, headers: { "x-ratelimit-remaining": "0" }, body: "", stderr: "gh: HTTP 502" }, NOW), null, "remaining 0 alone on another failure is not the refusal");
});

// ------------------------------------------------------- the discoverer waits

test("a bare 'already exceeded' with GraphQL points left (asked of /rate_limit) is named secondary, and the wait is recorded", async (t) => {
  const file = path.join(tmp(t), "discover-wait.json");
  const deps = { search: async () => { throw bare(); }, members: async () => [], quota: async () => ({ remaining: 4038, limit: 5000, reset: RESET }), waitFile: file, now: () => NOW };
  await assert.rejects(main(["--query", "q"], deps), (e) => {
    assert.match(e.message, /secondary/);
    assert.match(e.message, /graphql 4038 of 5000 left/);
    assert.match(e.message, /waiting 60s, until 12:01 UTC/);
    assert.match(e.message, /API rate limit already exceeded/);
    assert.doesNotMatch(e.message, /gh: gh:/);
    assert.doesNotMatch(e.message, /\n/, "one line");
    return true;
  });
  const w = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(w.until, new Date(NOW + SECONDARY_WAIT_S * 1000).toISOString());
  assert.equal(w.wait_s, 60);
  assert.equal(w.kind, "secondary");
  assert.match(w.reason, /secondary/);
});

test("a repeat doubles the secondary wait, up to the ceiling; a pass that gets through clears it", async (t) => {
  const file = path.join(tmp(t), "discover-wait.json");
  let fail = true;
  const deps = () => ({ search: async () => { if (fail) throw bare(); return { viewer: { login: "me" }, search: { nodes: [] } }; }, members: async () => [], quota: async () => ({ remaining: 4038, limit: 5000, reset: RESET }), waitFile: file, now: () => NOW });
  const waits = [];
  for (let i = 0; i < 6; i++) {
    await assert.rejects(main(["--query", "q"], deps()));
    waits.push(JSON.parse(fs.readFileSync(file, "utf8")).wait_s);
  }
  assert.deepEqual(waits, [60, 120, 240, 480, 900, 900]);
  assert.equal(MAX_WAIT_S, 900);
  fail = false;
  await quiet(() => main(["--query", "q"], deps()));
  assert.ok(!fs.existsSync(file), "cleared");
  fail = true;
  await assert.rejects(main(["--query", "q"], deps()));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).wait_s, 60, "back to the start");
});

test("a bare refusal when /rate_limit shows GraphQL at 0 is the primary limit, waited out to its reset", async (t) => {
  const file = path.join(tmp(t), "discover-wait.json");
  // The reserve check sees the same 0, so turn it off to reach the search.
  const deps = { search: async () => { throw bare("API rate limit exceeded for user ID 12345."); }, members: async () => [], quota: async () => ({ remaining: 0, limit: 5000, reset: RESET }), waitFile: file, now: () => NOW };
  await assert.rejects(main(["--query", "q", "--graphql-reserve", "0"], deps), /primary GraphQL limit: 0 of 5000 left; waiting until 12:40 UTC/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).until, new Date(RESET * 1000).toISOString());
});

test("retry-after from gh's headers is used as given, and a team-members refusal is named the same way", async (t) => {
  const file = path.join(tmp(t), "discover-wait.json");
  const refused = new GhError({ args: ["api", "orgs/o/teams/t/members"], status: 403, headers: { "retry-after": "120", "x-ratelimit-resource": "core", "x-ratelimit-remaining": "4755", "x-ratelimit-limit": "5000" }, body: "", stderr: "gh: You have exceeded a secondary rate limit. (HTTP 403)" });
  const deps = { search: async () => ({ viewer: { login: "me" }, search: { nodes: [] } }), members: async () => { throw refused; }, quota: async () => null, waitFile: file, now: () => NOW };
  await assert.rejects(main(["--query", "q", "--group", "o/t"], deps), /secondary limit \(core 4755 of 5000 left\); waiting 120s, until 12:02 UTC/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).until, new Date(NOW + 120_000).toISOString());
});

test("a failure that is no rate limit records no wait and passes gh's message through", async (t) => {
  const file = path.join(tmp(t), "discover-wait.json");
  const deps = { search: async () => { throw new GhError({ args: [], status: 404, headers: {}, body: "", stderr: "gh: Not Found (HTTP 404)" }); }, members: async () => [], quota: async () => null, waitFile: file, now: () => NOW };
  await assert.rejects(main(["--query", "q"], deps), { message: "gh: Not Found (HTTP 404)" });
  assert.ok(!fs.existsSync(file));
});

// ------------------------------------------------------------- the loop waits

const RAW = {
  schema: "hud.loop/1",
  title: "example",
  every: "5m",
  caps: { per_day: 3, concurrent: 2, attempts: 2 },
  lanes: [],
  discover: ["true"],
  act: { cmd: ["node", "-e", "0", "{id}"], timeout: "5m" },
  done: { file: "out/{number}.json", equals: { gen: "{generation}" } },
};

function loopTree(t, over = {}) {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, "loops", "example"), { recursive: true });
  fs.writeFileSync(path.join(root, "loops/example.json"), JSON.stringify({ ...RAW, ...over }));
  return root;
}

const waitAt = (root, until, reason = "GitHub refused gh api graphql: secondary limit (graphql 4038 of 5000 left)") =>
  fs.writeFileSync(path.join(root, "loops/example/discover-wait.json"), JSON.stringify({ until: new Date(until).toISOString(), reason, kind: "secondary", wait_s: 60 }));

test("while a discover wait stands, a pass skips discover and says why in one line; status shows it", async (t) => {
  const root = loopTree(t);
  const now = new Date(NOW);
  waitAt(root, NOW + 10 * 60_000);
  let asked = 0;
  await assert.rejects(tick(root, "example", { now, discover: async () => (asked++, []) }), /^Error: discover waits until 12:10 UTC \(10m\): GitHub refused gh api graphql: secondary limit/);
  assert.equal(asked, 0, "GitHub was not asked");
  assert.match(statusText(root, "example", null, now), /discover waits until 12:10 UTC \(10m\): GitHub refused gh api graphql: secondary limit/);
  // Once it has passed, the next pass discovers again, and status drops it.
  const later = new Date(NOW + 11 * 60_000);
  await tick(root, "example", { now: later, discover: async () => (asked++, []) });
  assert.equal(asked, 1);
  assert.doesNotMatch(statusText(root, "example", null, later), /discover waits/);
});

test("an unreadable wait file never stops a pass", async (t) => {
  const root = loopTree(t);
  fs.writeFileSync(path.join(root, "loops/example/discover-wait.json"), "{not json");
  let asked = 0;
  await tick(root, "example", { now: new Date(NOW), discover: async () => (asked++, []) });
  assert.equal(asked, 1);
  fs.writeFileSync(path.join(root, "loops/example/discover-wait.json"), JSON.stringify({ until: "soon" }));
  await tick(root, "example", { now: new Date(NOW), discover: async () => (asked++, []) });
  assert.equal(asked, 2);
});

test("the loop tells its discover command where the wait file is", async (t) => {
  const root = loopTree(t, { discover: ["node", "-e", "console.log(JSON.stringify([{id: process.env.HUD_LOOP_WAIT_FILE, generation: 'g'}]))"] });
  const p = await tick(root, "example", { dryRun: true, now: new Date(NOW) });
  assert.deepEqual(p.skipped.concat(p.dispatch.map((d) => d.item)).map((x) => x.id), [path.join(root, "loops", "example", "discover-wait.json")]);
});

// ------------------------------------------------- where the budget is read

test("graphqlQuota asks GraphQL's own rateLimit, not /rate_limit, which can report points GraphQL no longer has", async () => {
  const { graphqlQuota, RATE_LIMIT_QUERY } = await import("../loops/github-prs.mjs");
  let asked = null;
  const q = await graphqlQuota(async (args) => {
    asked = args;
    return JSON.stringify({ limit: 5000, remaining: 0, resetAt: "2026-01-01T12:27:38Z" });
  });
  assert.deepEqual(asked.slice(0, 2), ["api", "graphql"]);
  assert.ok(asked.includes(`query=${RATE_LIMIT_QUERY}`));
  assert.ok(!asked.includes("rate_limit"));
  assert.deepEqual(q, { remaining: 0, limit: 5000, reset: Date.parse("2026-01-01T12:27:38Z") / 1000 });
});

test("quotaFromRateLimit: anything but a rateLimit answer is no answer", async () => {
  const { quotaFromRateLimit } = await import("../loops/github-prs.mjs");
  assert.equal(quotaFromRateLimit(null), null);
  assert.equal(quotaFromRateLimit({ limit: 5000 }), null);
  assert.deepEqual(quotaFromRateLimit({ remaining: 12 }), { remaining: 12, limit: null, reset: null });
});

test("an exhausted GraphQL budget is the primary limit, waited out to GraphQL's reset", async (t) => {
  const { checkQuota } = await import("../loops/github-prs.mjs");
  const reset = Math.floor(Date.parse("2026-01-01T12:27:38Z") / 1000);
  await assert.rejects(checkQuota(500, async () => ({ remaining: 0, limit: 5000, reset })), /0 of 5000 left until 12:27 UTC/);
});

// ----------------------------------------- two budgets: a 0 holds until its reset

test("lowestQuota: a 0 seen earlier holds until its own reset, whatever a later reading says", async (t) => {
  const { lowestQuota } = await import("../loops/github-prs.mjs");
  const file = path.join(tmp(t), "graphql-quota.json");
  const SOON = Date.parse("2026-06-01T12:27:00Z") / 1000;
  await lowestQuota(async () => ({ remaining: 0, limit: 5000, reset: SOON }), { file, now: NOW });
  const later = await lowestQuota(async () => ({ remaining: 4011, limit: 5000, reset: RESET }), { file, now: NOW + 60_000 });
  assert.deepEqual([later.remaining, later.reset], [0, SOON]);
  const after = await lowestQuota(async () => ({ remaining: 4011, limit: 5000, reset: RESET }), { file, now: SOON * 1000 + 1 });
  assert.equal(after.remaining, 4011, "past its reset, the 0 no longer counts");
});

test("lowestQuota: several reads take the lowest; failed reads add nothing; none at all is null", async () => {
  const { lowestQuota } = await import("../loops/github-prs.mjs");
  const answers = [{ remaining: 4011, reset: RESET }, new Error("gh"), { remaining: 0, reset: RESET - 600 }];
  const q = await lowestQuota(async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; }, { now: NOW, reads: 3 });
  assert.equal(q.remaining, 0);
  assert.equal(await lowestQuota(async () => { throw new Error("gh"); }, { now: NOW, reads: 2 }), null);
});

test("a bare refusal while rateLimit flips between budgets is named primary, waited out to the 0 budget's reset", async (t) => {
  const file = path.join(tmp(t), "discover-wait.json");
  const ZERO_RESET = Date.parse("2026-06-01T12:27:00Z") / 1000;
  // The reserve check reads the fuller budget; the refusal's reads meet the empty one.
  const answers = [{ remaining: 4011, limit: 5000, reset: RESET }, { remaining: 4011, limit: 5000, reset: RESET }, { remaining: 0, limit: 5000, reset: ZERO_RESET }];
  const deps = { search: async () => { throw bare(); }, members: async () => [], quota: async () => answers.shift() ?? { remaining: 4011, limit: 5000, reset: RESET }, waitFile: file, now: () => NOW };
  await assert.rejects(main(["--query", "q"], deps), /primary GraphQL limit: 0 of 5000 left; waiting until 12:27 UTC/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).until, new Date(ZERO_RESET * 1000).toISOString());
});

test("the reserve guard acts on a 0 kept from an earlier pass, though the latest reading shows plenty", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "discover-wait.json");
  const ZERO_RESET = Date.parse("2026-06-01T12:27:00Z") / 1000;
  fs.writeFileSync(path.join(dir, "graphql-quota.json"), JSON.stringify([{ remaining: 0, limit: 5000, reset: ZERO_RESET }]));
  const deps = { search: async () => ({ viewer: { login: "me" }, search: { nodes: [] } }), members: async () => [], quota: async () => ({ remaining: 4011, limit: 5000, reset: RESET }), waitFile: file, now: () => NOW };
  await assert.rejects(main(["--query", "q"], deps), /GitHub GraphQL budget low: 0 of 5000 left until 12:27 UTC/);
});

// ------------------------------------------------- a truncated GraphQL answer

test("graphql retries an answer that is not JSON (gh's truncated or empty body), and names it when it gives up", async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  const answers = [{ status: 200, headers: {}, body: "" }, { status: 200, headers: {}, body: '{"data":{"viewer":{"lo' }, { status: 200, headers: {}, body: '{"data":{"viewer":{"login":"octo-cat"}}}' }];
  const calls = [];
  const call = async (args) => { calls.push(args); return answers[calls.length - 1]; };
  assert.deepEqual(await graphql(["api", "graphql"], { call, sleep }), { viewer: { login: "octo-cat" } });
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [3000, 6000]);

  const never = async () => ({ status: 502, headers: {}, body: "<html>bad gateway" });
  await assert.rejects(graphql(["api", "graphql"], { call: never, sleep }), (e) => {
    assert.ok(e instanceof GhError);
    assert.equal(e.message, "gh: GraphQL answered HTTP 502 with 17 bytes that are not JSON");
    return true;
  });

  // A real error is not retried: gh's own message passes through at once.
  let n = 0;
  const notFound = async () => { n += 1; throw new GhError({ args: [], status: 404, headers: {}, body: "", stderr: "gh: Not Found (HTTP 404)" }); };
  await assert.rejects(graphql(["api", "graphql"], { call: notFound, sleep }), { message: "gh: Not Found (HTTP 404)" });
  assert.equal(n, 1);
});
