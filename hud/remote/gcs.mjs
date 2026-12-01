// gs:// over the Cloud Storage JSON API, with fetch and nothing else: the HUD
// has no npm dependencies and this keeps it that way.
//
// Object names are the backend's names under the url's path, so
// gs://bucket/team/hud with name hosts/w/a.md is the object
// team/hud/hosts/w/a.md. `endpoint` exists for the tests' fake server.

import { tokenSource } from "./auth.mjs";

const FIELDS = "items(name,size,md5Hash),nextPageToken";

export function gcsBackend({ bucket, base = "", endpoint = "https://storage.googleapis.com", fetch = globalThis.fetch, token, auth }) {
  const getToken = token || tokenSource({ auth: auth || "auto" });
  const full = (name) => (base ? `${base}/${name}` : name);
  const b = encodeURIComponent(bucket);
  const obj = (name) => `${endpoint}/storage/v1/b/${b}/o/${encodeURIComponent(full(name))}`;

  async function call(method, url, body, okStatuses = []) {
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${await getToken()}` },
      body,
    });
    if (res.ok || okStatuses.includes(res.status)) return res;
    let detail = "";
    try {
      const text = await res.text();
      try {
        detail = JSON.parse(text)?.error?.message || text;
      } catch {
        detail = text;
      }
    } catch {
      detail = "";
    }
    throw new Error(`gcs ${method} gs://${bucket}: HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 300)}` : ""}`);
  }

  return {
    async list(prefix) {
      const out = [];
      let pageToken = "";
      const strip = base ? base.length + 1 : 0;
      do {
        const q = new URLSearchParams({ prefix: full(prefix), fields: FIELDS });
        if (pageToken) q.set("pageToken", pageToken);
        const res = await call("GET", `${endpoint}/storage/v1/b/${b}/o?${q}`);
        const page = await res.json();
        for (const it of page.items || []) {
          out.push({ name: it.name.slice(strip), size: Number(it.size), md5: it.md5Hash });
        }
        pageToken = page.nextPageToken || "";
      } while (pageToken);
      return out;
    },
    async get(name) {
      const res = await call("GET", `${obj(name)}?alt=media`);
      return Buffer.from(await res.arrayBuffer());
    },
    async put(name, buf) {
      const q = new URLSearchParams({ uploadType: "media", name: full(name) });
      await call("POST", `${endpoint}/upload/storage/v1/b/${b}/o?${q}`, buf);
    },
    async del(name) {
      await call("DELETE", obj(name), undefined, [404]);
    },
  };
}
