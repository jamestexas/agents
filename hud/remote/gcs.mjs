// gs:// over the Cloud Storage JSON API, with fetch and nothing else: the HUD
// has no npm dependencies and this keeps it that way.
//
// Object names are the backend's names under the url's path, so
// gs://bucket/team/hud with name hosts/w/a.md is the object
// team/hud/hosts/w/a.md. `endpoint` exists for the tests' fake server.

import { tokenSource } from "./auth.mjs";

const FIELDS = "items(name,size,md5Hash),nextPageToken";

// A sync is thousands of requests, so a failure rare per request is likely per
// run. Network errors, 408, 429 and 5xx are worth another try; any other 4xx
// is an answer, and asking again gets the same one.
const DEFAULT_RETRIES = 5; // attempts in all, the first included
const BACKOFF_BASE_MS = 250;
const retryable = (status) => status === 408 || status === 429 || status >= 500;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "fetch failed (ECONNRESET: socket hang up)": undici hides the why in `cause`. */
function describe(err) {
  const c = err?.cause;
  if (!c) return err.message;
  const why = [c.code, c.message].filter(Boolean).join(": ");
  return why ? `${err.message} (${why})` : err.message;
}

export function gcsBackend({
  bucket,
  base = "",
  endpoint = "https://storage.googleapis.com",
  fetch = globalThis.fetch,
  token,
  auth,
  retries = DEFAULT_RETRIES,
  sleep = realSleep,
}) {
  const getToken = token || tokenSource({ auth: auth || "auto" });
  const full = (name) => (base ? `${base}/${name}` : name);
  const b = encodeURIComponent(bucket);
  const obj = (name) => `${endpoint}/storage/v1/b/${b}/o/${encodeURIComponent(full(name))}`;

  async function call(method, url, body, okStatuses = []) {
    const attempts = Math.max(1, retries);
    let res;
    for (let i = 1; ; i++) {
      try {
        res = await fetch(url, {
          method,
          headers: { authorization: `Bearer ${await getToken()}` },
          body,
        });
      } catch (err) {
        if (i >= attempts) throw new Error(`gcs ${method} gs://${bucket}: ${describe(err)}, after ${attempts} attempts`);
        await sleep(backoff(i));
        continue;
      }
      if (res.ok || okStatuses.includes(res.status)) return res;
      if (!retryable(res.status) || i >= attempts) break;
      await res.body?.cancel();
      await sleep(backoff(i));
    }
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
    const tries = retryable(res.status) ? `, after ${attempts} attempts` : "";
    throw new Error(`gcs ${method} gs://${bucket}: HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 300)}` : ""}${tries}`);
  }

  // Doubling, with up to 50% jitter so 16 workers that failed together do not
  // retry together.
  function backoff(attempt) {
    const ms = BACKOFF_BASE_MS * 2 ** (attempt - 1);
    return ms + Math.floor(Math.random() * ms * 0.5);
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
