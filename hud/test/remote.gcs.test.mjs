// The gs:// backend against an in-process fake of the GCS JSON API, and the
// token source against injected fetch/exec. Nothing here reaches Google.
//
// The fake implements only what the backend calls (list with paging, media
// download, media upload, delete), checks the bearer token on every request,
// and reports md5Hash the way GCS does, so the same push/pull the file://
// tests run is exercised end to end over HTTP.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { md5, openBackend } from "../remote/backend.mjs";
import { tokenSource } from "../remote/auth.mjs";
import { pull, push } from "../remote/sync.mjs";

async function fakeGcs(t, { token = "tok", pageSize = 2 } = {}) {
  const objects = new Map(); // `${bucket}/${name}` -> Buffer
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url, "http://x");
    seen.push(`${req.method} ${u.pathname}`);
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { code: 401, message: "Invalid Credentials" } }));
    }
    let m;
    if (req.method === "GET" && (m = u.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o$/))) {
      const prefix = u.searchParams.get("prefix") || "";
      const names = [...objects.keys()]
        .filter((k) => k.startsWith(`${m[1]}/`))
        .map((k) => k.slice(m[1].length + 1))
        .filter((n) => n.startsWith(prefix))
        .sort();
      const start = Number(u.searchParams.get("pageToken") || 0);
      const page = names.slice(start, start + pageSize);
      const out = {
        items: page.map((n) => {
          const b = objects.get(`${m[1]}/${n}`);
          return { name: n, size: String(b.length), md5Hash: md5(b) };
        }),
      };
      if (start + pageSize < names.length) out.nextPageToken = String(start + pageSize);
      if (!out.items.length) delete out.items;
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(out));
    }
    if (req.method === "GET" && (m = u.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/)) && u.searchParams.get("alt") === "media") {
      const b = objects.get(`${m[1]}/${decodeURIComponent(m[2])}`);
      if (!b) {
        res.writeHead(404);
        return res.end("not found");
      }
      res.writeHead(200);
      return res.end(b);
    }
    if (req.method === "POST" && (m = u.pathname.match(/^\/upload\/storage\/v1\/b\/([^/]+)\/o$/))) {
      assert.equal(u.searchParams.get("uploadType"), "media");
      objects.set(`${m[1]}/${u.searchParams.get("name")}`, body);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end("{}");
    }
    if (req.method === "DELETE" && (m = u.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/))) {
      const k = `${m[1]}/${decodeURIComponent(m[2])}`;
      const had = objects.delete(k);
      res.writeHead(had ? 204 : 404);
      return res.end();
    }
    res.writeHead(400);
    res.end("unexpected request");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { endpoint: `http://127.0.0.1:${server.address().port}`, objects, seen };
}

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-gcs-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("gs:// push and pull round-trip through the JSON API, under the url's path", async (t) => {
  const gcs = await fakeGcs(t);
  const backend = openBackend("gs://bkt/team/hud", { endpoint: gcs.endpoint, token: async () => "tok" });
  const root = tmp(t, "root");
  const files = { "a.md": "1", "b.md": "2", "dir/c d é.md": "3" };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }

  await push({ root, backend, host: "w" });
  assert.deepEqual([...gcs.objects.keys()].sort(), [
    "bkt/team/hud/hosts/w/a.md",
    "bkt/team/hud/hosts/w/b.md",
    "bkt/team/hud/hosts/w/dir/c d é.md",
  ]);

  const cache = tmp(t, "cache");
  const r = await pull({ backend, host: "w", cacheDir: cache });
  assert.equal(r.fetched, 3);
  assert.equal(fs.readFileSync(path.join(cache, "current", "dir", "c d é.md"), "utf8"), "3");

  // A listing spanning several pages is read to the end (pageSize is 2).
  assert.equal((await backend.list("hosts/w/")).length, 3);
});

test("gs:// delete of an absent object is not an error", async (t) => {
  const gcs = await fakeGcs(t);
  const backend = openBackend("gs://bkt", { endpoint: gcs.endpoint, token: async () => "tok" });
  await backend.del("hosts/w/never.md");
});

test("an HTTP error names the status and the API's message, never the token", async (t) => {
  const gcs = await fakeGcs(t, { token: "right" });
  const backend = openBackend("gs://bkt", { endpoint: gcs.endpoint, token: async () => "wrong-secret" });
  await assert.rejects(backend.list("hosts/"), (err) => {
    assert.match(err.message, /401/);
    assert.match(err.message, /Invalid Credentials/);
    assert.doesNotMatch(err.message, /wrong-secret/);
    return true;
  });
});

test("a gs:// url with no bucket is refused", () => {
  assert.throws(() => openBackend("gs:///x"), /bucket/);
  assert.throws(() => openBackend("s3://b/x"), /not supported/);
});

// ------------------------------------------------------------------ tokens

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [match, reply] of routes) {
      if (String(url).includes(match)) {
        const r = typeof reply === "function" ? reply(init) : reply;
        if (r instanceof Error) throw r;
        return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
      }
    }
    throw new Error(`no route for ${url}`);
  };
  fn.calls = calls;
  return fn;
}

test("an authorized_user ADC file is exchanged for an access token, and the token is cached", async (t) => {
  const dir = tmp(t, "adc");
  const adc = path.join(dir, "adc.json");
  fs.writeFileSync(adc, JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt" }));
  const fetch = fakeFetch([["oauth2.googleapis.com/token", { body: { access_token: "from-adc", expires_in: 3600 } }]]);
  const now = { t: 1_000_000 };
  const token = tokenSource({ env: { GOOGLE_APPLICATION_CREDENTIALS: adc }, fetch, now: () => now.t });

  assert.equal(await token(), "from-adc");
  assert.equal(await token(), "from-adc");
  assert.equal(fetch.calls.length, 1);
  const sent = new URLSearchParams(fetch.calls[0].init.body);
  assert.equal(sent.get("grant_type"), "refresh_token");
  assert.equal(sent.get("refresh_token"), "rt");

  now.t += 3600 * 1000; // past expiry minus the safety margin
  await token();
  assert.equal(fetch.calls.length, 2);
});

test("with no ADC file, the metadata server is asked, with its required header", async (t) => {
  const dir = tmp(t, "home");
  const fetch = fakeFetch([["computeMetadata/v1/instance/service-accounts/default/token", { body: { access_token: "from-md", expires_in: 300 } }]]);
  const token = tokenSource({ env: { HOME: dir }, fetch });
  assert.equal(await token(), "from-md");
  assert.equal(fetch.calls[0].init.headers["Metadata-Flavor"], "Google");
});

test("GCE_METADATA_HOST moves the metadata server", async (t) => {
  const dir = tmp(t, "home");
  const fetch = fakeFetch([["http://127.0.0.9:1/computeMetadata", { body: { access_token: "m", expires_in: 300 } }]]);
  const token = tokenSource({ env: { HOME: dir, GCE_METADATA_HOST: "127.0.0.9:1" }, fetch });
  assert.equal(await token(), "m");
});

test("with no ADC file and no metadata server, gcloud's own token is used", async (t) => {
  const dir = tmp(t, "home");
  const fetch = fakeFetch([["computeMetadata", new Error("getaddrinfo ENOTFOUND")]]);
  const token = tokenSource({ env: { HOME: dir }, fetch, exec: async (cmd, args) => {
    assert.deepEqual([cmd, ...args], ["gcloud", "auth", "print-access-token"]);
    return "from-gcloud\n";
  } });
  assert.equal(await token(), "from-gcloud");
});

test("when every source fails, the error says what was tried", async (t) => {
  const dir = tmp(t, "home");
  const fetch = fakeFetch([["computeMetadata", new Error("ENOTFOUND")]]);
  const token = tokenSource({ env: { HOME: dir }, fetch, exec: async () => {
    throw new Error("gcloud: not found");
  } });
  await assert.rejects(token(), (err) => {
    assert.match(err.message, /application default credentials/);
    assert.match(err.message, /metadata server/);
    assert.match(err.message, /gcloud/);
    return true;
  });
});

test("a service-account key file is refused by name rather than half-supported", async (t) => {
  const dir = tmp(t, "adc");
  const adc = path.join(dir, "key.json");
  fs.writeFileSync(adc, JSON.stringify({ type: "service_account", private_key: "x" }));
  const token = tokenSource({ env: { GOOGLE_APPLICATION_CREDENTIALS: adc }, fetch: fakeFetch([]) });
  await assert.rejects(token(), /service_account/);
});

test("auth = metadata skips an ADC file entirely, even a broken one", async (t) => {
  const dir = tmp(t, "adc");
  const adc = path.join(dir, "adc.json");
  fs.writeFileSync(adc, JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "expired" }));
  const fetch = fakeFetch([
    ["oauth2.googleapis.com/token", { status: 400, body: { error: "invalid_grant" } }],
    ["computeMetadata", { body: { access_token: "md", expires_in: 300 } }],
  ]);
  const token = tokenSource({ env: { GOOGLE_APPLICATION_CREDENTIALS: adc }, fetch, auth: "metadata" });
  assert.equal(await token(), "md");
  assert.equal(fetch.calls.some((c) => c.url.includes("oauth2")), false);
});

test("an expired ADC login names the OAuth error and both fixes", async (t) => {
  const dir = tmp(t, "adc");
  const adc = path.join(dir, "adc.json");
  fs.writeFileSync(adc, JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "expired" }));
  const fetch = fakeFetch([["oauth2.googleapis.com/token", { status: 400, body: { error: "invalid_grant", error_description: "Token has been expired or revoked." } }]]);
  const token = tokenSource({ env: { GOOGLE_APPLICATION_CREDENTIALS: adc }, fetch });
  await assert.rejects(token(), (err) => {
    assert.match(err.message, /invalid_grant/);
    assert.match(err.message, /gcloud auth application-default login/);
    assert.match(err.message, /\[remote\] auth/);
    return true;
  });
});

test("an unknown auth value is refused", () => {
  assert.throws(() => tokenSource({ auth: "magic" }), /auth must be one of/);
});

// ------------------------------------------------------------------ retries

/** A fetch that answers with `script` in order (an Error rejects), then delegates. */
function scripted(script, real) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(String(url));
    const step = script.shift();
    if (step === undefined) return real(url, init);
    if (step instanceof Error) throw step;
    return new Response(step.body ?? "", { status: step.status });
  };
  fn.calls = calls;
  return fn;
}

function netError(code, message) {
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error(message), { code });
  return err;
}

const noSleep = async () => {};

test("a network error, a 429 and a 503 are retried, and the call then succeeds", async (t) => {
  const gcs = await fakeGcs(t);
  const fetch = scripted([netError("ECONNRESET", "socket hang up"), { status: 429 }, { status: 503 }], globalThis.fetch);
  const backend = openBackend("gs://bkt", { endpoint: gcs.endpoint, token: async () => "tok", fetch, sleep: noSleep });
  await backend.put("hosts/w/a.md", Buffer.from("x"));
  assert.equal(fetch.calls.length, 4);
  assert.equal(gcs.objects.get("bkt/hosts/w/a.md").toString(), "x");
});

test("a request that keeps failing gives up after `retries` attempts, naming the cause", async (t) => {
  const always = async () => {
    throw netError("ETIMEDOUT", "connect timed out");
  };
  let n = 0;
  const fetch = async (...a) => {
    n++;
    return always(...a);
  };
  const backend = openBackend("gs://bkt", { endpoint: "http://127.0.0.1:1", token: async () => "tok", fetch, sleep: noSleep, retries: 4 });
  await assert.rejects(backend.get("hosts/w/a.md"), (err) => {
    assert.match(err.message, /fetch failed/);
    assert.match(err.message, /ETIMEDOUT/);
    assert.match(err.message, /connect timed out/);
    assert.match(err.message, /4 attempts/);
    return true;
  });
  assert.equal(n, 4);
});

test("other 4xx answers are not retried", async () => {
  for (const status of [400, 401, 403, 404]) {
    const fetch = scripted([{ status, body: JSON.stringify({ error: { message: "no" } }) }], async () => {
      throw new Error("retried");
    });
    const backend = openBackend("gs://bkt", { endpoint: "http://x", token: async () => "tok", fetch, sleep: noSleep });
    await assert.rejects(backend.get("a"), new RegExp(`HTTP ${status}`));
    assert.equal(fetch.calls.length, 1, `HTTP ${status} was retried`);
  }
});

test("retries back off: each wait is longer than the last", async () => {
  const waits = [];
  const fetch = scripted([{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }], async () => {
    throw new Error("unused");
  });
  const backend = openBackend("gs://bkt", { endpoint: "http://x", token: async () => "tok", fetch, retries: 4, sleep: async (ms) => waits.push(ms) });
  await assert.rejects(backend.get("a"), /HTTP 500/);
  assert.equal(waits.length, 3);
  assert.ok(waits[0] > 0 && waits[1] > waits[0] && waits[2] > waits[1], `waits ${waits}`);
});
