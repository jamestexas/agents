# `hud/` — the work HUD

One page in three columns: a nav of your projects and sections on the left,
the markdown knowledge tree (or whatever you opened) in the middle, and on the
right panels for whatever local services you point it at. Watch-only by
construction: content routes are GET-only and tested to stay that way, and
every "do" is a link out into the tool where a human acts.

The nav lists places, not entries. A project with a note dated in the last 30
days gets a line of its own, with its count of loose ends; a done or parked
project, or one with nothing recent, folds under a single "N quiet" line. Each
section is one line with its count, and opens in the middle column. Recency is
read from the notes' own dates, never file times, which a sync or checkout
rewrites.

Both side columns are yours to arrange: ☰ and ▥ in the header hide and show
the nav and the live column, and dragging a column's inner edge resizes it
(double-click the edge for the default). A long panel scrolls inside itself so
the ones below stay in reach; ⤢ on its heading shows it in full. All of it is
kept in the browser, per reader.

**The code is here; the content is not.** This directory holds only the
machinery. Everything the HUD renders lives in a separate tree selected by
`HUD_ROOT` (default `~/hud`), along with its `hud.toml` and everything the HUD
writes back under a gitignored `$HUD_ROOT/.generated/`.

Node stdlib only — no npm packages, no build step, no `node_modules`.

**This directory is [AGPL-3.0-only](LICENSE), not Apache-2.0.** The repository
root's `LICENSE` is Apache-2.0 and does **not** cover anything under `hud/`,
and GitHub's repository label is wrong about this directory — its detector
reads only the root file and reports "Apache-2.0". Apache-2.0 code may be used
**inside** `hud/`; code from `hud/` may **not** be copied **out**. Full
statement and rationale: [docs/LICENSING.md](docs/LICENSING.md).

## Run it

Start here — you have no content tree yet, and this makes one:

```bash
hud/hud init                           # scaffold a tree + hud.toml, then follow
hud/hud init --dry-run                 # the whole plan, writing nothing
```

`init` probes for each source and configures only what is actually running on
your machine; everything it cannot find is written into `hud.toml` as a
commented stub saying why and what to install. It never overwrites an existing
`hud.toml` and never creates a git remote — see
[docs/SOURCES.md](docs/SOURCES.md).

With a tree in place:

```bash
HUD_ROOT=~/hud node hud/server.mjs     # then open http://127.0.0.1:4870
```

```bash
node --test 'hud/test/*.test.mjs'     # hermetic suite; touches no real tree
bash hud/smoke.sh                      # asserts against a real HUD_ROOT
bash hud/container-smoke.sh            # asserts against the built image; skips if absent
bash hud/service/install.sh            # optional macOS launchd agent
# Anything that runs on its own (loops, the sync, the server, timed commands)
#   is a job: list it in [jobs] run in hud.local.toml, then hud job start <name>
#   (systemd or launchd, docs/JOBS.md)
```

Or reach all of it through one command, from any directory:

```bash
hud/hud link                           # symlink onto PATH ($XDG_BIN_HOME)
hud status                             # config, service, port, upstreams, backup
hud sync                               # commit the content tree; back it up only if [backup] says
```

**New here?** → `hud/hud init`, then `hud status`: init tells you what it
found and what it left as a stub, and status prints the resolved tree, the
service state, and which upstreams are actually answering. Between them, that
is the fastest way to see what this HUD is wired to and what it is not.
To change or extend it, read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) next.

## The `hud` command

| Command | Does |
| --- | --- |
| `hud init [--root DIR] [--yes] [--dry-run]` | Scaffolds a new content tree and its `hud.toml`, configuring only the sources it can actually detect and commenting out the rest with a reason. Adds what is missing to an existing tree, never overwrites `hud.toml`, never creates a git remote. See [docs/SOURCES.md](docs/SOURCES.md). |
| `hud new <kind> [...]` | Writes one entry into the **content tree** — the only verb that authors content. Derives the destination, the date prefix, the slug and the legal frontmatter from the kind, then makes both bookkeeping appends. Refuses an illegal key, an existing destination, or a project it cannot resolve. `--dry-run`, `--json`. See [Writing into the tree](docs/CLI.md#writing-into-the-tree). |
| `hud docgen [--check\|--write]` | Regenerates the prose that describes the tree from `hud-contract.mjs`, or fails on drift. The unit suite runs `--check`. |
| `hud start` | Starts the server: the launchd service if one is installed, `hud job start serve` where `serve` is in `[jobs] run` and there is no launchd (Linux), otherwise `node server.mjs` backgrounded; idempotent. |
| `hud stop` | Stops it the same way start started it: boots the launchd service out (the plist stays, so `hud start` brings it back), or `hud job stop serve`. |
| `hud restart` | `stop`, then `start`. |
| `hud status [--json]` | Resolved `HUD_ROOT` and config file, service state and pid, port and health, which stores are mounted and which were refused, and whether each configured upstream answers. `--json` emits the same facts as one document — see [docs/STATUS-JSON.md](docs/STATUS-JSON.md). |
| `hud open [PATH]` | Opens the HUD in your browser; with a path in the tree, that entry's page. |
| `hud logs [-f] [-n N]` | Tails `$HUD_ROOT/.generated/service.log` — the file both start paths write to. |
| `hud root` | Prints the resolved `HUD_ROOT`. |
| `hud pull [--dry-run]` | Fast-forwards every read-only store; refuses any it cannot advance without losing work, and never touches the writable one. See [Pulling read-only stores](docs/CLI.md#pulling-read-only-stores). |
| `hud sync [-m MSG] [--dry-run]` | Stages and commits the **content tree** in one verb. **Local-only by default**: it pushes to the git remote only with `[backup] push = true`, and runs a backup command only with `[backup] cmd`, ideally set in the never-committed `hud.local.toml`. Never force-pushes. See [Backing the content tree up](docs/CLI.md#backing-the-content-tree-up). |
| `hud link` / `hud unlink` | Puts **this command** on your PATH, and takes it off. See [Two installs, two verbs](docs/CLI.md#two-installs-two-verbs). |
| `hud install` / `hud uninstall` | Installs and removes **the launchd service**, via `service/install.sh` / `service/uninstall.sh`; arguments passed through. |
| `hud remote push\|pull\|run\|status\|restore\|archive` | Syncs the tree through a bucket: each machine pushes to its own prefix and reads the others'. `sync` and `pull` call these when `[remote]` is set. See [Syncing through a remote](docs/CLI.md#syncing-through-a-remote). |
| `hud mail [send\|show\|read\|done\|poll\|watch]` | Mail between machines and Claude sessions, carried by the remote sync: `send` uploads at once, `poll` is the fast poller the `mail` job runs, `watch --session` wakes an idle session; `--hook` and `--install-hooks` wire it into Claude Code; bare, lists and archives. See [Mail between hosts](docs/CLI.md#mail-between-hosts). |
| `hud chat note <id>\|--install-hooks` | A note per Claude Code chat under `sessions/<host>/`, taken from its newest compaction summary, so it syncs with the tree; its hook refreshes it on every compaction and comes with `hud mail --install-hooks`. See [A note per chat](docs/CLI.md#a-note-per-chat). |
| `hud lint [--json]` | Reports tags that restate a path, status or ticket, and notes that belong in one PR folder; writes nothing. |
| `hud tidy [--apply] [--json]` | Reports what would move to `archive/`: PR folders whose pull request merged or closed, projects whose brief says done, empty PR folders. `--apply` makes those moves. See [Tidying](docs/CLI.md#tidying-finished-work-into-the-archive). |
| `hud project [<name>] [--check] [--json]` | One project put back together: its brief, its card rows, specs, notes, PR folders and loose ends. Its page is `/p/<name>`. |
| `hud loop list\|tick\|run\|status\|pending\|request\|stats\|sources` | Runs work on a cycle from a definition in the tree (`loops/<name>.json`): discover, rank by lane, act, check done, remember. Every decision is code; `tick --dry-run` prints the plan. See [docs/LOOPS.md](docs/LOOPS.md). |
| `hud job list\|start\|stop\|restart\|status\|logs\|run` | What runs on its own on this machine: every loop, the remote sync, the mail poller, the server and any `[jobs.<name>]` command, each kept going by systemd or launchd. Nothing runs unless `[jobs] run` in `hud.local.toml` lists it. See [docs/JOBS.md](docs/JOBS.md). |
| `hud mcp` | A small stdio MCP server for a supervised session: preview and post a review the HUD rendered, and close out the asks for it. See [Posting a review from a session](docs/CLI.md#posting-a-review-from-a-session). |
| `hud board validate\|render\|list\|check` | `boards.mjs` — a `hud.board/1` JSON status document under `projects/<p>/boards/`, rendered to the markdown page beside it (mermaid graph + table + provenance) with a history snapshot per changed generation. See [docs/BOARDS.md](docs/BOARDS.md). |
| `hud index` | `hud-index.mjs` — rebuilds the mache index. |
| `hud smoke` | `smoke.sh` — the integration gate against the real tree. |
| `hud test` | `node --test 'test/*.test.mjs'` — the hermetic suite. |

Upstream endpoints, the launchd label, and the port the *service* runs on all
come from `$HUD_ROOT/hud.toml`; `HUD_ROOT`, `HUD_PORT`, `HUD_HOST` and
`HUD_LABEL` override the file. `hud status` always exits 0 — it reports state
rather than asserting it.

Two keys are not read by `server.mjs` at all, and `hud.toml` cannot tell you
so: `[serve] port` reaches it only as `HUD_PORT`, and **`[serve] host` is never
read by the server** (only the URLs `hud status` and `hud new` print use it) —
the server binds `127.0.0.1` literally, so that key cannot expose the HUD. Which component consumes each key:
[docs/SOURCES.md](docs/SOURCES.md#serve).

## Further reading

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — start here to change or
  extend the HUD: how the pieces fit, where each kind of extension goes,
  which shapes are contracts, a first loop with no AI in it, and forking
- [docs/SOURCES.md](docs/SOURCES.md) — every `hud.toml` key, what tool or
  service enables it, and what each panel does when its source is absent
- [docs/CARDS.md](docs/CARDS.md) — `[cards.*]`: a panel as a declared source,
  key and join; `GET /api/card/<name>`, the kinds, and how a legacy
  `[sources.*]` config is synthesised into cards
- [docs/CLI.md](docs/CLI.md) — what each verb refuses to do, `link` vs
  `install` vs `sync`, the XDG reasoning, what `hud sync` pre-decides, and
  running one tree across several machines
- [docs/LOOPS.md](docs/LOOPS.md) — `hud loop`: definitions, lanes, caps and
  hours, held and attention, the event log, and the GitHub pull-request
  discover command
- [docs/JOBS.md](docs/JOBS.md) — `hud job`: what runs on its own, the kinds,
  systemd and launchd units, heartbeats, and how a job picks up new code
- [docs/BOARDS.md](docs/BOARDS.md) — `hud.board/1` status documents and how a
  board's page is rendered
- [docs/STATUS-JSON.md](docs/STATUS-JSON.md) — the `hud-status/v1` document,
  both closed status vocabularies, and the exit-code rule
- [docs/CONTAINER.md](docs/CONTAINER.md) — building the distroless image, the
  per-panel verdict, and which bind mounts it needs
- [docs/LICENSING.md](docs/LICENSING.md) — AGPL-3.0-only here, Apache-2.0
  everywhere else, and the one-way boundary between them
