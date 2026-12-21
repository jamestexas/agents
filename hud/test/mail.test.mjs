// HUD mail: a note one host leaves for another, carried by the remote sync.
// The sender writes mail/to-<host>/<id>.md in its own tree; the receiver
// reads it from the sender's pulled copy and marks it handled by writing
// mail/done/<sender>/<id>.md in its own tree. Each side only ever writes its
// own tree. Fixtures are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { done, hookText, inbox, send, sent, tidy } from "../mail.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url)).replace(/\/test$/, "");
const HUD_CLI = path.join(MACHINERY, "hud");
const NOW = new Date("2026-01-02T03:04:05Z");
const counts = ({ archived, cleared }) => ({ archived, cleared });

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-mail-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

/** Two trees, each the other's peer, as a pulled cache would present them. */
function pair(t) {
  const a = tmp(t, "a");
  const b = tmp(t, "b");
  return {
    a: { root: a, host: "a", peers: [{ host: "b", path: b }] },
    b: { root: b, host: "b", peers: [{ host: "a", path: a }] },
  };
}

// -------------------------------------------------------------------- send

test("send writes one file in the sender's own tree, addressed by folder", (t) => {
  const { a } = pair(t);
  const m = send({ ...a, to: "b", subject: "Board cleanup", body: "Fold the two boards.\n", now: NOW });
  assert.equal(m.id, "20260102-030405-board-cleanup");
  assert.equal(path.relative(a.root, m.path), "mail/to-b/20260102-030405-board-cleanup.md");
  const text = fs.readFileSync(m.path, "utf8");
  assert.match(text, /^---\ntitle: "Board cleanup"\ndate: 2026-01-02\ntype: mail\nfrom: a\nto: b\n---\n\nFold the two boards\.\n$/);
});

test("send refuses mail to itself, a bad host, an empty subject or an empty body", (t) => {
  const { a } = pair(t);
  assert.throws(() => send({ ...a, to: "a", subject: "x", body: "x", now: NOW }), /to yourself/);
  assert.throws(() => send({ ...a, to: "../b", subject: "x", body: "x", now: NOW }), /host/);
  assert.throws(() => send({ ...a, to: "b", subject: " ", body: "x", now: NOW }), /subject/);
  assert.throws(() => send({ ...a, to: "b", subject: "x", body: "\n", now: NOW }), /body/);
  assert.equal(fs.existsSync(path.join(a.root, "mail")), false, "nothing written");
});

test("two sends in the same second with the same subject get distinct ids", (t) => {
  const { a } = pair(t);
  const one = send({ ...a, to: "b", subject: "Same", body: "1", now: NOW });
  const two = send({ ...a, to: "b", subject: "Same", body: "2", now: NOW });
  assert.notEqual(one.id, two.id);
});

// ------------------------------------------------------------- inbox, done

test("the receiver's inbox lists mail from a peer, and done takes it off", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b", subject: "Board cleanup", body: "Fold them.", now: NOW });
  const box = inbox(b);
  assert.deepEqual(box.map((x) => [x.id, x.from, x.subject, x.date]), [[m.id, "a", "Board cleanup", "2026-01-02"]]);
  assert.match(box[0].body, /Fold them\./);

  const d = done({ ...b, id: m.id, note: "Folded; see the board." });
  assert.equal(path.relative(b.root, d.path), `mail/done/a/${m.id}.md`);
  assert.match(fs.readFileSync(d.path, "utf8"), /Folded; see the board\./);
  assert.deepEqual(inbox(b), []);
  assert.deepEqual(inbox(a), [], "mail a sent is not in a's own inbox");
});

test("done accepts a unique id prefix and refuses an unknown or ambiguous one", (t) => {
  const { a, b } = pair(t);
  send({ ...a, to: "b", subject: "One", body: "x", now: NOW });
  send({ ...a, to: "b", subject: "Two", body: "x", now: new Date("2026-01-03T00:00:00Z") });
  assert.throws(() => done({ ...b, id: "2026" }), /matches 2 messages/);
  assert.throws(() => done({ ...b, id: "nope" }), /no message/);
  assert.equal(done({ ...b, id: "20260103" }).id, "20260103-000000-two");
});

test("mail addressed to another host is not in this inbox", (t) => {
  const { a, b } = pair(t);
  send({ ...a, to: "c", subject: "Not for b", body: "x", now: NOW });
  assert.deepEqual(inbox(b), []);
});

// ------------------------------------------------------------ sent, tidy

test("sent shows each message as waiting until the receiver's done reaches the sender", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b", subject: "Board cleanup", body: "x", now: NOW });
  assert.deepEqual(sent(a).map((x) => [x.id, x.to, x.state]), [[m.id, "b", "waiting"]]);
  done({ ...b, id: m.id });
  assert.deepEqual(sent(a).map((x) => x.state), ["done"]);
  const lone = { root: a.root, host: "a", peers: [] };
  assert.deepEqual(sent(lone).map((x) => x.state), ["unknown"], "no copy of b to read");
});

test("tidy archives the sender's handled mail, then the receiver drops its done marker", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b", subject: "Board cleanup", body: "x", now: NOW });
  done({ ...b, id: m.id });

  assert.deepEqual(counts(tidy(b)), { archived: 0, cleared: 0 }, "b keeps its marker while a still has the message");
  assert.deepEqual(counts(tidy(a)), { archived: 1, cleared: 0 });
  assert.equal(fs.existsSync(m.path), false);
  assert.equal(fs.existsSync(path.join(a.root, "mail", "archive", "to-b", `${m.id}.md`)), true);

  assert.deepEqual(counts(tidy(b)), { archived: 0, cleared: 1 });
  assert.equal(fs.existsSync(path.join(b.root, "mail", "done", "a", `${m.id}.md`)), false);
  assert.deepEqual(inbox(b), [], "the message does not come back");
});

test("tidy keeps a done marker when the sender's copy has not been pulled", (t) => {
  const { a, b } = pair(t);
  const m = send({ ...a, to: "b", subject: "x", body: "x", now: NOW });
  done({ ...b, id: m.id });
  const unpulled = { root: b.root, host: "b", peers: [{ host: "a", path: path.join(a.root, "missing") }] };
  assert.deepEqual(counts(tidy(unpulled)), { archived: 0, cleared: 0 });
});

// -------------------------------------------------------------------- hook

test("the hook text is empty with nothing waiting, and one line per message otherwise", (t) => {
  const { a, b } = pair(t);
  assert.equal(hookText(b), "");
  const m = send({ ...a, to: "b", subject: "Board cleanup", body: "x", now: NOW });
  const text = hookText(b);
  assert.match(text, /^HUD mail for b: 1 waiting$/m);
  assert.match(text, new RegExp(`^- ${m.id} from a \\(2026-01-02\\): Board cleanup$`, "m"));
  assert.match(text, /hud mail show <id>/);
  assert.match(text, /hud mail done <id>/);
});

// --------------------------------------------------------------------- cli

function hud(root, args, env = {}, input) {
  return spawnSync("bash", [HUD_CLI, ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, HUD_ROOT: root, HUD_PORT: "1", ...env },
  });
}

test("hud mail end to end: a sends, b sees it after a pull, b marks it done, a's copy is archived", (t) => {
  const bucket = tmp(t, "bucket");
  const cache = tmp(t, "cache");
  const env = { HUD_REMOTE_CACHE: cache };
  const roots = {};
  for (const [me, other] of [["a", "b"], ["b", "a"]]) {
    roots[me] = tmp(t, me);
    fs.writeFileSync(path.join(roots[me], "hud.toml"), `[read.${other}]\nremote = "${other}"\n`);
    fs.writeFileSync(path.join(roots[me], "hud.local.toml"), `[remote]\nurl = "file://${bucket}"\nhost = "${me}"\n`);
  }
  // Each machine has its own cache in real life; here they share one, which
  // holds a's copy under "a" and b's under "b", so nothing collides.
  const ok = (r) => assert.equal(r.status, 0, r.stderr + r.stdout);

  const s = hud(roots.a, ["mail", "send", "b", "Board cleanup"], env, "Fold the two boards.\n");
  ok(s);
  assert.match(s.stdout, /^sent to b: \d{8}-\d{6}-board-cleanup/m);
  const id = /(\d{8}-\d{6}-board-cleanup)/.exec(s.stdout)[1];

  ok(hud(roots.b, ["mail", "--hook"], env));
  assert.equal(hud(roots.b, ["mail", "--hook"], env).stdout, "", "nothing before a pull");

  ok(hud(roots.a, ["remote", "push"], env));
  ok(hud(roots.b, ["remote", "pull"], env));
  const hook = hud(roots.b, ["mail", "--hook"], env);
  ok(hook);
  assert.match(hook.stdout, new RegExp(`- ${id} from a`));
  const show = hud(roots.b, ["mail", "show", id], env);
  ok(show);
  assert.match(show.stdout, /Fold the two boards\./);

  ok(hud(roots.b, ["mail", "done", id, "Folded."], env));
  assert.equal(hud(roots.b, ["mail", "--hook"], env).stdout, "");

  ok(hud(roots.b, ["remote", "push"], env));
  ok(hud(roots.a, ["remote", "pull"], env));
  const list = hud(roots.a, ["mail"], env);
  ok(list);
  assert.match(list.stdout, /archived 1 handled/);
  assert.equal(fs.existsSync(path.join(roots.a, "mail", "archive", "to-b", `${id}.md`)), true);
});

test("hud mail done - reads the reply from stdin; a bare - with nothing on stdin is refused; read is show", (t) => {
  const bucket = tmp(t, "bucket");
  const env = { HUD_REMOTE_CACHE: tmp(t, "cache") };
  const roots = {};
  for (const [me, other] of [["a", "b"], ["b", "a"]]) {
    roots[me] = tmp(t, me);
    fs.writeFileSync(path.join(roots[me], "hud.toml"), `[read.${other}]\nremote = "${other}"\n`);
    fs.writeFileSync(path.join(roots[me], "hud.local.toml"), `[remote]\nurl = "file://${bucket}"\nhost = "${me}"\n`);
  }
  const ok = (r) => assert.equal(r.status, 0, r.stderr + r.stdout);
  const idOf = (r) => /sent to b: (\S+)/.exec(r.stdout)[1];
  const one = idOf(hud(roots.a, ["mail", "send", "b", "First"], env, "One.\n"));
  const two = idOf(hud(roots.a, ["mail", "send", "b", "Second"], env, "Two.\n"));
  ok(hud(roots.a, ["remote", "push"], env));
  ok(hud(roots.b, ["remote", "pull"], env));

  const read = hud(roots.b, ["mail", "read", one], env);
  ok(read);
  assert.match(read.stdout, /One\./);

  const empty = hud(roots.b, ["mail", "done", one, "-"], env, "");
  assert.notEqual(empty.status, 0, "a bare - with an empty stdin is refused");
  assert.match(empty.stderr, /stdin/);
  assert.equal(fs.existsSync(path.join(roots.b, "mail", "done", "a", `${one}.md`)), false, "nothing marked done");

  ok(hud(roots.b, ["mail", "done", one, "-"], env, "Folded both boards.\nSee the note.\n"));
  const reply = fs.readFileSync(path.join(roots.b, "mail", "done", "a", `${one}.md`), "utf8");
  assert.match(reply, /Folded both boards\.\nSee the note\./);
  assert.doesNotMatch(reply, /^-$/m);

  // A note that merely contains a dash is still taken literally.
  ok(hud(roots.b, ["mail", "done", two, "-", "and", "more"], env));
  assert.match(fs.readFileSync(path.join(roots.b, "mail", "done", "a", `${two}.md`), "utf8"), /- and more/);
});

test("hud mail with no [remote] host says so and the hook stays silent", (t) => {
  const root = tmp(t, "solo");
  const r = hud(root, ["mail"], { HUD_REMOTE_CACHE: tmp(t, "cache") });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no \[remote\] host/);
  const h = hud(root, ["mail", "--hook"], { HUD_REMOTE_CACHE: tmp(t, "cache") });
  assert.equal(h.status, 0, h.stderr);
  assert.equal(h.stdout + h.stderr, "");
});
