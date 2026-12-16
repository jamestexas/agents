// An in-process fake of the GCS JSON API, shared by the tests that need one.
// It implements only what remote/gcs.mjs calls (list with paging, media
// download, media upload, delete), checks the bearer token on every request,
// and reports md5Hash the way GCS does. `lists` and `puts` record the prefix
// of every listing and the name of every upload, so a test can say exactly
// what was asked of the bucket.

import assert from "node:assert/strict";
import http from "node:http";

import { md5 } from "../remote/backend.mjs";

export async function fakeGcs(t, { token = "tok", pageSize = 2 } = {}) {
  const objects = new Map(); // `${bucket}/${name}` -> Buffer
  const seen = [];
  const lists = []; // the prefix of every list request
  const puts = []; // the object name of every upload
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url, "http://x");
    seen.push(`${req.method} ${u.pathname}`);
    if (u.searchParams.has("prefix")) lists.push(u.searchParams.get("prefix"));
    if (req.method === "POST") puts.push(u.searchParams.get("name"));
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
  return { endpoint: `http://127.0.0.1:${server.address().port}`, objects, seen, lists, puts };
}
