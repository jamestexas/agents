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

/** A session name the HUD will address mail to, or give a chat's note as its title. */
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

// `hud chat note --hook`: refreshes a chat's note in the tree after each
// compaction (chat.mjs). Here rather than there so `hud mail
// --install-hooks`, which adds it beside the mail hooks, imports no command.
export const CHAT_HOOK_MARK = "chat note --hook";

/** The chat-note hook's settings.json entry for this checkout and tree. */
export function chatHookCommands({ root, machinery }) {
  const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
  return {
    SessionStart: { matcher: "compact", command: `HUD_ROOT=${q(root)} ${q(path.join(machinery, "hud"))} ${CHAT_HOOK_MARK} >/dev/null 2>&1 || true` },
  };
}

/**
 * Which of the given marks have a hook in a Claude Code settings file: for
 * each name, true when some hook command contains its mark. A file that is
 * missing has none; one that cannot be read or parsed is an error, never a
 * silent "none".
 * @returns {{file: string, installed: Record<string, boolean>, error: string|null}}
 */
export function hooksInstalled({ file, marks }) {
  const installed = Object.fromEntries(Object.keys(marks).map((k) => [k, false]));
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return { file, installed, error: null };
    return { file, installed, error: `${file}: ${err.message}` };
  }
  const commands = [];
  for (const list of Object.values(settings?.hooks ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const e of list) for (const h of Array.isArray(e?.hooks) ? e.hooks : []) if (typeof h?.command === "string") commands.push(h.command);
  }
  for (const [k, mark] of Object.entries(marks)) installed[k] = commands.some((c) => c.includes(mark));
  return { file, installed, error: null };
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
