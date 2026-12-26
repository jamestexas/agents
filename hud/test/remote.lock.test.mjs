// The lock that keeps one push per host and one pull per cache at a time
// (remote/lock.mjs), on its own. remote.sync.test.mjs and mail-session.test.mjs
// take it through the commands; these go at the file.
//
// The lock is for processes that want it at the same moment, and then what
// one does to the file lands between two steps of another. So the tests that
// matter most here run one process with another cutting in, at every place
// one can. Fixtures are synthetic; no pid here is a real process's but this
// one's own.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { withLock } from "../remote/lock.mjs";
import { standIns } from "./stand-ins.mjs";

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-lock-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SINCE = "2026-01-01T00:00:00.000Z";
/** The text of a lock that the process `pid` left. */
const lockOf = (pid) => JSON.stringify({ pid, token: "left", at: SINCE });
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("the lock names its owner while the owner is inside, and is gone when it leaves", async (t) => {
  const dir = path.join(tmp(t, "one"), "made", "on-demand");
  const file = path.join(dir, "push.lock");
  const got = await withLock(file, async () => {
    const held = read(file);
    assert.equal(held.pid, process.pid);
    assert.match(held.token, /^[0-9a-f]{16}$/);
    assert.ok(Math.abs(Date.parse(held.at) - Date.now()) < 60_000, `since ${held.at}`);
    assert.deepEqual(fs.readdirSync(dir), ["push.lock"], "nothing beside the lock");
    return 7;
  });
  assert.equal(got, 7, "what the work returns comes back");
  assert.deepEqual(fs.readdirSync(dir), []);

  const failing = withLock(file, async () => {
    throw new Error("the work failed");
  });
  await assert.rejects(failing, /the work failed/);
  assert.deepEqual(fs.readdirSync(dir), [], "released when the work fails, too");
});

test("two calls in one process: the second waits for the first, and gets in when it leaves", async (t) => {
  const file = path.join(tmp(t, "two"), "push.lock");
  const order = [];
  let leave;
  const first = withLock(file, () => {
    order.push("first in");
    return new Promise((res) => (leave = res));
  });
  const second = withLock(file, async () => order.push("second in"), { pollMs: 5 });
  await new Promise((res) => setTimeout(res, 40));
  assert.deepEqual(order, ["first in"], "the second is kept out while the first is inside");
  order.push("first out");
  leave();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first in", "first out", "second in"]);
  assert.equal(fs.existsSync(file), false, "and the lock is released");
});

test("a live owner's lock: refused at once with no wait, else waited for and then refused, naming the owner", async (t) => {
  const dir = tmp(t, "held");
  const file = path.join(dir, "push.lock");
  const { alive, stepping } = standIns(t);
  const OWNER = 5_000_002;
  alive.add(OWNER);
  fs.writeFileSync(file, lockOf(OWNER));
  let ran = false;
  const work = async () => {
    ran = true;
  };
  const message = `lock ${file} is held by pid ${OWNER} since ${SINCE}; is another push or pull running?`;

  // A call that waits looks again ten times a second, for up to two minutes.
  // Each look is a read: no file is written to look with.
  const ops = [];
  const refused = stepping(
    (n, op) => ops.push(op),
    () => withLock(file, work, { waitMs: 0 }),
  );
  await assert.rejects(refused, { message });
  assert.ok(ops.includes("readFileSync") && !ops.includes("write"), `looking at a held lock took: ${ops.join(", ")}`);
  const began = Date.now();
  await assert.rejects(withLock(file, work, { waitMs: 60, pollMs: 5 }), { message });
  assert.ok(Date.now() - began >= 60, "it waited its whole time first");
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(file, "utf8"), lockOf(OWNER), "the owner's lock is as it was");
  assert.deepEqual(fs.readdirSync(dir), ["push.lock"], "and waiting left nothing beside it");

  // The owner leaves while another waits: the other gets in.
  setTimeout(() => fs.rmSync(file), 30);
  await withLock(file, work, { waitMs: 5_000, pollMs: 5 });
  assert.equal(ran, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a lock that cannot be read as one is waited for and refused: never taken over, never taken for getting in", async (t) => {
  const dir = tmp(t, "odd");
  const file = path.join(dir, "push.lock");
  for (const text of ["", "{", "0", "false", "null", '""', "[]", "{}", '{"pid":"7"}', '{"pid":1.5}']) {
    const what = `a lock that reads ${JSON.stringify(text)}`;
    fs.writeFileSync(file, text);
    let ran = false;
    const refused = withLock(
      file,
      async () => {
        ran = true;
      },
      { waitMs: 0 },
    );
    await assert.rejects(refused, /is held by pid (unknown|7|1\.5) since unknown; is another push or pull running\?$/, what);
    assert.equal(ran, false, `${what}: the work ran`);
    assert.equal(fs.readFileSync(file, "utf8"), text, `${what}: it was touched`);
    assert.deepEqual(fs.readdirSync(dir), ["push.lock"], what);
  }
});

test("processes that go for the lock at one moment: one gets in, wherever each cut in on the one before", async (t) => {
  const dir = path.join(tmp(t, "race"), "locks");
  const file = path.join(dir, "push.lock");
  const { alive, stepping, as } = standIns(t);
  // No real process has a pid this high, so only `alive` says which of these run.
  const [GONE, ALSO_GONE, DYING, ...PROCESSES] = [5_000_000, 5_000_001, 5_000_002, 5_000_003, 5_000_004, 5_000_005];
  class Died extends Error {}

  /**
   * The process `pid` goes for the lock without waiting. All of that is over
   * when this returns: the process is inside by then, and stays until
   * `leave()`, or it has been refused and `ended` gives the refusal.
   */
  const goFor = (pid) => {
    const it = { pid, inside: false };
    as(pid, () => {
      const work = () => {
        it.inside = true;
        return new Promise((res) => (it.leave = res));
      };
      it.ended = withLock(file, work, { waitMs: 0 }).then(
        () => null,
        (err) => err,
      );
    });
    return it;
  };
  /**
   * A process goes for the lock and dies ahead of its `at`th file operation.
   * False if it has no such operation: then it got in, and it dies there.
   */
  const dies = (at) => {
    let died = false;
    alive.add(DYING);
    const it = stepping(
      (n) => {
        if (n < at) return;
        died = true;
        alive.delete(DYING);
        throw new Died();
      },
      () => goFor(DYING),
    );
    alive.delete(DYING);
    if (!died) assert.ok(it.inside, "alone, a process gets in");
    return died;
  };
  const leave = (files) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, pid] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), lockOf(pid));
  };
  /** The pid the file `name` in the lock's folder names, if it names one. */
  const names = (name) => {
    try {
      return read(path.join(dir, name)).pid;
    } catch {
      return undefined;
    }
  };

  let runs = 0;
  /**
   * `pids` go for the lock from what `start` leaves: the second cuts in ahead
   * of one file operation of the first, the third ahead of one of the
   * second's, and so on, for every choice of those operations. A process that
   * gets no chance to cut in goes straight after the one before it.
   */
  const everyCutIn = async (label, start, pids, { clean }) => {
    const at = pids.slice(1).map(() => 0);
    for (;;) {
      fs.rmSync(dir, { recursive: true, force: true });
      alive.clear();
      for (const pid of pids) alive.add(pid);
      start();
      const cutIn = at.map(() => false);
      const went = [];
      const go = (i) => {
        went[i] = stepping(
          (n) => {
            if (i < at.length && n === at[i]) {
              cutIn[i] = true;
              go(i + 1);
            }
          },
          () => goFor(pids[i]),
        );
        if (i < at.length && !cutIn[i]) go(i + 1);
      };
      go(0);
      runs++;

      const where = `${label}, ${pids.length} processes, cutting in ahead of operations ${at.join(" and ")}`;
      const inside = went.filter((it) => it.inside);
      assert.equal(inside.length, 1, `${where}: ${inside.length} are inside the lock`);
      const [owner] = inside;
      assert.equal(names("push.lock"), owner.pid, `${where}: the lock names its owner`);
      for (const it of went) {
        if (it === owner) continue;
        const refusal = await it.ended;
        const told = Number(/is held by pid (\d+) since/.exec(refusal?.message)?.[1]);
        assert.ok(told !== it.pid && pids.includes(told), `${where}: ${it.pid} was told: ${refusal?.message ?? refusal}`);
      }
      owner.leave();
      assert.equal(await owner.ended, null, `${where}: the owner left`);
      assert.deepEqual(
        fs.readdirSync(dir).filter((f) => clean || pids.includes(names(f))),
        [],
        `${where}: left behind after the owner left`,
      );

      let i = at.length - 1;
      while (i >= 0 && !cutIn[i]) at[i--] = 0;
      if (i < 0) return;
      at[i]++;
    }
  };

  const plain = [
    ["no lock", () => {}],
    ["a dead process's lock", () => leave({ "push.lock": GONE })],
    ["a dead process's lock, and another's right to replace it", () => leave({ "push.lock": GONE, "push.lock.takeover": ALSO_GONE })],
  ];
  for (const [label, start] of plain) await everyCutIn(label, start, PROCESSES.slice(0, 2), { clean: true });
  for (const [label, start] of plain.slice(0, 2)) await everyCutIn(label, start, PROCESSES, { clean: true });
  // A process that died part-way leaves its files as they were at that
  // moment: its own right to replace a lock if it held that, and the lock
  // itself if it was inside. Whatever it leaves, the next ones go for the lock
  // as above; only what the dead one left may remain.
  for (const [label, start] of plain.slice(0, 2)) {
    for (let at = 0; ; at++) {
      const started = () => {
        start();
        return dies(at);
      };
      fs.rmSync(dir, { recursive: true, force: true });
      alive.clear();
      const died = started();
      const how = died ? `died ahead of its operation ${at}` : "died inside the lock";
      await everyCutIn(`${label}, then a process that ${how}`, started, PROCESSES.slice(0, 2), { clean: false });
      if (!died) break;
    }
  }
  // How many there are depends on how many file operations Node's own fs
  // functions make, which changes between versions. A harness that had stopped
  // cutting in would try about ten.
  assert.ok(runs > 100, `${runs} orders were tried, which is too few to mean anything`);

  // An owner that leaves while another goes for the lock: the other gets in or
  // is told of the owner, and does not fail. What leaving does to the folder
  // is remove the owner's lock, so that is done here, ahead of each of the
  // other's operations. The owner's own leaving comes after, and by then the
  // lock that is there, if any, is not its own to remove.
  const [owner, other] = PROCESSES;
  for (let at = 0; ; at++) {
    fs.rmSync(dir, { recursive: true, force: true });
    alive.clear();
    alive.add(owner).add(other);
    const first = goFor(owner);
    assert.ok(first.inside);
    let gone = false;
    const second = stepping(
      (n) => {
        if (n !== at) return;
        gone = true;
        fs.rmSync(file);
      },
      () => goFor(other),
    );
    const where = `the owner's lock went ahead of the other's operation ${at}`;
    const refusal = second.inside ? null : await second.ended;
    if (gone) assert.ok(second.inside || refusal?.message?.includes(`is held by pid ${owner} since`), `${where}: the other was told: ${refusal?.message ?? refusal}`);
    first.leave();
    assert.equal(await first.ended, null);
    if (second.inside) {
      assert.equal(names("push.lock"), other, `${where}: the owner's leaving left the other's lock alone`);
      second.leave();
      assert.equal(await second.ended, null);
    }
    assert.deepEqual(fs.readdirSync(dir), [], where);
    if (!gone) break;
  }
});

test("a lock that could not be written is not left behind to keep the next process out", async (t) => {
  const dir = tmp(t, "full");
  const file = path.join(dir, "push.lock");
  const { stepping } = standIns(t);
  // The disk fills as the lock's text is written: its file is there by then, and empty.
  const full = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  const failed = stepping(
    (n, op) => {
      if (op === "write") throw full;
    },
    () =>
      withLock(file, async () => {}, { waitMs: 0 }).then(
        () => null,
        (err) => err,
      ),
  );
  assert.equal(await failed, full, "the failure is the caller's to see");
  assert.deepEqual(fs.readdirSync(dir), [], "and no empty lock is left");
  let ran = false;
  const next = async () => {
    ran = true;
  };
  await withLock(file, next, { waitMs: 0 });
  assert.equal(ran, true, "the next process gets in");
});

test("on a filesystem with no hard links the lock is still made, still keeps a second out, and is still taken over", async (t) => {
  const link = t.mock.method(fs, "linkSync");
  const refuse = (code) =>
    link.mock.mockImplementation(() => {
      throw Object.assign(new Error(`${code}: link`), { code });
    });
  for (const code of ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]) {
    const dir = tmp(t, "nolinks");
    const file = path.join(dir, "push.lock");
    refuse(code);
    await withLock(file, async () => {
      assert.equal(read(file).pid, process.pid, code);
      await assert.rejects(withLock(file, async () => {}, { waitMs: 0 }), new RegExp(`is held by pid ${process.pid} since`), `${code}: a live owner keeps a second out`);
    });
    assert.deepEqual(fs.readdirSync(dir), [], `${code}: nothing left behind`);
    fs.writeFileSync(file, lockOf(5_000_000));
    await withLock(file, async () => {
      assert.equal(read(file).pid, process.pid, `${code}: a dead process's lock is taken over`);
      assert.deepEqual(fs.readdirSync(dir), ["push.lock"], code);
    });
    assert.deepEqual(fs.readdirSync(dir), [], code);
  }
  // Any other refusal is a failure, not a reason to make the lock another way.
  const dir = tmp(t, "nolinks");
  refuse("EACCES");
  await assert.rejects(withLock(path.join(dir, "push.lock"), async () => {}), /EACCES/);
  assert.deepEqual(fs.readdirSync(dir), [], "and nothing is left behind");
});
