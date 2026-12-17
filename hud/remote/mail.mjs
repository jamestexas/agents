// The fast path for hud mail: one object up the moment a message is written,
// and a poller that lists only the mail prefixes addressed to this host.
//
// The full sync (sync.mjs) still carries mail, a minute or so behind. This
// path exists so an agent on one host can reach an agent on another in
// seconds, and it is deliberately narrow:
//
//   send    puts hosts/<me>/mail/to-<peer>/<id>.md, the same object name the
//           next push would send, so that push finds it unchanged. A done
//           mark (the reply), hosts/<me>/mail/done/<peer>/<id>.md, goes up
//           the same way the moment it is written.
//   poll    for each [read.<name>] remote store, lists
//           hosts/<peer>/mail/to-<me>/ and hosts/<peer>/mail/done/<me>/
//           and nothing else, downloads what is new into
//           <cache>/<name>/mail/to-<me>/ and .../mail/done-<me>/, and
//           removes what the peer no longer has. It also re-sends any of
//           this host's own messages and done marks the bucket does not hold
//           yet, so an upload that failed goes out on the next cycle.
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

/** hosts/<from>/mail/done/<to>/: where `from` marks `to`'s messages handled. */
export function donePrefix(from, to) {
  hostPrefix(to);
  return `${hostPrefix(from)}mail/done/${to}/`;
}

/** Where the poller keeps one store's done marks for mail `host` sent. */
export function fastDoneDir(storeName, host, env = process.env) {
  return path.join(remoteCacheDir(storeName, env), "mail", `done-${host}`);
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

/**
 * Upload one of this host's messages, or done marks, now. `rel` is under the
 * tree: mail/to-<peer>/<id>.md or mail/done/<peer>/<id>.md.
 */
export async function sendNow({ root, backend, host, rel }) {
  const m = /^mail\/(?:to-([^/]+)|done\/([^/]+))\/([^/]+\.md)$/.exec(rel);
  if (!m) throw new Error(`not a message or done-mark path: ${rel}`);
  const name = m[1] !== undefined ? `${mailPrefix(host, m[1])}${m[3]}` : `${donePrefix(host, m[2])}${m[3]}`;
  await backend.put(name, fs.readFileSync(path.join(root, rel)));
  return name;
}

/** This host's outgoing messages and done marks, as tree-relative paths. */
function outgoing(root) {
  const out = [];
  const dirsIn = (rel, keep) => {
    try {
      return fs.readdirSync(path.join(root, rel), { withFileTypes: true }).filter((d) => d.isDirectory() && keep(d.name)).map((d) => `${rel}/${d.name}`);
    } catch {
      return [];
    }
  };
  for (const d of [...dirsIn("mail", (n) => n.startsWith("to-")), ...dirsIn("mail/done", () => true)]) {
    for (const f of fs.readdirSync(path.join(root, d))) if (MD.test(f) && !f.startsWith(".")) out.push(`${d}/${f}`);
  }
  return out.sort();
}

/**
 * Mirror the .md objects under `prefix` into `dir`: fetch what is new or
 * changed, and, after a listing that succeeded, remove what is gone.
 */
async function mirror(backend, prefix, dir) {
  const listing = (await backend.list(prefix)).filter((o) => MD.test(o.name.slice(prefix.length)));
  fs.mkdirSync(dir, { recursive: true });
  const want = new Set();
  let fetched = 0;
  for (const o of listing) {
    const f = o.name.slice(prefix.length);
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
  return { fetched, removed, waiting: want.size };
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
      const mail = await mirror(backend, mailPrefix(s.host, host), fastDir(s.name, host, env));
      const done = await mirror(backend, donePrefix(s.host, host), fastDoneDir(s.name, host, env));
      const fetched = mail.fetched + done.fetched;
      const removed = mail.removed + done.removed;
      result.fetched += fetched;
      result.removed += removed;
      result.peers[s.name] = { host: s.host, ok: true, fetched, removed, waiting: mail.waiting, replies: done.waiting };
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
