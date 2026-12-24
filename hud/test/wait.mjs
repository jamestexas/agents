// Waiting, in a test, for a file that something else writes.
//
// A file exists from the moment its writer opens it, and it is empty until
// the writer writes. A shell's `printf … >> file` is those two steps. So is a
// child's fs.writeFileSync, and so is a pid file. A test that waits for the
// file to exist and then reads it will now and then read nothing: the notify
// test in loop-pending.test.mjs failed that way 3 times in 96 runs on a busy
// machine. So wait for what the test goes on to read, with one of these.
import fs from "node:fs";

/** What `file` holds, and "" while there is no such file. */
const textOf = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
};

/** Whether `file` holds whole lines: text that ends in a newline. */
export const hasLine = (file) => textOf(file).endsWith("\n");

/** Whether `file` holds anything but whitespace: a value, a pid. */
export const hasText = (file) => textOf(file).trim() !== "";
