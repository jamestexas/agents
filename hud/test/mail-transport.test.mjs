// The fast mail path (remote/mail.mjs) against the fake GCS: one object up
// at send, a poller that lists only the mail addressed to this host, a failed
// upload that goes out on the next cycle, and an auth failure that is a
// status, not silence. Nothing here reaches Google.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBackend } from "../remote/backend.mjs";
import { classify, fastDir, fastDoneDir, mailPrefix, mailStatusRow, pollOnce, recordMailStatus, sendNow } from "../remote/mail.mjs";
import { push } from "../remote/sync.mjs";
import { done, inbox, send, sent } from "../mail.mjs";
import { fakeGcs } from "./fake-gcs.mjs";

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-mailx-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const gcsFor = (gcs, token = "tok") => openBackend("gs://bkt/team/hud", { endpoint: gcs.endpoint, token: async () => token, retries: 1 });
const NOW = new Date("2026-06-01T12:00:00Z");

test("send uploads exactly one object, under the name the next push uses, so that push sends nothing for it", async (t) => {
  const gcs = await fakeGcs(t);
  const backend = gcsFor(gcs);
  const root = tmp(t, "a");
  fs.writeFileSync(path.join(root, "note.md"), "x\n");
  const m = send({ root, host: "a", to: "b/agent", subject: "hello", body: "hi\n", now: NOW });
  const name = await sendNow({ root, backend, host: "a", rel: path.relative(root, m.path) });
  assert.equal(name, `hosts/a/mail/to-b/${m.id}.md`);
  assert.deepEqual(gcs.puts, [`team/hud/${name}`], "one upload, of the message alone");
  gcs.puts.length = 0;
  const r = await push({ root, backend, host: "a" });
  assert.equal(r.unchanged, 1, "the message is already there as written");
  assert.deepEqual(gcs.puts, ["team/hud/hosts/a/note.md"]);
});

test("the poller lists only hosts/<peer>/mail/to-<me>/, fetches only what is new, and drops what the sender no longer has", async (t) => {
  const gcs = await fakeGcs(t);
  const backend = gcsFor(gcs);
  const cache = tmp(t, "cache");
  const env = { HUD_REMOTE_CACHE: cache };
  const a = tmp(t, "a");
  const b = tmp(t, "b");
  const m1 = send({ root: a, host: "a", to: "b", subject: "one", body: "1\n", now: NOW });
  await sendNow({ root: a, backend, host: "a", rel: path.relative(a, m1.path) });
  // Mail a sends elsewhere, and a's other files, are never listed or fetched by b.
  await backend.put("hosts/a/mail/to-c/other.md", Buffer.from("not for b"));
  await backend.put("hosts/a/projects/p/CONTEXT.md", Buffer.from("tree"));
  const stores = [{ name: "a", host: "a" }];

  gcs.lists.length = 0;
  const r1 = await pollOnce({ root: b, backend, host: "b", stores, env });
  assert.equal(r1.status, "ok", r1.error);
  assert.equal(r1.fetched, 1);
  assert.deepEqual(gcs.lists, ["team/hud/hosts/a/mail/to-b/", "team/hud/hosts/a/mail/done/b/"], "b has no mail of its own, so it lists only a's mail to b and a's replies to b");
  const dir = fastDir("a", "b", env);
  assert.deepEqual(fs.readdirSync(dir), [`${m1.id}.md`]);

  // Waiting in b's inbox from the poller's copy alone, before any pull.
  const peers = [{ host: "a", path: path.join(cache, "a", "current"), fast: dir }];
  assert.deepEqual(inbox({ root: b, host: "b", peers }).map((x) => x.subject), ["one"]);

  const r2 = await pollOnce({ root: b, backend, host: "b", stores, env });
  assert.equal(r2.fetched, 0, "nothing new: nothing downloaded");

  await backend.del(`hosts/a/mail/to-b/${m1.id}.md`);
  const r3 = await pollOnce({ root: b, backend, host: "b", stores, env });
  assert.equal(r3.removed, 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a reply goes up the moment it is written, and the sender sees its mail done from the poller's copy, before any pull", async (t) => {
  const gcs = await fakeGcs(t);
  const backend = gcsFor(gcs);
  const cacheA = tmp(t, "cache-a");
  const cacheB = tmp(t, "cache-b");
  const a = tmp(t, "a");
  const b = tmp(t, "b");
  const m = send({ root: a, host: "a", to: "b", subject: "ping", body: "1\n", now: NOW });
  await sendNow({ root: a, backend, host: "a", rel: path.relative(a, m.path) });
  await pollOnce({ root: b, backend, host: "b", stores: [{ name: "a", host: "a" }], env: { HUD_REMOTE_CACHE: cacheB } });
  const bPeers = [{ host: "a", path: path.join(cacheB, "a", "current"), fast: fastDir("a", "b", { HUD_REMOTE_CACHE: cacheB }) }];
  const d = done({ root: b, host: "b", peers: bPeers, id: m.id, note: "pong", now: NOW });
  gcs.puts.length = 0;
  const name = await sendNow({ root: b, backend, host: "b", rel: path.relative(b, d.path) });
  assert.equal(name, `hosts/b/mail/done/a/${m.id}.md`, "the name the next push uses");
  assert.deepEqual(gcs.puts, [`team/hud/${name}`]);

  const envA = { HUD_REMOTE_CACHE: cacheA };
  const aPeers = [{ host: "b", path: path.join(cacheA, "b", "current"), fast: fastDir("b", "a", envA), fastDone: fastDoneDir("b", "a", envA) }];
  assert.equal(sent({ root: a, host: "a", peers: aPeers })[0].state, "waiting");
  const r = await pollOnce({ root: a, backend, host: "a", stores: [{ name: "b", host: "b" }], env: envA });
  assert.equal(r.status, "ok", r.error);
  assert.equal(r.peers.b.replies, 1);
  const [s] = sent({ root: a, host: "a", peers: aPeers });
  assert.equal(s.state, "done");
  assert.match(s.reply, /pong/);
});

test("a done mark whose upload failed goes out on the poller's next cycle", async (t) => {
  const gcs = await fakeGcs(t);
  const b = tmp(t, "b");
  fs.mkdirSync(path.join(b, "mail", "done", "a"), { recursive: true });
  fs.writeFileSync(path.join(b, "mail", "done", "a", "x.md"), "Done.\n");
  const r = await pollOnce({ root: b, backend: gcsFor(gcs), host: "b", stores: [], env: { HUD_REMOTE_CACHE: tmp(t, "c") } });
  assert.equal(r.sent, 1);
  assert.ok(gcs.objects.has("bkt/team/hud/hosts/b/mail/done/a/x.md"));
});

test("a send that failed goes out on the poller's next cycle", async (t) => {
  const gcs = await fakeGcs(t);
  const root = tmp(t, "a");
  const cache = tmp(t, "cache");
  const m = send({ root, host: "a", to: "b", subject: "later", body: "x\n", now: NOW });
  await assert.rejects(sendNow({ root, backend: gcsFor(gcs, "wrong"), host: "a", rel: path.relative(root, m.path) }), /401/);
  assert.equal(gcs.objects.size, 0);
  const r = await pollOnce({ root, backend: gcsFor(gcs), host: "a", stores: [], env: { HUD_REMOTE_CACHE: cache } });
  assert.equal(r.status, "ok", r.error);
  assert.equal(r.sent, 1);
  assert.ok(gcs.objects.has(`bkt/team/hud/hosts/a/mail/to-b/${m.id}.md`));
  const again = await pollOnce({ root, backend: gcsFor(gcs), host: "a", stores: [], env: { HUD_REMOTE_CACHE: cache } });
  assert.equal(again.sent, 0, "sent once, not every cycle");
});

test("an auth failure is the status auth-failed, recorded and shown as such, never as silence", async (t) => {
  const gcs = await fakeGcs(t, { token: "right" });
  const cache = tmp(t, "cache");
  const env = { HUD_REMOTE_CACHE: cache };
  const r = await pollOnce({ root: tmp(t, "b"), backend: gcsFor(gcs, "wrong"), host: "b", stores: [{ name: "a", host: "a" }], env, now: () => NOW });
  assert.equal(r.status, "auth-failed");
  assert.match(r.error, /401/);
  recordMailStatus(r, env);
  const row = mailStatusRow({ url: "gs://bkt", env, nowMs: NOW.getTime() });
  assert.equal(row.status, "auth-failed");
  assert.match(row.reason, /401/);
});

test("the status row: off with no remote, failed when the poller never ran or went quiet, ok when fresh", (t) => {
  const cache = tmp(t, "cache");
  const env = { HUD_REMOTE_CACHE: cache };
  assert.equal(mailStatusRow({ url: null, env }).status, "off");
  assert.match(mailStatusRow({ url: "gs://bkt", env }).reason, /never run/);
  recordMailStatus({ status: "ok", at: NOW.toISOString(), fetched: 2, removed: 0, sent: 1, error: null, peers: {} }, env);
  assert.equal(mailStatusRow({ url: "gs://bkt", env, nowMs: NOW.getTime() + 10_000 }).status, "ok");
  const stale = mailStatusRow({ url: "gs://bkt", env, nowMs: NOW.getTime() + 60 * 60_000 });
  assert.equal(stale.status, "failed");
  assert.match(stale.reason, /last ran 60m ago/);
});

test("classify: 401/403 and credential errors are auth-failed; the rest are failed", () => {
  assert.equal(classify(new Error("gcs GET gs://b: HTTP 403: forbidden")), "auth-failed");
  assert.equal(classify(new Error("no Google credentials found; tried adc")), "auth-failed");
  assert.equal(classify(new Error('[remote] auth = "metadata": HTTP 500')), "auth-failed");
  assert.equal(classify(new Error("gcs GET gs://b: HTTP 503, after 5 attempts")), "failed");
  assert.equal(classify(new Error("fetch failed (ECONNRESET)")), "failed");
});

test("mailPrefix refuses a host name that is not one path segment", () => {
  assert.equal(mailPrefix("a", "b"), "hosts/a/mail/to-b/");
  assert.throws(() => mailPrefix("a", "../b"));
});
