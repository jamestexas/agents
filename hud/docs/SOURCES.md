# `hud.toml` — every source, and what its panel does when it is absent

The switchboard, key by key. A source present enables its panel; a source
absent removes it, and there is no code change either way. This file is the
reference `hud init` points at when it leaves something commented out, and it
is written against the server's **consumers** — the lines in `server.mjs` and
`tree.mjs` that actually read each key — not against any particular person's
config.

Read [CLI.md](CLI.md) for the verbs and [STATUS-JSON.md](STATUS-JSON.md) for the
machine-readable state contract. `[cards.*]` — the declared-source schema that
is replacing these per-source tables, panel by panel — is [CARDS.md](CARDS.md).

## Which file, and what a bad line costs

`$HUD_ROOT/hud.toml` is canonical. `hud.config.json` is read **only** when no
readable `hud.toml` exists, so a tree copied before the migration keeps working
without a second format to maintain; a present-but-empty `hud.toml` still wins,
because "I emptied the config" is an answer rather than an absence.

`$HUD_ROOT/hud.local.toml`, when present, is read after whichever of those was
used and overrides it key by key: tables merge at every depth, values replace.
It is for what is true of one machine, or private to it, such as a backup
bucket, and it is gitignored by `hud init` and refused by `hud sync` when it is
not. A warning from it is printed with its own filename.

A missing or malformed config is an **empty** config — no sources, so no
panels. The static layer (the tree, notes, deep links) never depends on the
config being present or valid.

The parser is a TOML subset: `[table]` and `[dotted.table]` headers,
`key = "string"`, `key = 123`, `key = true`/`false`, `key = ["a", "b"]` (one
line, those three scalars, no nesting — enough for a card's `columns`), `#`
comments whole-line or trailing, and blank lines. Anything outside that — a
nested or multi-line array, an inline table, a float, a dotted bare key — is
**skipped with a warning printed once at startup**, so a typo costs you one key
rather than the whole switchboard.

## The sources

| Table / key | Type | Enabled by | Panel when absent |
| --- | --- | --- | --- |
| `[sources.board]` `url` | string | anything serving that URL | `/api/dyn/board` → **503**, `{error: "board is not configured in hud.toml"}`; synthesised into `[cards.board]`, see [CARDS.md](CARDS.md) |
| `[sources.digest]` `cmd` | string | the first token being a command on `PATH` | `/api/dyn/digest` → **503**, same shape |
| `[sources.sessions]` `root` | string, leading `~` expanded | a directory of agent sessions | `/api/sessions` → **404**; the panel does not exist |
| `[sources.sessions]` `lectio` | string URL | the graft daemon answering | sessions stay **200** with `graft: "off"` — tier 1 intact |
| `[sources.reviews]` (the table itself) | — | review runs writing `state.json` into the tree | `/api/reviews` → **404**; the panel does not exist |
| `[sources.reviews]` `root` | string, leading `~` expanded | — | defaults to `HUD_ROOT` |
| `[sources.reviews]` `glob` | string, `*` within one segment | — | defaults to `projects/*/prs/PR-*/raw/state.json` |
| `[sources] loadout` | `false` only | — (it is the off switch) | — |
| `[sources.loadout]` `claude_root` | string, `~` expanded | a non-default install to inspect | defaults to `~/.claude` |

Two things that table is deliberately precise about:

**`board` and `digest` walk a degradation ladder; `sessions`, `loadout` and
`reviews` do not.** For a proxied source, live ⇒ last snapshot (`stale: true`, still a 200)
⇒ 503 with a JSON body. That is three distinguishable states, and the
distinction is worth keeping: "configured but down" and "not configured" are
different problems with different fixes. An absent `sessions` source is neither
— it means the panel does not exist, which is why it answers 404 and the UI
renders nothing. `loadout = false` and an absent `[sources.reviews]` use that
same panel-off 404.

**An unconfigured source is never served from a snapshot.** `[sources.*]` is
the switchboard, so removing a source has to remove the panel even though
yesterday's data is still sitting in `.generated/`.

### `peers` has no key at all

This is the one source with nothing to configure, and that is not an omission.
Handles come from `peers/*.md` frontmatter (`gh:`, defaulting to the filename),
so adding a colleague is adding a file; the PR lookup shells out to `gh`, which
has to be both installed and authenticated. Neither half is something a config
line could express.

The panel is **snapshot-only by design**: the read path never shells out, so
opening the HUD cannot stall on `gh`. A refresh runs once after the server
starts listening, and again on `POST /api/refresh/peers` (the ⟳ button). Before
the first successful refresh, `/api/dyn/peers` answers **503**, `{error: "no
peers snapshot yet"}`; afterwards it is a 200 carrying `stale` and `cached_at`
so the page can say *as of* rather than *now*.

### `loadout` is on unless switched off

It reads the local filesystem and calls nothing, so the default root is enough
to make it work out of the box — there is no endpoint to configure and nothing
for `hud init` to detect. `loadout = false` under `[sources]` turns it off;
`[sources.loadout]` `claude_root` points it at a non-default install.

### `reviews` reads the tree it already serves

There is no endpoint: each review run writes a `state.json` into the content
tree, under its project's `raw/` directory, and the panel is a reader of
those files. So the table's **presence is the switch** — a bare
`[sources.reviews]` line turns the panel on with both defaults — and there is
nothing for `hud init` to probe.

```toml
[sources.reviews]
# root = "~/hud"                              # defaults to HUD_ROOT
# glob = "projects/*/prs/PR-*/raw/state.json"     # the default
```

`glob` is not a globbing library. It is split on `/`, and each segment is
either a literal name or a within-segment `*` match — so `PR-*` matches
`PR-76409` and nothing with a slash in it. The walk is the tree's own:
`readdirSync` per segment, dot-prefixed names and symlinks skipped, an
unreadable directory contributing nothing. A glob that is absolute, empty, or
carries a `.`/`..` segment is refused, and `/api/reviews` answers **503**
with the reason rather than quietly walking something else — a typo here
should read as a fault, not as "no runs".

The row's `project` is the name the **first wildcard segment** matched, which
under the default glob is the project directory. Each row carries the state
file's fields plus five the server derives: `project`, `elapsed_s` (now minus
`started` while `ended` is null, else `ended` minus `started`), `phase_seconds`
(the same arithmetic per entry of `phases`, in the file's order; a phase with
no parseable `started` is left out), `pr_url`
(`https://github.com/<repo>/pull/<pr>`, only when `repo` is `owner/name` and
`pr` is a positive integer), and `note_url` (the `/n/` tree route for the
note's path, `.md` dropped — the same rule a tree click applies). `phases`
itself is rebuilt as `{<name>: {started, ended}}`, strings or null, nothing
else, and `early` — the candidates that rested on hard evidence at phase 3
and have not yet been refuted — is served as `{count, items}` with each item
`{row, title, basis}` and an entry of another shape dropped. Running rows
sort first, then newest `started` first.

A state file may also carry a `review_state` block — who has reviewed the PR
and who is waited on — and it is the one nested object the server copies
field by field rather than whole: `authorship` (`own` or `peer`), `mine`
(`state`, `at`, `head_matches`), `humans` and `bots` (arrays of `{login,
state, at}`, bots adding an integer `findings`), and `threads` (`total`,
`unresolved`, `awaiting_me`, `awaiting_author`). A field of the wrong shape
is dropped, an entry without a string `login` is dropped, and a key the list
does not name never reaches the page. The panel renders it as four columns
after `verdict` — mine, humans, bots, threads — each `—` when the file has no
block.

A file the glob names that is **not a JSON object** is still a row:
`unreadable: true`, the path, and the parse error. A run whose state cannot
be read is a fact about the tree, not an absence from it, and the panel says
so in place rather than dropping the row. Fields the file omits render as
`—`.

Like sessions, the route is GET-only, reads live on every request, and writes
nothing — not a snapshot, not a cache. The budgets are the same shape as the
other filesystem panels: at most 200 rows served, at most 2000 files looked
at, and a state file larger than 256 KiB treated as unreadable.

**Joined into MY PRS when both sources are present.** Both tables are
synthesised into cards — `[cards.board]` with `[cards.board.join.reviews]`,
and `[cards.reviews]` — and the join is the card join described in
[CARDS.md](CARDS.md): a board row and a review run meet on the PR's canonical
URL, the row carries the run's `phase`, `verdict`, `gates`,
`probes.unavailable`, `findings`, `note_url`, `posted`, `review_state`,
`running` and `elapsed_s` and nothing else from the state file, a row that is
not a PR or whose PR no run has seen carries nothing, and the join rides the
**live** path only — never the snapshot, which stays the upstream's own bytes
under `.generated/cards/board.json`. `/api/dyn/board` keeps the old envelope
with the block under `review`; `/api/card/board` names it `reviews`. The runs
panel shows the reviews card with its declared scope, `open` — runs still
running or whose `posted` is null, the ones no board row can stand in for —
and is titled **REVIEW RUNS**; `/api/reviews` keeps `all` as its default with
no query, and any other value is a **400** on both routes.

## Top level

| Key | Type | Read by |
| --- | --- | --- |
| `ticket_url_template` | string, `{id}` substituted | the UI, through `/api/config` |

The shipped default points at a reserved documentation domain (RFC 2606), which
the UI treats **the same as unconfigured**: ticket ids render as plain chips
until a real tracker replaces it. So the placeholder is safe to commit and
obvious to spot.

`peer_pr_lookback_days` deserves a note because you will find it in older
trees: **nothing reads it.** Grepping the server, the UI, and the CLI turns up
no consumer — only two test fixtures that carry it as an inert key. It parses
and it is ignored. `hud init` does not write it, and neither should you.

## The tree's own vocabulary

Not a `hud.toml` key — but the review that prompted the section descriptions
found this written down nowhere except the code and the skill's frontmatter
templates, which is a plausible reason `status: done` drifted onto notes that
have no `status` field at all.

That is now structurally impossible rather than merely noticed. The tables
below are **generated** from [`hud-contract.mjs`](../hud-contract.mjs) by
[`hud-docgen.mjs`](../hud-docgen.mjs), and `hud docgen --check` — which the
unit suite runs — fails when they stop matching it.

**Sections.** `KNOWN_SECTIONS` fixes the order of the five the HUD knows; each
carries a one-sentence description, rendered under the heading and on its
tooltip.

<!-- @generated-begin: sections-table -->
| section | what it is |
| --- | --- |
| `projects` | Live work — one directory per project, its CONTEXT.md the brief, notes beneath it. |
| `playbooks` | Procedures worth not re-deriving: how a thing is done, written down once. |
| `peers` | One file per colleague, naming the GitHub handle whose PRs light up the peers panel. |
| `inbox` | Unfiled capture — notes taken before there was a project to put them in. |
| `archive` | Finished or parked work, kept for reference. Nothing here needs you. |

Sections are an **open set**: the five above fix the left-column order, and any
other top-level directory becomes a section too, appended alphabetically with a
fallback sentence. Kinds are the opposite — closed, and there are exactly 7.
<!-- @generated-end: sections-table -->

**Groups** exist only inside `projects`: the subdirectory *is* the group, and
its `CONTEXT.md` is the brief. Groups rank active-first, then by warmth — the
newest date any entry in the group carries — then by name. The heading shows
that date, because an order the reader cannot see explains nothing.

**Containers.** Two subdirectory names inside a project mean something, and
they are asymmetric in opposite directions — which is exactly the sort of fact
that had no home before this file had a generated one.

<!-- @generated-begin: containers-table -->
| directory | within | known to the reader? | matched at | what it means |
| --- | --- | --- | --- | --- |
| `notes/` | `projects` | **no — never heard of it** | exactly its declared depth | Where dated project entries go. Writer-side only: `projects/p/notes/x.md` and `projects/p/x.md` are the same entry to the reader. |
| `raw/` | `projects` | yes, and renders differently | any depth | Immutable drops — transcripts, exports, patches. Listed and never opened; the meta slot shows a size instead of a date. |
| `prs/` | `projects` | **no — never heard of it** | exactly its declared depth | One folder per pull request, `prs/PR-N/`: `review.md` is the current review, other notes about the PR sit beside it, and the review runs live under its `raw/`. A second review replaces `review.md`; earlier rounds are archived under `raw/runs/`. |

Those two columns are not the same claim. `notes/` means nothing to the
reader because the reader has **never heard of it** — the name appears
nowhere in `tree.mjs`, so an entry inside it and one beside it are
indistinguishable. `raw/` is the opposite: the reader knows it, matches it
at any depth, and changes how its entries display. One is an accident and
one is a decision, and a table that called both "inert" would hide that.

A path deeper than its kind's declared shape is currently **absorb**ed — and that is the known-wrong answer: the
intermediate directories vanish into the group, so the tree looks like you did
nothing. It is named here rather than left implicit so that changing it is a
declaration edit.
<!-- @generated-end: containers-table -->

**The frontmatter vocabulary.** The third column is the distinction that caused
the drift this section was written to record: it is what the reader
*substitutes when the key is absent*, which is not the same as a value the file
carries.

<!-- @generated-begin: fields-table -->
| key | type | reader assumes when absent | what it is |
| --- | --- | --- | --- |
| `title` | scalar | — | The entry's name. The reader falls back to the first heading, then the filename. |
| `date` | date | — | The day the entry is about. The reader falls back to the filename prefix, then mtime. |
| `type` | scalar | — | What kind of entry this is. The reader infers it from the path when absent. |
| `status` | scalar | `active` | Lifecycle. On a project brief it drives group rank and fold state; elsewhere it means what the author meant. |
| `tags` | list | — | Cross-cutting topics a view filters on. Not the project or PR (the path says that), a status or kind (their own fields say that), or a ticket id (`tickets`); `hud lint` reports a tag that restates one of them. |
| `repos` | list | — | owner/name — lights up the PR panels for this entry. |
| `tickets` | list | — | Ticket ids, rendered as links through hud.toml's ticket_url_template. |
| `gh` | scalar | — | A GitHub handle. Drives the peers panel's PR lookup. |
| `applies_to` | list | — | What a playbook is for — repos, or situations. |
| `last_verified` | date | — | When a playbook was last known to still work. |
| `links` | list | — | Related material. |
<!-- @generated-end: fields-table -->

**Which kind actually writes which key** — read against the column above, this
is what makes "`status` defaults to `active`" a statement about the reader
rather than a claim about the file:

<!-- @generated-begin: frontmatter-table -->
| kind | written for you | `--set` may add | refused |
| --- | --- | --- | --- |
| `note` | `title`, `date`, `type` | `status`, `tags`, `repos`, `tickets` | `title`, `date`, `type` (derived) |
| `inbox` | `title`, `date`, `type` | `status`, `tags`, `repos`, `tickets` | `title`, `date`, `type` (derived) |
| `playbook` | `title`, `type`, `last_verified` | `status`, `tags`, `repos`, `tickets`, `applies_to`, `last_verified` | `title`, `type` (derived) |
| `context` | `title` (if given), `status` | `status`, `repos`, `tickets`, `links` | `title`, `type` (derived) |
| `peer` | `gh` | `gh`, `repos` | `type` (derived) |
| `pr` | `title`, `date`, `type` | `status`, `tags`, `repos`, `tickets` | `title`, `date`, `type` (derived) |
| `raw` | — | — (nothing) | everything |
<!-- @generated-end: frontmatter-table -->

**How the facts are shown:**

| Fact | Source | Shown as |
| --- | --- | --- |
| `title` | frontmatter, else first heading, else filename | the row |
| `date` | frontmatter, else filename prefix, else mtime | the meta slot |
| `size` | the file | the meta slot, *instead of* a date, for `raw/` entries |
| `type` | frontmatter, else inferred from the path | **not badged in the tree** — it sorts briefs first |
| `status` | frontmatter, else the reader's `active` | a chip when not `active` |
| `store` | which store served it | a chip when not the writable one |
| `warn` | malformed frontmatter | a chip |

Two things worth knowing about `status`. It means **project lifecycle** on a
`CONTEXT.md`, which is the one kind that writes it — there it drives group rank
and the default fold state. On a note it means only what the author intended by
typing it, because no note template emits one. And `active` is never badged, so
an entry with no chip is the common case rather than a missing value.

**What the HUD does not detect.** Frontmatter damage earns a `warn` chip.
*Path* damage earns nothing — and the path carries at least as much contract as
the frontmatter does, since it decides an entry's type, section, group and
date. Moving a file between directories silently re-types it; renaming it
silently changes its date and breaks its permalink. An entry whose declared
`type` disagrees with its path-inferred `type` is the detectable case, and it
is the missing chip.

Entries that cannot need the reader — finished work and `raw/` files — fold
behind one summary line per group. That is why there is no `raw` chip: the
meta slot already shows a size instead of a date for exactly those entries.

## `[read.<name>]` — stores this machine reads but never writes

| Key | Type | Read by |
| --- | --- | --- |
| `path` | string, `~` expanded | `readStores()` in `tree.mjs` |
| `remote` | string, a host name under `[remote]` | `readStores()`, which reads that host's pulled cache; see [`[remote]`](#remote) |

Name exactly one of the two. A store with both is refused with a warning.

```toml
[read.work]
path = "~/stores/work"
```

One machine writes to exactly one store and may read from several. The writable
store is `HUD_ROOT` and **cannot be named here** — that keeps one fact in one
place, and it is why there is no `[store]` table. `hud sync` stages, commits and
backs up only the writable store, so a mounted store cannot be backed up to
the wrong place: sync has no knowledge that other roots exist. `hud pull` is the
mirror image: it fast-forwards the mounted stores and never reads `HUD_ROOT`.

### What a store has to look like

A store is a directory with section directories in it. Nothing else is
required, and there is no registration file — which is why `hud init --root
<path>` is the whole of creating one: it writes `HUD.md`, `index.md`, `log.md`,
a `.gitignore`, the `_hud` symlink, a `hud.toml`, and the five section
directories, then `git init`s the tree. **A local repository with no remote is
a valid store.** `init` deliberately does not create a remote; it prints the
`gh repo create` command instead, because that is outward-facing and not a
scaffold command's decision. A store with no remote is `skipped` by `hud pull`
("no upstream for `<branch>`") and read normally by everything else.

Four things about that shape are worth stating, because a mounted store puts
them in front of the union and the answer is the same in every case — they are
not content:

- **A mounted store's own `hud.toml` is inert.** Config is read from `HUD_ROOT`
  and nowhere else, so mounting a store does not import the stores *it* mounts.
  A tree whose contents depended on a config file the machine never read would
  be unexplainable from that machine.
- **Top-level files are not entries.** `HUD.md`, `index.md`, `log.md` and
  `hud.toml` sit above every section, and the walk only descends into section
  directories.
- **`_hud` is skipped by name**, so the machinery checkout a store links to
  never floods the tree. (Symlinks are also neither followed nor listed
  anywhere in the walk.)
- **A `.gitkeep`-only section adds the section and no entries.** An empty
  directory cannot survive a clone, so `init` leaves a dot-prefixed keepfile in
  each; the walk skips dotfiles, so the keepfile never renders. The section
  still appears, because sections are the union of top-level directories — that
  is why `peers` can be present with nothing under it.

What the union does:

- **Sections merge by name.** `projects/` in two stores is *one* section whose
  groups come from both, because grouping is computed after the merge.
- **Every entry carries a `store`.** Entries from the writable store are
  `local`, which is reserved: a `[read.local]` is refused with a warning rather
  than shadowing the root.
- **Collisions resolve writable-first and are reported.** The same relative path
  in two stores serves the writable copy, and the losing one is listed in the
  tree's `shadowed` array — always present, empty when there is nothing to say.
  Resolving silently would make a note that stopped being reachable look
  identical to one that never existed.
- **Mounted entries are openable**, not just listed: `/api/md` resolves across
  stores in the same order, re-checking containment against each root.

A store that is absent, unreadable, not a directory, or pointed at the writable
root is **ignored with a warning**. That is deliberate — quietly dropping it
renders a tree that looks complete and is not. `hud status` prints each
rejection as an `! ignored` row and `hud status --json` as a `stores` entry with
`status: "ignored"` and the reason, so a machine with no mounts is
distinguishable from one whose mounts all failed. The rest of the tree is
unaffected: a bad mount costs you that mount, not the sections the good stores
contributed.

### The limits, stated rather than worked around

**A read-only store cannot be written by the machine that mounts it — so
`hud new` cannot target it.** Authoring verbs write to `HUD_ROOT`, which is the
one store this machine owns, and `[read.<name>]` has no writable variant by
design: write-1:1 is what makes "which machine last touched this note" a
question with an answer. The consequence is real and has no flag — to add a
note to the store mounted as `work`, you author it on the machine that owns
that store. There is no local workaround, and inventing one (a `writable = true`
key, a `--store` flag on `hud new`) would trade the invariant for the
convenience.

**A shadowed entry is reported but not reachable.** `/api/md` resolves in the
same writable-first order as the tree, so the single path a collision leaves you
with serves the winner. `shadowed` tells you a losing copy exists, which store
it came from, and which store beat it — and that is the whole of what it can
tell you. Reading it means opening the file in that store's root directly. A
store selector on `/api/md` would make every mounted path addressable by a
client-supplied root name, which is a containment surface rather than a feature.

**Mounting a private store puts its data on this machine.** Only declining to
clone it prevents that. The guarantees here are "never writes across stores" and
"never pushes a store it does not own"; the config makes the boundary legible
rather than enforcing it.

## `[serve]`

Read by the `hud` command and by `service/install.sh`, **not** by `server.mjs`.
That indirection is worth knowing about, because it changes what two of these
keys mean:

| Key | Type | What actually consumes it |
| --- | --- | --- |
| `host` | string | The URL `hud status` prints and health-checks. **The server binds loopback literally**, so this cannot expose the HUD. |
| `port` | integer | `hud` and `install.sh` pass it to the server as `HUD_PORT`; the server itself reads only `HUD_PORT`, defaulting to 4870. |
| `label` | string | The launchd service name, which is also the plist filename. |
| `hostname` | string | Printed by `install.sh` as `/etc/hosts` guidance and nothing else. |

`HUD_ROOT`, `HUD_PORT`, `HUD_HOST` and `HUD_LABEL` in the environment win over
this table, everywhere in the HUD.

## `[remote]`

Read by `hud remote`, `hud sync`, `hud pull` and `hud status`, and **never
served by `/api/config`**. Put it in `hud.local.toml`: the URL names a private
bucket, which `hud.toml` promises never to hold.

| Key | Type | Effect |
| --- | --- | --- |
| `url` | string, `gs://<bucket>[/<path>]` or `file://<dir>` | The remote. Unset means no remote: nothing is pushed and `[read.<name>] remote` stores are ignored with a warning. |
| `host` | string, one path segment | This machine's prefix. Defaults to the hostname. |
| `auth` | `auto` (default), `adc`, `metadata` or `gcloud` | Which credential source `gs://` uses. `auto` is the order below; set `metadata` on a machine that syncs unattended, so an expired personal login there cannot stop it. |

```toml
# hud.local.toml on the workspace
[remote]
url  = "gs://<bucket>/hud"
host = "workspace"
auth = "metadata"

# hud.local.toml on the laptop
[remote]
url  = "gs://<bucket>/hud"
host = "laptop"

[read.workspace]
remote = "workspace"
```

Each machine **pushes only** `<url>/hosts/<host>/` and pulls any other host's
prefix into its cache (`$HUD_REMOTE_CACHE`, else `$XDG_CACHE_HOME/hud/remote`,
else `~/Library/Caches/hud/remote` on macOS, where Spotlight does not index it,
and `~/.cache/hud/remote` elsewhere). Write 1:1 carries over: two machines never write
the same object, so there is nothing to merge. What a push sends is the tree
walk's own view (dotfiles, `.git`, `.generated` and `_hud` are skipped, and so
are symlinks and `hud.local.toml`).

`archive_days` (optional, default 14) is how many daily git bundles of the
tree `hud remote run` keeps under `<url>/archive/<host>/`; `0` turns them off.
They carry the history the push leaves out; see
[CLI.md](CLI.md#syncing-through-a-remote).

A pull builds a complete copy beside the current one and swaps a `current`
symlink onto it, so the HUD serves the old tree or the new one and never a
mix. A pull that fails keeps the last good copy, and `hud status` marks the
store `failed` with the reason. A remote store that has never been pulled is
`not pulled`, not an empty store.

With `auth = "auto"`, `gs://` uses Google's credential order: application
default credentials (`authorized_user` only), then the metadata server, then
`gcloud auth print-access-token`. A credentials file that exists but cannot
be used is an error, not a reason to fall through to another identity: the
error names the fix (`gcloud auth application-default login`, or
`auth = "metadata"`). The
caller needs `storage.objects.{list,get,create,delete}` on the bucket.

Verbs and their output: [CLI.md](CLI.md#syncing-through-a-remote).

## `[backup]`

Read by `hud sync` and `hud status` only, and never served by `/api/config`.
Neither key set means **local-only**: sync commits and copies nothing anywhere.

| Key | Type | Effect |
| --- | --- | --- |
| `push` | boolean, default `false` | Push to the tree's git remote after each commit. A configured remote is otherwise left alone. |
| `cmd` | string | A command run after each sync, split into argv with no shell, with the tree as cwd and `HUD_ROOT` set. |

A value of the wrong type is a warning, and is treated as unset: a typo falls
back to local-only rather than to sending notes anywhere. Set either key in
`hud.local.toml` when it names anything private. Behaviour, refusals and
examples: [CLI.md](CLI.md#backing-the-content-tree-up).

## What `hud init` probes, and what it writes

`hud init` configures only what it can find, and writes everything else into
the same file as a commented stub with the reason and the fix. The probes are
the ones `hud status` already uses, asked of candidate endpoints instead of
configured ones:

| Source | Probe | Written when it fails |
| --- | --- | --- |
| `board` | does anything answer the candidate URL | commented `[sources.board]` + why |
| `digest` | is the command's first token on `PATH` | commented `[sources.digest]` + what to install |
| `sessions` | does the candidate directory exist | commented `[sources.sessions]` + where to point it |
| `sessions.lectio` | does the graft daemon answer | commented `lectio` line; sessions still configured |
| `peers` | `gh` on `PATH` **and** `gh auth status` | a comment, since there is no key — plus the `gh auth login` step |
| `loadout` | nothing to probe | never a stub; it is on by default |
| `reviews` | nothing to probe — it reads the tree | never written; add `[sources.reviews]` by hand to turn the panel on |

The reason a stub carries its own explanation, rather than this file carrying
all of them, is that a new user whose HUD comes up with four grey panels cannot
tell *broken* from *not configured* — and the config file is the one place they
are certain to look. So every grey panel has its explanation sitting next to
its own would-be config.

`init` never overwrites an existing `hud.toml`. It prints what it would have
written, diffed against what is there, and leaves the merge to you.
