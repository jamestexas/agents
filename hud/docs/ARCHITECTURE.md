# How the HUD fits together, and where to extend it

The HUD is a handful of small pieces that share one idea: **your content is
files in a tree you own, and everything that runs is a command.** The server
only reads. Loops, jobs and the sync run code, and every decision they make
is in that code, never in a prompt. Claude is one command a loop can run,
and the Claude add-ons are optional (see [What is optional](#what-is-optional)).

This page is the map. Each piece has its own doc with the details.

## The pieces

```mermaid
flowchart LR
  subgraph tree["content tree ($HUD_ROOT)"]
    md["markdown: projects, notes,<br/>playbooks, peers, inbox"]
    loopdefs["loops/NAME.json<br/>+ loop state"]
    boards["projects/P/boards/*.json"]
    mail["mail/"]
    gen[".generated/<br/>(machine-written, not committed)"]
  end

  new["hud new"] -->|writes| md
  server["server.mjs<br/>(GET only)"] -->|reads| tree
  cards["cards: fs, http, cmd<br/>→ normaliser"] --> server
  server --> ui["the page"]

  jobs["hud job<br/>(systemd / launchd)"] --> loop["hud loop run"]
  jobs --> sync["hud remote run"]
  jobs --> poll["hud mail poll"]
  jobs --> cmd["command jobs"]
  jobs --> server

  loop -->|discover / act| ext["your commands"]
  ext -->|done mark| tree
  cmd -->|optional board| boards

  sync <-->|hosts/HOST/| bucket[("bucket:<br/>file:// or gs://")]
  poll <--> bucket
```

| piece | what it is | doc |
| --- | --- | --- |
| **content tree** | Markdown under `$HUD_ROOT`, in a git repo you own. Seven kinds of entry, declared in `hud-contract.mjs`. `hud new` writes them. `hud sync` commits them and sends them nowhere unless `[backup]` says to. `tree.mjs` finds the tree and reads its config and entries for every piece below. | [CLI.md](CLI.md#writing-into-the-tree) |
| **server and page** | `server.mjs` serves the tree and the panels. It has no write route, and a test keeps it that way. | [README](../README.md) |
| **cards** | A panel is a declared source (`fs`, `http` or `cmd`) whose rows a normaliser whitelists, served at `/api/card/<name>`. | [CARDS.md](CARDS.md), [SOURCES.md](SOURCES.md) |
| **loops** | Work on a cycle: a discover command prints items, lanes rank them, an act command runs per item, and a done mark in the tree says it worked. | [LOOPS.md](LOOPS.md) |
| **jobs** | What runs on its own: each loop, the sync, the mail poller, the server and any timed command. `[jobs] run` in `hud.local.toml` lists them, and a systemd or launchd unit keeps each one going. | [JOBS.md](JOBS.md) |
| **remote** | Several machines, one tree each. Each pushes its tree to `hosts/<host>/` in a bucket and pulls the others' trees as read-only stores. | [CLI.md](CLI.md#syncing-through-a-remote) |
| **mail** | Notes between machines and sessions. A message is a file in the sender's tree, carried by the remote. | [CLI.md](CLI.md#mail-between-hosts) |
| **boards** | A `hud.board/1` JSON status document rendered to a markdown page, usually written by a command job. | [BOARDS.md](BOARDS.md) |

### A loop pass

```mermaid
sequenceDiagram
  participant L as hud loop
  participant D as discover (your command)
  participant A as act (your command)
  participant T as tree
  L->>D: run, cwd = tree
  D-->>L: items: {id, generation, ...} as JSON
  L->>L: rank by lane, apply caps, hours and holds
  L->>T: done mark already there at this generation? skip
  L->>A: run once per dispatched item, filled from its fields
  A->>T: writes the done mark
  L->>T: state.json, events.jsonl (next pass settles)
```

The generation is what costs money: an item is acted on once per generation,
so it should change only when the act would come out differently.

### Several machines

```mermaid
flowchart LR
  a["laptop<br/>tree"] -->|push| ha["bucket hosts/laptop/"]
  b["workstation<br/>tree"] -->|push| hb["bucket hosts/workstation/"]
  ha -->|pull| cb["workstation's read-only<br/>copy of laptop"]
  hb -->|pull| ca["laptop's read-only<br/>copy of workstation"]
```

Each machine writes only its own prefix. Mail, a loop's done marks
(`done.stores`) and the page's other-machine view all read the pulled copies.

## Extend it here

Start at the top of this table. Each row down asks more of you, and only the
last group changes code in `hud/`.

| you want | do this | code change? | contract |
| --- | --- | --- | --- |
| a panel from data you already serve | a `[cards.<name>]` stanza over an existing shape | no | [CARDS.md](CARDS.md#the-schema) |
| a panel from a script | a `cmd` card whose command prints rows | no | [CARDS.md](CARDS.md#kinds) |
| a new source of work | a discover command, in any language, that prints JSON items | no | [LOOPS.md § Items](LOOPS.md#items) |
| something done to each item | an act command, plus the done mark it leaves | no | [LOOPS.md § The definition](LOOPS.md#the-definition) |
| a timed task, or a status page | a `[jobs.<name>]` command job, with `board` if it prints a `hud.board/1` | no | [JOBS.md](JOBS.md#kinds), [BOARDS.md](BOARDS.md) |
| a notice when work waits on you | `notify.cmd` on a loop | no | [LOOPS.md § The definition](LOOPS.md#the-definition) |
| a panel for a new kind of row | a normaliser in `cards/normalize/`, registered in `cards/registry.mjs` | yes | [CARDS.md § Adding a card](CARDS.md#adding-a-card) |
| a new kind of entry in the tree | a kind in `hud-contract.mjs`, then `hud docgen --write` | yes | [CLI.md § One declaration, two directions](CLI.md#one-declaration-two-directions) |
| another bucket (S3, say) | a backend for its URL scheme in `remote/backend.mjs` | yes | `remote/backend.mjs` |

What is a contract and what is not:

- **Contracts** are the documented shapes: a loop definition
  (`hud.loop/1`), an item, a card stanza, a job stanza, a board
  (`hud.board/1`) and `hud status --json` (`hud-status/v1`). Commands you
  write against these keep working.
- **Not contracts** are files the HUD writes for itself: loop state and
  events, `.generated/`, the PR snapshot, caches. Read them to debug, but
  don't build on them.

### A first loop, no AI in it

This is the whole loop: count the words in each inbox note, and count again
when a note changes. It is two shell scripts kept wherever you like (your
own repo is a good place), and one file in the tree.

`discover.sh` prints one item per note. The note's checksum is its
generation:

```sh
#!/bin/sh
for f in inbox/*.md; do
  [ -e "$f" ] || continue
  id=$(basename "$f" .md)
  gen=$(cksum < "$f" | cut -d' ' -f1)
  printf '{"id":"%s","generation":"%s","title":"%s"}\n' "$id" "$gen" "$id"
done
```

`act.sh` does the work and leaves the done mark:

```sh
#!/bin/sh
id=$1 gen=$2
mkdir -p .generated/wordcount
words=$(wc -w < "inbox/$id.md" | tr -d ' ')
printf '{"generation":"%s","words":%s}\n' "$gen" "$words" > ".generated/wordcount/$id.json"
```

`$HUD_ROOT/loops/wordcount.json`:

```json
{
  "schema": "hud.loop/1",
  "title": "Count the words in each inbox note",
  "every": "5m",
  "discover": ["sh", "/path/to/your-ext/discover.sh"],
  "act": { "cmd": ["sh", "/path/to/your-ext/act.sh", "{id}", "{generation}"], "timeout": "1m" },
  "done": { "file": ".generated/wordcount/{id}.json", "equals": { "generation": "{generation}" } }
}
```

Then:

```sh
hud loop tick wordcount --dry-run   # the plan, changing nothing
hud loop run wordcount --once       # one pass: two notes, two acts
hud loop tick wordcount --dry-run   # both "done at this generation"
```

To keep it running, add `wordcount` to `[jobs] run` in `hud.local.toml` and
run `hud job start wordcount`. Swap `act.sh` for any command, including
`claude -p`, and nothing else changes: the review loop in
[LOOPS.md](LOOPS.md#the-definition) is this same shape with a bigger
discover and an AI act.

## What is optional

The core is the tree, `hud new` and `hud sync`, the server and cards, loops,
jobs and the remote. It needs Node and git and nothing else. Everything
below is an add-on for one tool, and the core never depends on it.

| add-on | for | where |
| --- | --- | --- |
| the `hud` skill | tells a Claude Code agent how to write into the tree | `skills/hud/SKILL.md`, generated in part from `hud-contract.mjs` |
| mail hooks and `hud mail watch` | deliver mail into a Claude Code session, and wake an idle one | [CLI.md § Mail between hosts](CLI.md#mail-between-hosts) |
| `hud mcp` | lets a supervised session preview and post a review the HUD rendered | [CLI.md § Posting a review from a session](CLI.md#posting-a-review-from-a-session) |
| `mod/*` | Claude Code mods: a receipts ledger and a pending-reviews band | each mod's README |
| `loops/github-prs.mjs`, `loops/slack-watch.mjs` | bundled discover commands for GitHub (through `gh`) and Slack | [LOOPS.md § Bundled discover commands](LOOPS.md#bundled-discover-commands) |

## Forking it

- **Content and private config never go in this repo.** The tree lives at
  `$HUD_ROOT`. Anything specific to one machine or one employer (a bucket,
  tokens, a work repo's queries) goes in `$HUD_ROOT/hud.local.toml`, which
  overrides `hud.toml` key by key, and which `hud sync` refuses to commit.
- **Extend through commands first.** Discover, act, notify, `cmd` cards and
  command jobs cover most needs with no change to `hud/`. They can live in
  your own repository, in any language.
- **Change `hud/` only for what a command cannot do**: a new card shape,
  content kind, backend or job kind. Then run `node --test
  'hud/test/*.test.mjs'` (hermetic, so it never touches your tree) and
  `hud docgen --check`. A test fails if a verb or job kind is missing from
  the README, `--help` or [JOBS.md](JOBS.md).
- **Share through a module, not through a tool.** `tree.mjs` says where the
  tree is, what its config holds, and what entries and stores are in it.
  `claude-code.mjs` holds what the hooks know about Claude Code,
  `jobs-config.mjs` what a job is and the heartbeat it keeps,
  `remote/config.mjs` what a `[remote]` table may say, and `loop/` a
  loop's definition and state. A command with something to share keeps it
  in a module beside it: `boards-format.mjs` for `hud board`,
  `project-inventory.mjs` for `hud project`. A command imports those, and
  nothing imports a command: `test/imports.test.mjs` lets only what starts
  the server import `server.mjs`. The same test keeps the server from
  loading anything that runs a job or a loop, and any modules from
  importing each other in a circle. It also keeps `hud job` from loading
  what runs a job (`jobs-run.mjs`) until a job is run, so asking for
  status loads no runner. Importing the server for one config value is how
  a mail hook came to load all of it.
- **Keep `hud/` self-contained.** It imports only Node builtins and its own
  modules. It is AGPL-3.0-only, unlike the rest of the repository; see
  [LICENSING.md](LICENSING.md) for what that means for a fork you share.
