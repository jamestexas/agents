// The `loop` shape: one row per item a hud loop knows, as `hud loop status
// --rows` prints them (a `cmd` card). A row says which lane the item ranks in,
// what the loop last did with it and why, so the card answers "what is the
// loop doing, and what is it not doing?" without opening the loop's state.

/** The columns a card of this shape shows when it declares none. */
export const COLUMNS = Object.freeze(["lane", "status", "title", "why"]);

/** `open` hides what needs nothing: done and skipped items. */
export const SCOPES = Object.freeze(["open", "all"]);

const STATUSES = ["held", "running", "failed", "deadletter", "queued", "settling", "new", "skipped", "done"];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" && v !== "" ? v : null);

export function normalize(row) {
  if (!isObject(row) || !str(row.id) || !str(row.loop)) return null;
  const status = STATUSES.includes(row.status) ? row.status : "new";
  return {
    // A loop read from another machine's tree says so: the same name may run in both.
    loop: str(row.store) ? `${row.loop} (${row.store})` : row.loop,
    store: str(row.store),
    id: row.id,
    lane: str(row.lane) ?? "unsorted",
    status,
    title: str(row.title) ?? row.id,
    url: str(row.url),
    // The why column says both: why it waits, and any news about it.
    reason: [str(row.reason), str(row.attention)].filter(Boolean).join(" · ") || null,
    attention: str(row.attention),
    attempts: Number.isInteger(row.attempts) ? row.attempts : 0,
    session: str(row.session),
    started: str(row.started),
    finished: str(row.finished),
    next_at: str(row.next_at),
  };
}

export function inScope(item, scope) {
  return scope === "all" || !["done", "skipped"].includes(item.status);
}

/** What needs looking at first: running, then failures, then the queue; done last. */
export function compare(a, b) {
  return STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || a.loop.localeCompare(b.loop) || a.lane.localeCompare(b.lane) || a.id.localeCompare(b.id);
}
