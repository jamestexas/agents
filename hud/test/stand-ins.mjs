// Other processes, standing in for the length of a test.
//
// Two processes that go for one file at the same moment do it in some order of
// their file operations, and a test cannot wait for the unlucky order to turn
// up. With these it runs one process up to an operation of its choosing, lets
// another do anything there, and goes on: the order is the test's to pick.
import fs from "node:fs";

/**
 * Other processes, for the length of the test `t`:
 *
 * - `alive`: a made-up pid is a live process while it is in this set.
 * - `stepping(before, fn)` runs `fn` and calls `before(n, op)` ahead of its
 *   nth file operation, where another process can do anything, or this one
 *   can die by throwing. `op` is the name of the fs function. A write that
 *   creates a file is two operations, "create" and then "write", as it is for
 *   the kernel: the file is there, empty, and then it has its text.
 * - `as(pid, fn)` runs `fn` as the process `pid`.
 *
 * `stepping` and `as` cover what `fn` does before it returns: of a call that
 * waits, the part before its first wait.
 */
export function standIns(t) {
  const alive = new Set();
  const kill = process.kill;
  process.kill = (pid, signal) => (signal === 0 && alive.has(pid) ? true : kill.call(process, pid, signal));
  const real = {};
  const under = []; // one entry per call under way, the innermost last; null while its `before` runs
  const step = (op) => {
    const before = under.at(-1);
    if (!before) return;
    under.push(null);
    try {
      before(op);
    } finally {
      under.pop();
    }
  };
  for (const name of Object.keys(fs)) {
    if (!name.endsWith("Sync") || typeof fs[name] !== "function") continue;
    real[name] = fs[name];
    fs[name] = (...args) => {
      step(name);
      return real[name](...args);
    };
  }
  fs.writeFileSync = (file, data, options) => {
    step("create");
    const fd = real.openSync(file, options?.flag ?? "w");
    try {
      step("write");
      real.writeSync(fd, data);
    } finally {
      real.closeSync(fd);
    }
  };
  t.after(() => {
    Object.assign(fs, real);
    process.kill = kill;
  });
  const stepping = (before, fn) => {
    let n = 0;
    under.push((op) => before(n++, op));
    try {
      return fn();
    } finally {
      under.pop();
    }
  };
  const as = (pid, fn) => {
    const own = Object.getOwnPropertyDescriptor(process, "pid");
    Object.defineProperty(process, "pid", { ...own, value: pid });
    try {
      return fn();
    } finally {
      Object.defineProperty(process, "pid", own);
    }
  };
  return { alive, stepping, as };
}
