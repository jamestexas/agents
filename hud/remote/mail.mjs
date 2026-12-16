// The fast path for hud mail: one object up the moment a message is written,
// and a poller that lists only the mail prefixes addressed to this host.
//
// The full sync (sync.mjs) still carries mail, a minute or so behind. This
// path exists so an agent on one host can reach an agent on another in
// seconds, and it is deliberately narrow:
//
//   send    puts hosts/<me>/mail/to-<peer>/<id>.md, the same object name the
//           next push would send, so that push finds it unchanged.
//   poll    for each [read.<name>] remote store, lists
//           hosts/<peer>/mail/to-<me>/ and nothing else, downloads what is
//           new into <cache>/<name>/mail/to-<me>/, and removes what the
//           sender no longer has. It also re-sends any of this host's own
//           messages the bucket does not hold yet, so a send that failed
//           goes out on the next cycle.
//
// The local copy sits beside the store's `current` tree, never inside it: a
// pull swaps `current` atomically, and writing into it would race that swap.
// hud/mail.mjs reads both, so a message is waiting as soon as either has it.
//
// Every cycle records its outcome in <cache>/mail-status.json, a file of its
// own so it never races the full sync's status.json. `status` is a closed set:
//   ok           the last cycle listed and fetched everything it tried
//   auth-failed  the bucket refused the credentials, or none could be had
//   failed       anything else (network, a 5xx after retries, a bad config)
//   off          no [remote] url, so there is nothing to poll
// An auth failure is its own word because it never heals by waiting: the
// poller would otherwise sit silent while mail piles up on the other side.

import fs from "node:fs";
import path from "node:path";

import { md5 } from "./backend.mjs";
import { remoteCacheBase, remoteCacheDir } from "./config.mjs";
import { hostPrefix } from "./sync.mjs";

export const MAIL_STATUSES = Object.freeze(["ok", "auth-failed", "failed", "off"]);

const MD = /^[^/]+\.md$/;

/** hosts/<from>/mail/to-<to>/: the only prefix a message ever lives under. */
export function mailPrefix(from, to) {
  hostPrefix(to); // the same rule names both
  return `${hostPrefix(from)}mail/to-${to}/`;
}

/** Where the poller keeps one store's copy of the mail addressed to `host`. */
export function fastDir(storeName, host, env = process.env) {
  return path.join(remoteCacheDir(storeName, env), "mail", `to-${host}`);
}

/**
 * The status word for an error. GCS answers 401/403 for bad or missing
 * credentials; the token source (auth.mjs) throws before any request when
 * it can find none at all.
 */
export function classify(err) {
  const msg = String(err?.message ?? err);
  if (/HTTP 40[13]\b/.test(msg) || /\[remote\] auth = |\b(token|credential|metadata server|gcloud auth|application default)/i.test(msg)) return "auth-failed";
  return "failed";
}

/** Upload one of this host's messages now. `rel` is under the tree, e.g. mail/to-ws/<id>.md. */
export async function sendNow({ root, backend, host, rel }) {
  const m = /^mail\/to-([^/]+)\/([^/]+\.md)$/.exec(rel);
  if (!m) throw new Error(`not a message path: ${rel}`);
  const name = `${mailPrefix(host, m[1])}${m[2]}`;
  await backend.put(name, fs.readFileSync(path.join(root, rel)));
  return name;
}

/** This host's outgoing messages, as tree-relative paths. */
function outgoing(root) {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(path.join(root, "mail"), { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("to-"));
  } catch {
    return out;
  }
  for (const d of dirs) {
    for (const f of fs.readdirSync(path.join(root, "mail", d.name))) if (MD.test(f) && !f.startsWith(".")) out.push(`mail/${d.name}/${f}`);
  }
  return out.sort();
}

/**
 * One poll cycle: re-send what the bucket lacks, then mirror each peer's
 * mail to this host. Never throws: the outcome is returned and recorded.
 *
 * @returns {{status: string, at: string, fetched: number, removed: number, sent: number, error: string|null, peers: object}}
 */
export async function pollOnce({ root, backend, host, stores, env = process.env, now = () => new Date() }) {
  const at = now().toISOString();
  const result = { status: "ok", at, fetched: 0, removed: 0, sent: 0, error: null, peers: {} };
  const fail = (err) => {
    const status = classify(err);
    // auth-failed outranks failed: it is the one a person must act on.
    if (result.status !== "auth-failed") result.status = status;
    result.error = result.error ? result.error : String(err?.message ?? err);
  };

  // Outbox: anything of ours in to-<peer>/ that the bucket does not hold as written.
  try {
    const mine = outgoing(root);
    if (mine.length) {
      const remote = new Map((await backend.list(`${hostPrefix(host)}mail/`)).map((o) => [o.name, o.md5]));
      for (const rel of mine) {
        const name = `${hostPrefix(host)}${rel}`;
        if (remote.get(name) === md5(fs.readFileSync(path.join(root, rel)))) continue;
        await sendNow({ root, backend, host, rel });
        result.sent++;
      }
    }
  } catch (err) {
    fail(err);
  }

  for (const s of stores) {
    try {
      const listing = (await backend.list(mailPrefix(s.host, host))).filter((o) => MD.test(o.name.slice(mailPrefix(s.host, host).length)));
      const dir = fastDir(s.name, host, env);
      fs.mkdirSync(dir, { recursive: true });
      const want = new Set();
      let fetched = 0;
      for (const o of listing) {
        const f = o.name.slice(mailPrefix(s.host, host).length);
        want.add(f);
        const local = path.join(dir, f);
        if (fs.existsSync(local) && md5(fs.readFileSync(local)) === o.md5) continue;
        const buf = await backend.get(o.name);
        const tmp = `${local}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, local);
        fetched++;
      }
      // Only after a listing that succeeded: a failed one says nothing about
      // what the sender still has.
      let removed = 0;
      for (const f of fs.readdirSync(dir)) {
        if (!MD.test(f) || want.has(f)) continue;
        fs.rmSync(path.join(dir, f), { force: true });
        removed++;
      }
      result.fetched += fetched;
      result.removed += removed;
      result.peers[s.name] = { host: s.host, ok: true, fetched, removed, waiting: want.size };
    } catch (err) {
      result.peers[s.name] = { host: s.host, ok: false, error: String(err?.message ?? err) };
      fail(err);
    }
  }
  return result;
}

export function mailStatusPath(env = process.env) {
  return path.join(remoteCacheBase(env), "mail-status.json");
}

/** Record a cycle's outcome, keeping when mail last worked. */
export function recordMailStatus(result, env = process.env) {
  const file = mailStatusPath(env);
  const prev = readMailStatus(env);
  const next = { ...result, last_ok: result.status === "ok" ? result.at : prev?.status === "ok" ? prev.at : prev?.last_ok ?? null };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return next;
}

export function readMailStatus(env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(mailStatusPath(env), "utf8"));
  } catch {
    return null;
  }
}

/**
 * The row `hud status` shows for mail: {status, at, reason}. A poller that
 * has not written for `staleMs` is reported as failed, since a dead poller
 * and a quiet inbox otherwise look the same.
 */
export function mailStatusRow({ url, env = process.env, nowMs = Date.now(), staleMs = 5 * 60_000 } = {}) {
  if (!url) return { status: "off", at: null, reason: "no [remote] url, so no mail transport" };
  const st = readMailStatus(env);
  if (!st) return { status: "failed", at: null, reason: "the mail poller has never run: hud job start mail" };
  if (!MAIL_STATUSES.includes(st.status)) return { status: "failed", at: st.at ?? null, reason: `unrecognised status ${JSON.stringify(st.status)}` };
  const age = nowMs - Date.parse(st.at);
  if (Number.isFinite(age) && age > staleMs) return { status: "failed", at: st.at, reason: `the mail poller last ran ${Math.round(age / 60_000)}m ago: is the mail job running?` };
  if (st.status === "ok") return { status: "ok", at: st.at, reason: `polled; ${st.fetched} fetched, ${st.sent} sent` };
  return { status: st.status, at: st.at, reason: st.error ?? st.status };
}
