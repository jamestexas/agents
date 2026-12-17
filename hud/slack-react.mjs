// slack-react.mjs — the one way the HUD adds a Slack reaction: a headless,
// single-tool `claude -p` run that may call the reaction tool and nothing
// else, with a small model and a small budget. The 👀 the reviews loop adds
// when it starts a review asked for in Slack, the close-out's reaction on a
// posted review, and the settle of an ask that ended with no post all go
// through here, so the prompt, the tool grant and the reading of the answer
// live in one place.
//
// It builds the argv and reads the result; the caller runs it, so a test
// stubs the runner and nothing here reaches Slack. Every value that goes into
// the prompt is checked against a narrow shape first: a channel id, a message
// ts and an emoji name are all a reaction needs, and nothing a message said
// can ride along into the prompt.

export const REACT_TOOL = "mcp__claude_ai_Slack__slack_add_reaction";
export const REACT_BUDGET_USD = "0.05";

const CHANNEL = /^[A-Z0-9_]{2,32}$/;
const TS = /^\d{1,12}(\.\d{1,8})?$/;
const EMOJI = /^[a-z0-9_+'-]{1,64}$/;

/** Why these values cannot be reacted with, or null when they can. */
export function reactRefusal({ channel, ts, emoji }) {
  if (!CHANNEL.test(String(channel ?? ""))) return `not a Slack channel id: ${JSON.stringify(channel)}`;
  if (!TS.test(String(ts ?? ""))) return `not a Slack message ts: ${JSON.stringify(ts)}`;
  if (!EMOJI.test(String(emoji ?? ""))) return `not an emoji name: ${JSON.stringify(emoji)}`;
  return null;
}

/** The argv that adds one reaction; throws on a value reactRefusal refuses. */
export function reactArgv({ channel, ts, emoji, model = "haiku" }) {
  const refused = reactRefusal({ channel, ts, emoji });
  if (refused) throw new Error(refused);
  const prompt = `Call ${REACT_TOOL} once with channel_id "${channel}", message_ts "${ts}", emoji "${emoji}". Output only OK or the error.`;
  return ["claude", "-p", "--model", model, "--max-budget-usd", REACT_BUDGET_USD, "--allowedTools", REACT_TOOL, "--", prompt];
}

const MCP_TOOL = /^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_]{1,64}$/;

/**
 * The argv that removes one of our reactions, through `tool`: the Slack MCP
 * tool that calls reactions.remove. The Slack connector this was written
 * against exposes add_reaction and get_reactions but no remove, so no tool is
 * assumed: the caller names one (review close-out's `remove_tool`), and with
 * none, nothing is removed. Same shape as reactArgv: one tool, one call, a
 * small budget, every value checked first. Throws on a value it refuses.
 */
export function unreactArgv({ channel, ts, emoji, tool, model = "haiku" }) {
  const refused = reactRefusal({ channel, ts, emoji });
  if (refused) throw new Error(refused);
  if (!MCP_TOOL.test(String(tool ?? ""))) throw new Error(`not an MCP tool name: ${JSON.stringify(tool)}`);
  const prompt = `Call ${tool} once with channel_id "${channel}", message_ts "${ts}", emoji "${emoji}". Output only OK or the error.`;
  return ["claude", "-p", "--model", model, "--max-budget-usd", REACT_BUDGET_USD, "--allowedTools", tool, "--", prompt];
}

/**
 * Whether a run of reactArgv added the reaction: exit 0 and an answer that
 * starts with OK. Slack's "already_reacted" counts as done: the message
 * carries the reaction either way.
 */
export function reactOutcome({ status, out }) {
  const text = String(out ?? "").trim();
  if (status === 0 && /^ok\b/i.test(text)) return { ok: true, detail: "OK" };
  if (/already_reacted/i.test(text)) return { ok: true, detail: "already reacted" };
  // Removing a reaction that is not there leaves the message as wanted.
  if (/no_reaction/i.test(text)) return { ok: true, detail: "not there" };
  return { ok: false, detail: text.split("\n").pop()?.slice(0, 200) || `exit ${status}` };
}
