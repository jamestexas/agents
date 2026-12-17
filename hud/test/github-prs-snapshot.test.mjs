// The discoverer keeps a snapshot of its last pass beside the loop's state
// (loops/<name>/prs-snapshot.json) and, between full sweeps, re-reads only
// the pull requests that moved. Every GitHub call is a stub here; each tree is
// a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FULL_EVERY_MS, SNAPSHOT_FILE, SNAPSHOT_SCHEMA, main, parseArgs } from "../loops/github-prs.mjs";

const T0 = Date.parse("2026-06-01T12:00:00Z");
const MIN = 60_000;

const pr = (n, over = {}) => ({
  id: `PR_${n}`,
  url: `https://github.com/o/r/pull/${n}`,
  number: n,
  title: `change ${n}`,
  body: "",
  state: "OPEN",
  isDraft: false,
  createdAt: "2026-05-01T00:00:00Z",
  updatedAt: "2026-05-30T00:00:00Z",
  additions: 10,
  deletions: 2,
  headRefOid: `h${n}`,
  headRefName: `b${n}`,
  author: { login: "pat", __typename: "User" },
  repository: { nameWithOwner: "o/r" },
  files: { nodes: [{ path: "a.go" }] },
  commits: { nodes: [{ commit: { committedDate: "2026-05-30T00:00:00Z", statusCheckRollup: { state: "SUCCESS" } } }] },
  reviewRequests: { nodes: [] },
  reviews: { nodes: [] },
  comments: { nodes: [] },
  reviewThreads: { nodes: [] },
  ...over,
});

const dir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hud-prs-snapshot-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

/** Stubs for every GitHub call, recording what was asked. */
function gh(world) {
  const calls = { search: [], probe: [], reread: [], checks: [], checksMany: [], members: 0 };
  return {
    calls,
    deps: {
      search: async (q, o) => {
        calls.search.push({ q: q.q, since: o?.since ?? null, ci: Boolean(o?.ci) });
        const since = o?.since ? Date.parse(o.since) : null;
        const nodes = world.open().filter((p) => since === null || Date.parse(p.updatedAt) >= since);
        return { viewer: { login: "me" }, search: { nodes } };
      },
      probe: async (refs) => {
        calls.probe.push([...refs]);
        const prs = {};
        for (const ref of refs) {
          const p = world.all().find((x) => `${x.repository.nameWithOwner}#${x.number}` === ref);
          prs[ref] = p ? { state: p.state, updatedAt: p.updatedAt, headRefOid: p.headRefOid, rollup: p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null } : null;
        }
        return { viewer: { login: "me" }, prs };
      },
      reread: async (refs) => {
        calls.reread.push([...refs]);
        return Object.fromEntries(refs.map((ref) => [ref, world.all().find((x) => `${x.repository.nameWithOwner}#${x.number}` === ref) ?? null]));
      },
      checksMany: async (refs) => {
        calls.checksMany.push([...refs]);
        return Object.fromEntries(refs.map((ref) => [ref, world.contexts?.(ref) ?? []]));
      },
      checks: async (item) => {
        calls.checks.push(item.id);
        return world.contexts?.(item.id) ?? [];
      },
      members: async () => (calls.members++, ["pat"]),
      quota: async () => null,
    },
  };
}

const worldOf = (prs) => {
  const w = { prs, all: () => w.prs, open: () => w.prs.filter((p) => p.state === "OPEN") };
  return w;
};

async function pass(argv, deps, at) {
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (x) => (out.push(x), true);
  try {
    await main(argv, { ...deps, now: () => at });
  } finally {
    process.stdout.write = write;
  }
  return JSON.parse(out.join(""));
}

const snapshotOf = (d) => JSON.parse(fs.readFileSync(path.join(d, SNAPSHOT_FILE), "utf8"));

test("a pass writes the snapshot beside the wait file: every PR keyed by ref, with its updatedAt and the fields discovery reads", async (t) => {
  const d = dir(t);
  const w = worldOf([pr(1), pr(2)]);
  const { deps } = gh(w);
  const items = await pass(["--query", "is:open is:pr"], { ...deps, waitFile: path.join(d, "discover-wait.json") }, T0);
  assert.equal(items.length, 2);
  const s = snapshotOf(d);
  assert.equal(s.schema, SNAPSHOT_SCHEMA);
  assert.equal(s.at, new Date(T0).toISOString());
  assert.equal(s.full_at, new Date(T0).toISOString());
  assert.equal(s.viewer, "me");
  assert.deepEqual(Object.keys(s.prs).sort(), ["o/r#1", "o/r#2"]);
  assert.equal(s.prs["o/r#1"].updatedAt, "2026-05-30T00:00:00Z");
  assert.equal(s.prs["o/r#1"].node.headRefOid, "h1");
  assert.deepEqual(s.last_pass, { mode: "full", reread: 2, reused: 0, requests: s.last_pass.requests, points: s.last_pass.points, at: s.at });
});

test("between full sweeps a pass re-reads only what moved, and emits the same items as a full read of the same state", async (t) => {
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  const w = worldOf([pr(1), pr(2), pr(3)]);
  const first = gh(w);
  const full = await pass(["--query", "is:open is:pr"], { ...first.deps, waitFile }, T0);

  // Nothing moved: the second pass reads nothing per PR.
  const second = gh(w);
  const same = await pass(["--query", "is:open is:pr"], { ...second.deps, waitFile }, T0 + 5 * MIN);
  assert.deepEqual(same, full, "identical items for the same PR state");
  assert.equal(second.calls.search.length, 1);
  assert.equal(second.calls.search[0].since, new Date(T0 - 2 * MIN).toISOString(), "updated since the last pass, less the overlap");
  assert.deepEqual(second.calls.probe, [["o/r#1", "o/r#2", "o/r#3"]]);
  assert.deepEqual(second.calls.reread, [], "nothing moved, nothing re-read");
  assert.equal(snapshotOf(d).last_pass.mode, "incremental");
  assert.equal(snapshotOf(d).last_pass.reread, 0);
  assert.equal(snapshotOf(d).last_pass.reused, 3);

  // #2 got a review from you: its updatedAt moved, so it alone is re-read.
  w.prs[1] = pr(2, { updatedAt: "2026-06-01T12:06:00Z", reviews: { nodes: [{ author: { login: "me", __typename: "User" }, state: "COMMENTED", submittedAt: "2026-06-01T12:06:00Z", commit: { oid: "h2" } }] } });
  // ... and it no longer matches the search (say, review-requested:@me): only the probe sees it.
  w.open = () => w.prs.filter((p) => p.state === "OPEN" && p.number !== 2);
  const third = gh(w);
  const moved = await pass(["--query", "is:open is:pr"], { ...third.deps, waitFile }, T0 + 10 * MIN);
  assert.deepEqual(third.calls.reread, [["o/r#2"]]);
  assert.equal(moved.find((i) => i.id === "o/r#2").skip, "you reviewed this head", "read fresh, not from the snapshot");
  assert.deepEqual(snapshotOf(d).last_pass.reread, 1);
});

test("a PR new to the search is read from the incremental search itself, not re-read", async (t) => {
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  const w = worldOf([pr(1)]);
  await pass(["--query", "q"], { ...gh(w).deps, waitFile }, T0);
  w.prs.push(pr(4, { updatedAt: "2026-06-01T12:03:00Z" }));
  const g = gh(w);
  const items = await pass(["--query", "q"], { ...g.deps, waitFile }, T0 + 5 * MIN);
  assert.deepEqual(items.map((i) => i.id).sort(), ["o/r#1", "o/r#4"]);
  assert.deepEqual(g.calls.reread, []);
});

test("a PR merged or closed since is dropped from the items and remembered as closed in the snapshot", async (t) => {
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  const w = worldOf([pr(1), pr(2)]);
  await pass(["--query", "q"], { ...gh(w).deps, waitFile }, T0);
  w.prs[0] = pr(1, { state: "MERGED", updatedAt: "2026-06-01T12:02:00Z" });
  const items = await pass(["--query", "q"], { ...gh(w).deps, waitFile }, T0 + 5 * MIN);
  assert.deepEqual(items.map((i) => i.id), ["o/r#2"]);
  const s = snapshotOf(d);
  assert.equal(s.prs["o/r#1"], undefined);
  assert.equal(s.closed["o/r#1"].state, "MERGED");
});

test("a full sweep runs on its own cadence (default hourly, --full-every sets it) and reads every page again", async (t) => {
  assert.equal(FULL_EVERY_MS, 60 * MIN);
  assert.equal(parseArgs(["--query", "q", "--full-every", "30m"]).opts.fullEveryMs, 30 * MIN);
  assert.throws(() => parseArgs(["--query", "q", "--full-every", "soon"]), /--full-every/);
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  const w = worldOf([pr(1)]);
  await pass(["--query", "q"], { ...gh(w).deps, waitFile }, T0);
  const g = gh(w);
  await pass(["--query", "q"], { ...g.deps, waitFile }, T0 + 61 * MIN);
  assert.equal(g.calls.search[0].since, null, "a full sweep");
  assert.equal(snapshotOf(d).last_pass.mode, "full");
  assert.equal(snapshotOf(d).full_at, new Date(T0 + 61 * MIN).toISOString());
  const h = gh(w);
  await pass(["--query", "q", "--full-every", "30m"], { ...h.deps, waitFile }, T0 + 95 * MIN);
  assert.equal(h.calls.search[0].since, null, "30m since the last sweep");
});

test("a broken, missing or foreign snapshot means a full sweep, never a crash", async (t) => {
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  const w = worldOf([pr(1)]);
  for (const body of ["{not json", JSON.stringify({ schema: "other" }), JSON.stringify({ schema: SNAPSHOT_SCHEMA, at: "nonsense", prs: 7 }), JSON.stringify([1, 2])]) {
    fs.writeFileSync(path.join(d, SNAPSHOT_FILE), body);
    const g = gh(w);
    const items = await pass(["--query", "q"], { ...g.deps, waitFile }, T0);
    assert.equal(items.length, 1);
    assert.equal(g.calls.search[0].since, null, `full sweep after ${body.slice(0, 20)}`);
  }
  // Other queries than the snapshot's: a full sweep, not a mix of two searches.
  const g = gh(w);
  await pass(["--query", "other"], { ...g.deps, waitFile }, T0 + 5 * MIN);
  assert.equal(g.calls.search[0].since, null);
});

test("team members are read on a full sweep and reused from the snapshot between sweeps", async (t) => {
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  const w = worldOf([pr(1)]);
  const a = gh(w);
  const one = await pass(["--query", "q", "--group", "org/team"], { ...a.deps, waitFile }, T0);
  const b = gh(w);
  const two = await pass(["--query", "q", "--group", "org/team"], { ...b.deps, waitFile }, T0 + 5 * MIN);
  assert.equal(a.calls.members, 1);
  assert.equal(b.calls.members, 0);
  assert.deepEqual(two, one);
});

test("--ci reads each head's checks from the batch, never one call per pull request", async (t) => {
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  const red = { nodes: [{ commit: { committedDate: "2026-05-30T00:00:00Z", statusCheckRollup: { state: "FAILURE", contexts: { nodes: [{ __typename: "CheckRun", name: "go-test", status: "COMPLETED", conclusion: "FAILURE" }] } } } }] };
  const w = worldOf([pr(1, { commits: red }), pr(2)]);
  w.contexts = () => [{ __typename: "CheckRun", name: "go-test", status: "COMPLETED", conclusion: "FAILURE" }];
  const a = gh(w);
  const items = await pass(["--query", "q", "--ci"], { ...a.deps, waitFile }, T0);
  assert.match(items.find((i) => i.id === "o/r#1").hold, /checks failing: go-test/);
  assert.deepEqual(a.calls.checks, [], "the contexts came with the search");
  assert.equal(a.calls.search[0].ci, true);
  // Between sweeps, a red head's checks can change without its updatedAt
  // moving: they are asked again, every red head in one batch.
  const b = gh(w);
  const again = await pass(["--query", "q", "--ci"], { ...b.deps, waitFile }, T0 + 5 * MIN);
  assert.deepEqual(again, items);
  assert.deepEqual(b.calls.checksMany, [["o/r#1"]]);
  assert.deepEqual(b.calls.checks, []);
});

test("an injected search with no probe keeps the old pattern: a full read every pass", async (t) => {
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  const w = worldOf([pr(1)]);
  const { deps, calls } = gh(w);
  const { probe, reread, checksMany, ...rest } = deps;
  await pass(["--query", "q"], { ...rest, waitFile }, T0);
  await pass(["--query", "q"], { ...rest, waitFile }, T0 + 5 * MIN);
  assert.deepEqual(calls.search.map((s) => s.since), [null, null]);
});

test("a held item in the loop's state that left the search is still probed, so its merge is seen", async (t) => {
  const d = dir(t);
  const waitFile = path.join(d, "discover-wait.json");
  fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ items: { "o/r#7": { status: "held", awaiting: "rendered", hold_kind: "you" }, "o/r#1": { status: "queued" } } }));
  const w = worldOf([pr(1), pr(7, { state: "MERGED" })]);
  const g = gh(w);
  await pass(["--query", "q"], { ...g.deps, waitFile }, T0);
  assert.ok(g.calls.probe.flat().includes("o/r#7"));
  assert.equal(snapshotOf(d).closed["o/r#7"].state, "MERGED");
});
