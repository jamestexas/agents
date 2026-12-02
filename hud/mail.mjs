// hud mail: a note one host leaves for another, carried by the remote sync.
//
//   mail/to-<host>/<id>.md         in the sender's tree: the message
//   mail/done/<sender>/<id>.md     in the receiver's tree: "handled", with an
//                                  optional reply
//   mail/archive/to-<host>/<id>.md in the sender's tree, once the receiver's
//                                  done has come back
//
// Each side writes only its own tree, which is all the sync allows. The
// receiver reads the message from the sender's pulled copy (a [read.<name>]
// remote store). Nothing polls: `hud mail --hook` prints a line per waiting
// message, and nothing at all when there is none, so a SessionStart hook can
// run it without adding noise to every session.
//
//   hud mail                       list waiting and sent mail; archive handled
//   hud mail send <host> <subject> body from stdin
//   hud mail show <id>
//   hud mail done <id> [note...]
//   hud mail --hook                the SessionStart text; silent when empty

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hostPrefix } from "./remote/sync.mjs";

const MAIL = "mail";

function checkHost(h) {
  try {
    hostPrefix(h);
    return h;
  } catch {
    throw new Error(`not a usable host name: ${JSON.stringify(h)}`);
  }
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "note";
}

function stamp(now) {
  return now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

function listMd(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !f.startsWith(".")).sort();
  } catch {
    return [];
  }
}

const exists = (p) => fs.existsSync(p);

/** The frontmatter fields a message carries, and its body. */
function parse(text) {
  const m = /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/.exec(text);
  if (!m) return { fields: {}, body: text };
  const fields = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2];
    if (v.startsWith('"')) {
      try {
        v = JSON.parse(v);
      } catch {
        // left as written
      }
    }
    fields[kv[1]] = v;
  }
  return { fields, body: m[2] };
}

/**
 * Leave a message for another host in this tree.
 * @returns {{id: string, path: string}}
 */
export function send({ root, host, to, subject, body, now = new Date() }) {
  checkHost(to);
  if (to === host) throw new Error("that is mail to yourself; write a note instead");
  if (typeof subject !== "string" || !subject.trim()) throw new Error("a subject is required");
  if (typeof body !== "string" || !body.trim()) throw new Error("a body is required (on stdin)");
  const dir = path.join(root, MAIL, `to-${to}`);
  fs.mkdirSync(dir, { recursive: true });
  const base = `${stamp(now)}-${slug(subject)}`;
  let id = base;
  for (let n = 2; exists(path.join(dir, `${id}.md`)); n++) id = `${base}-${n}`;
  const file = path.join(dir, `${id}.md`);
  const text = [
    "---",
    `title: ${JSON.stringify(subject.trim())}`,
    `date: ${now.toISOString().slice(0, 10)}`,
    "type: mail",
    `from: ${host}`,
    `to: ${to}`,
    "---",
    "",
    body.endsWith("\n") ? body : `${body}\n`,
  ].join("\n");
  fs.writeFileSync(file, text, { flag: "wx" });
  return { id, path: file };
}

/** Messages peers left for this host that this host has not marked done. */
export function inbox({ root, host, peers }) {
  const out = [];
  for (const peer of peers) {
    const dir = path.join(peer.path, MAIL, `to-${host}`);
    for (const f of listMd(dir)) {
      const id = f.slice(0, -3);
      if (exists(path.join(root, MAIL, "done", peer.host, f))) continue;
      const { fields, body } = parse(fs.readFileSync(path.join(dir, f), "utf8"));
      out.push({ id, from: peer.host, subject: fields.title ?? id, date: fields.date ?? "", body, path: path.join(dir, f) });
    }
  }
  return out.sort((x, y) => x.id.localeCompare(y.id));
}

function find(box, id) {
  const hits = box.filter((m) => m.id === id);
  const matches = hits.length ? hits : box.filter((m) => m.id.startsWith(id));
  if (matches.length === 0) throw new Error(`no message ${JSON.stringify(id)} is waiting`);
  if (matches.length > 1) throw new Error(`${JSON.stringify(id)} matches ${matches.length} messages; give more of the id`);
  return matches[0];
}

/** One waiting message, by id or unique id prefix. */
export function show(opts) {
  return find(inbox(opts), opts.id);
}

/** Mark a waiting message handled, with an optional reply. */
export function done({ root, host, peers, id, note = "", now = new Date() }) {
  const m = find(inbox({ root, host, peers }), id);
  const dir = path.join(root, MAIL, "done", m.from);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${m.id}.md`);
  const text = ["---", `title: ${JSON.stringify(`Re: ${m.subject}`)}`, `date: ${now.toISOString().slice(0, 10)}`, "type: mail", `from: ${host}`, `to: ${m.from}`, "---", "", note.trim() ? `${note.trim()}\n` : "Done.\n"].join("\n");
  fs.writeFileSync(file, text);
  return { id: m.id, path: file };
}

/**
 * This host's outgoing mail and whether each receiver has marked it done:
 * "done", "waiting", or "unknown" when there is no pulled copy of the
 * receiver to ask.
 */
export function sent({ root, host, peers }) {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(path.join(root, MAIL), { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("to-")).map((d) => d.name);
  } catch {
    return out;
  }
  for (const d of dirs.sort()) {
    const to = d.slice(3);
    const peer = peers.find((p) => p.host === to);
    for (const f of listMd(path.join(root, MAIL, d))) {
      const { fields } = parse(fs.readFileSync(path.join(root, MAIL, d, f), "utf8"));
      const state = !peer ? "unknown" : exists(path.join(peer.path, MAIL, "done", host, f)) ? "done" : "waiting";
      out.push({ id: f.slice(0, -3), to, subject: fields.title ?? f, state, path: path.join(root, MAIL, d, f) });
    }
  }
  return out;
}

/**
 * Move this host's handled mail to mail/archive, and drop this host's done
 * markers for messages the sender no longer has. A marker is dropped only
 * when the sender's copy has been pulled, so an unpulled cache cannot bring a
 * handled message back.
 */
export function tidy({ root, host, peers }) {
  let archived = 0;
  let cleared = 0;
  for (const m of sent({ root, host, peers })) {
    if (m.state !== "done") continue;
    const dest = path.join(root, MAIL, "archive", `to-${m.to}`, `${m.id}.md`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(m.path, dest);
    archived++;
  }
  for (const peer of peers) {
    if (!exists(peer.path)) continue;
    const dir = path.join(root, MAIL, "done", peer.host);
    for (const f of listMd(dir)) {
      if (exists(path.join(peer.path, MAIL, `to-${host}`, f))) continue;
      fs.rmSync(path.join(dir, f));
      cleared++;
    }
  }
  return { archived, cleared };
}

/** What a SessionStart hook prints: nothing when no mail is waiting. */
export function hookText(opts) {
  const box = inbox(opts);
  if (!box.length) return "";
  return [
    `HUD mail for ${opts.host}: ${box.length} waiting`,
    ...box.map((m) => `- ${m.id} from ${m.from} (${m.date}): ${m.subject}`),
    "Read one with `hud mail show <id>`; when it is handled, `hud mail done <id> [reply]`.",
    "",
  ].join("\n");
}

// --------------------------------------------------------------------- cli

async function context() {
  const { defaultRoot, loadConfigDetail } = await import("./server.mjs");
  const { remoteCacheDir, remoteConfig } = await import("./remote/config.mjs");
  const root = defaultRoot();
  const rc = remoteConfig(loadConfigDetail(root).data);
  const peers = rc.stores.map((s) => ({ host: s.host, path: path.join(remoteCacheDir(s.name), "current") }));
  return { root, host: rc.host, peers };
}

async function main(argv) {
  const args = [...argv];
  const hook = args[0] === "--hook";
  const ctx = await context();
  if (!ctx.host) {
    if (!hook) process.stdout.write("no [remote] host configured, so this machine has no mail address; see docs/CLI.md\n");
    return;
  }
  if (hook) {
    process.stdout.write(hookText(ctx));
    return;
  }
  const verb = args.shift();
  if (verb === "send") {
    const [to, ...words] = args;
    const body = fs.readFileSync(0, "utf8");
    const m = send({ ...ctx, to, subject: words.join(" "), body });
    process.stdout.write(`sent to ${to}: ${m.id}\nIt reaches ${to} after this machine pushes and ${to} pulls.\n`);
    return;
  }
  if (verb === "show") {
    const m = show({ ...ctx, id: args[0] ?? "" });
    process.stdout.write(`From ${m.from}, ${m.date}: ${m.subject}\n\n${m.body}`);
    return;
  }
  if (verb === "done") {
    const [id, ...words] = args;
    const d = done({ ...ctx, id: id ?? "", note: words.join(" ") });
    process.stdout.write(`marked ${d.id} done; the sender sees it after this machine pushes\n`);
    return;
  }
  if (verb !== undefined) throw new Error(`unknown verb ${JSON.stringify(verb)}; use send, show, done or --hook`);
  const t = tidy(ctx);
  const box = inbox(ctx);
  const out = [box.length ? `waiting for ${ctx.host}:` : `nothing waiting for ${ctx.host}`];
  for (const m of box) out.push(`  ${m.id}  from ${m.from}  ${m.subject}`);
  const s = sent(ctx);
  if (s.length) out.push("sent:");
  for (const m of s) out.push(`  ${m.id}  to ${m.to}  ${m.state}  ${m.subject}`);
  if (t.archived) out.push(`archived ${t.archived} handled message${t.archived === 1 ? "" : "s"}`);
  process.stdout.write(`${out.join("\n")}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`hud mail: ${err.message}\n`);
    process.exit(1);
  });
}
