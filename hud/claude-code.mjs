// claude-code.mjs: what the HUD's tools know about Claude Code itself.
//
// Where it keeps its files, what a session is called, how a hook gets into
// its settings file, and when a hook of ours does nothing. `hud mail` and
// `hud chat` both run as Claude Code hooks and both need these. They lived
// in mail.mjs, which needed them first, and chat imported mail to get them.
//
// Moved here as they were, but for one default: installHooks took mail's
// mark when given none, and now each tool names its own. mail.mjs keeps
// that default, and still exports all four, for the tests that take them
// from there.
//
// Node builtins only: this imports nothing else of the HUD's.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A session name the HUD will address mail to or file a note under. */
export const SESSION = /^[A-Za-z0-9_-]+$/;

/** Where Claude Code keeps its per-process session files. */
export function claudeDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

/**
 * The name of the Claude Code session with this id, from
 * <claude dir>/sessions/<pid>.json; null when there is none or it is not a
 * name mail can address.
 */
export function sessionName(sessionId, { dir = claudeDir() } = {}) {
  if (!sessionId) return null;
  const sdir = path.join(dir, "sessions");
  let files = [];
  try {
    files = fs.readdirSync(sdir).filter((f) => f.endsWith(".json"));
  } catch {
    return null;
  }
  for (const f of files) {
    let d;
    try {
      d = JSON.parse(fs.readFileSync(path.join(sdir, f), "utf8"));
    } catch {
      continue;
    }
    if (d?.sessionId === sessionId && typeof d.name === "string" && SESSION.test(d.name)) return d.name;
  }
  return null;
}

/**
 * Add hook commands to a Claude Code settings file, once. `mark` is the part
 * of a command that says whose it is: any existing entry whose command
 * contains it counts as installed and is left as it is, and every other hook
 * is untouched.
 * @returns {{file: string, added: string[], present: string[], text: string}}
 */
export function installHooks({ file, commands, dryRun = false, mark }) {
  let settings = {};
  let raw = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (raw != null && raw.trim()) {
    try {
      settings = JSON.parse(raw);
    } catch (err) {
      throw new Error(`${file} is not valid JSON, so it was left alone: ${err.message}`);
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(`${file} is not a JSON object, so it was left alone`);
  }
  const hooks = settings.hooks && typeof settings.hooks === "object" ? settings.hooks : (settings.hooks = {});
  const added = [];
  const present = [];
  for (const [event, spec] of Object.entries(commands)) {
    const { command, matcher = null } = typeof spec === "string" ? { command: spec } : spec;
    const list = Array.isArray(hooks[event]) ? hooks[event] : (hooks[event] = []);
    const has = list.some((e) => Array.isArray(e?.hooks) && e.hooks.some((h) => typeof h?.command === "string" && h.command.includes(mark)));
    if (has) {
      present.push(event);
      continue;
    }
    list.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] });
    added.push(event);
  }
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  if (added.length && !dryRun) {
    // Write through a symlink, keep the mode, and never leave a half file.
    let target = file;
    try {
      target = fs.realpathSync(file);
    } catch {
      // a new file
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let mode = 0o600;
    try {
      mode = fs.statSync(target).mode & 0o777;
    } catch {
      // a new file
    }
    const tmpFile = `${target}.hud-${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, text, { mode });
    fs.renameSync(tmpFile, target);
  }
  return { file, added, present, text };
}

/**
 * Whether the mail hooks stay silent in this process: HUD_MAIL=off (the
 * loop sets it on everything it starts), or a headless Claude Code session
 * (`claude -p` and the SDK report an sdk-* entrypoint; interactive ones say
 * cli, or name their app). A headless session told to arm a watch would
 * wait on it forever, never finishing its work.
 */
export function hooksOff(env = process.env) {
  if (String(env.HUD_MAIL ?? "").toLowerCase() === "off") return true;
  return /^sdk/i.test(String(env.CLAUDE_CODE_ENTRYPOINT ?? ""));
}
