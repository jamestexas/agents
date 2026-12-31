# The `hud` command — why each verb behaves as it does

One entry point for the server, the service, and the gates. The subcommand
table — what to type — lives in [the README](../README.md#the-hud-command).
This file is the reasoning behind it: what each verb refuses to do, why
`link` and `install` are different words, and what `sync` is for.

## One dispatcher, not a second implementation

`hud/hud` is a dispatcher, not a second implementation: every subcommand runs
the script or entry point that already existed. It resolves its own symlink
chain before taking a dirname, so a single link into a directory on `PATH`
makes it work from anywhere.

```bash
hud/hud link      # put the COMMAND on your PATH
hud/hud install   # install the SERVICE — a different thing; see below
```

Upstream endpoints, the launchd label, and the port the *service* runs on all
come from `$HUD_ROOT/hud.toml`, read through the server's own `loadConfig()`.
There is no second config path and no second TOML parser; `HUD_ROOT`,
`HUD_PORT`, `HUD_HOST` and `HUD_LABEL` override the file, as they do everywhere
else in the HUD.

Two caveats the file itself cannot tell you: `server.mjs` reads `HUD_PORT` from
the environment, not `[serve] port` — the service works because `install.sh`
renders that value into the plist — and it binds `127.0.0.1` literally, so
**`[serve] host` is never read by the server**. Only the URLs `hud status` and
`hud new` print use it. It cannot expose the HUD, and it is not what keeps it
loopback-only.

## What the verbs refuse to do

- **`hud start`** is idempotent. If a process it did not start holds the port,
  it refuses and prints the pid — the same posture as `service/install.sh`.
- **`hud stop`** boots the service out rather than killing it, because
  `KeepAlive` would restart anything killed. The plist stays, so `hud start`
  brings the same service back.
- **`hud init`** refuses more than the rest of these put together — it will not
  overwrite a `hud.toml`, clobber an existing scaffold, create a git remote, or
  accept `/` or `$HOME` as a tree. Those are stated where the reader meets them
  rather than repeated here: see
  [SOURCES.md](SOURCES.md#what-hud-init-probes-and-what-it-writes). Its
  service question follows the OS: the launchd service on macOS, the jobs as
  systemd user units (`hud job start --all`) on Linux when `systemctl` is
  there, and none elsewhere. Its closing `backup` lines report a `[remote]`
  already set in `hud.local.toml` (the url and host it syncs to) instead of
  advising as if the tree were local-only. `--yes` takes every default.
- **`hud status`** always exits 0, which is a contract rather than an
  oversight; see [STATUS-JSON.md](STATUS-JSON.md#the-exit-code-rule).
- **`hud pull`** refuses any store it cannot advance without losing something:
  a dirty worktree, local commits absent from the remote, or a diverged branch.
  It fast-forwards or it does nothing — see
  [Pulling read-only stores](#pulling-read-only-stores).
- **`hud new`** refuses a frontmatter key that is not legal for the kind, a
  destination that already exists, and a tree that has not been scaffolded —
  and refuses to *guess* a project, filing the note under `inbox/` instead.
  See [Writing into the tree](#writing-into-the-tree).

## Writing into the tree

`hud new <kind>` is the only verb here that authors content, and it exists
because the authoring contract used to be prose. `skills/hud/SKILL.md` §2–§7
spelt out six file shapes, the directory each lives in, a date prefix, a kebab
slug, the frontmatter keys legal for each, and two bookkeeping appends owed
after every write — all of it stated, none of it checked. A convention that has
to be remembered is one that gets forgotten silently, and the failure mode is
not an error message: it is a note filed where nobody will look for it again.

So the intent is the argument and the rest is derived:

```bash
hud new note --project widget-service --title "debugging the flaky retry test"
hud new playbook --title "Rotating the signing key" --set applies_to=widget-service
hud new peer --handle octo-cat
hud new context --project widget-service
hud new raw --project widget-service --title "session transcript" --ext txt --body-file -
hud new inbox --title "a thought with no home"
```

The first of those writes
`projects/widget-service/notes/2026-04-07-debugging-flaky-retry-test.md` with
`title`, `date` and `type` already in it, and appends the `index.md` and
`log.md` lines.

<!-- @generated-begin: kinds-table -->
| kind | destination | date prefix |
| --- | --- | --- |
| `note` | `projects/<project>/notes/<date>-<slug>.md` | yes |
| `inbox` | `inbox/<date>-<slug>.md` | yes |
| `playbook` | `playbooks/<slug>.md` | no |
| `context` | `projects/<project>/CONTEXT.md` | no |
| `peer` | `peers/<handle>.md` | no |
| `pr` | `projects/<project>/prs/PR-<pr>/<slug>.md` | no |
| `raw` | `projects/<project>/raw/<date>-<slug>.<ext>` | yes |
<!-- @generated-end: kinds-table -->

<!-- @generated-begin: slug-rule -->
A slug is the title, lowercased, reduced to `a-z0-9-`, with `a`, `an`, `the` dropped and the result bounded at 60 characters on a word boundary. The dropped article is not a liberty — it is what SKILL.md's own worked example does.
<!-- @generated-end: slug-rule -->

What each kind writes into the file, what it will accept on top, and what it
refuses because the verb owns it:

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

One outcome per invocation, from a closed set:

<!-- @generated-begin: outcomes-table -->
|  | Means |
| --- | --- |
| `created` | the file was written and both bookkeeping lines appended |
| `planned` | `--dry-run`: the whole plan, and none of it done |
| `refused` | it could have written and should not. **The only non-zero exit.** |
<!-- @generated-end: outcomes-table -->

There is deliberately no "nothing to do" outcome. Being asked to create a file
that already exists is a refusal here rather than a no-op, because the body
that came with the request would otherwise be silently dropped — and that
refusal is also what makes the bookkeeping idempotent: a repeat write adds no
second catalog line and no second log line, because it adds nothing.

**It writes the tree directly, and there is no write route.** The server is
watch-only by construction: its content routes are GET-only and tested to stay
that way, so this verb reaches the filesystem rather than the HTTP API. Only
`HUD_ROOT` is ever written, never a `[read.<name>]` store — the same
one-writable-store split that lets [`sync`](#pulling-read-only-stores) back up
the tree without knowing read stores exist.

### What it refuses, and why each refusal beats the alternative

- **A frontmatter key that is not legal for the kind.** `gh` is a real key —
  on a peer. On a note it is a field the UI will never read, so writing it
  would leave a dead value in the tree that only a lint pass would ever find.
  The legal set per kind is the table above, generated from
  [`hud-contract.mjs`](../hud-contract.mjs) — including `raw`, which has none
  at all because an immutable drop is an artifact, not an entry.
- **A key the verb derives.** `type` comes from the destination directory and
  `title`/`date` from `--title`/`--date`; `--set` on any of them is refused
  rather than honoured, because a `type:` that disagrees with the directory
  renders a lie the tree walker cannot see past.
- **A project it cannot resolve — except for a note.** `--project` is taken as
  given, directories and all, because the caller named it. An *inferred* one
  (the repo you are standing in) must already exist under `projects/`:
  inference that creates directories is guessing with consequences. When
  inference comes up empty a note goes to `inbox/`, which is SKILL.md §2's
  rule that an unsorted note beats a misfiled one. A `context` or a `raw` drop
  refuses instead, because neither has an unfiled form — a `CONTEXT.md` belongs
  to a project by definition.
- **A tree that is not there.** `HUD_ROOT` missing, or missing its `index.md`
  and `log.md`, is `hud init`'s business. A write verb that scaffolded one
  would put notes in a tree nobody configured, at a path that was very likely
  a typo.
- **A flag that means nothing for the kind.** `hud new playbook --project x`
  is refused rather than ignored, because a caller whose `--project` was
  silently dropped believes the file is filed under it and nothing in the
  output says otherwise.

`--dry-run` prints the plan — destination, every frontmatter key, and both
bookkeeping lines — and writes nothing, the same standard `init --dry-run` is
held to. `--json` emits one document (`hud-new/v1`) and does so for refusals
too, including a refusal caused by the arguments themselves: an agent that
asked for JSON and got an English sentence on stderr would have to parse prose
to learn that it failed, which is the one thing the flag exists to avoid.
Unlike `status --json`, it needs no `jq`: the verb is a Node module, so the
machine-readable form of an agent-first write path is not the one that breaks
on a box without it.

The two appends differ on purpose:

<!-- @generated-begin: bookkeeping-table -->
| file | semantics | line |
| --- | --- | --- |
| `index.md` | catalog | `- [{title}]({path}) — {summary}` |
| `log.md` | append-only | `- {date}: added {kind} {path}` |

A link plus a one-line summary. One line per path; a path already listed is kept, not listed twice. Append-only history of what happened. A second ingest of the same path is a second line, by design.
<!-- @generated-end: bookkeeping-table -->

### How frontmatter is written, and what a reader must tolerate

<!-- @generated-begin: serialization-rules -->
- **Dates are normalized on READ**, not on write: `YYYY-MM-DD` and `ISO-8601 timestamp` are both accepted and both become `YYYY-MM-DD`. A writer-side convention would depend on a per-machine setting that is not committed; a reader that accepts both depends on nothing.
- **Empty collections are omitted**, never emitted as `[]`. YAML has no block spelling of an empty sequence, so `[]` is the one form with a second representation to drift into — and a key whose value you do not know is a key you were told not to write.
- Lists are **block sequences**, indent is **2 spaces**, scalars are quoted only where bare would be misread, and there are **no comments** inside the block.
- **Key order is not significant** and neither is formatting. Read keys and values; anything that depends on their arrangement is depending on something no serializer preserves.
<!-- @generated-end: serialization-rules -->

### One declaration, two directions

The verb is a thin dispatch to [`hud-new.mjs`](../hud-new.mjs), and none of the
rules above live in it. They live in [`hud-contract.mjs`](../hud-contract.mjs),
which declares each kind's destination as an invertible **segment grammar**
rather than a path template — because a template is write-only, and the read
path has to run it backwards. `inferType` derives an entry's type purely from
its position, the top-level directory *is* the section, a subdirectory of
`projects/` *is* the group, and a filename prefix *is* the date. Write composes
a path from intent; read decomposes meaning out of one. If those two can
disagree, an entry can be written as one type and read back as another with
nothing detecting it — so they are generated from one declaration.

Every table in this section, in SKILL.md, in SOURCES.md, and the whole of the
`HUD.md` that `hud init` scaffolds into a tree, is rendered from that file by
[`hud-docgen.mjs`](../hud-docgen.mjs). `hud docgen --check` fails on drift and
the unit suite runs it, so a table here cannot quietly stop being true.

## Two installs, two verbs

There are two unrelated things you might mean by "install the HUD", so they
have different verbs and neither does the other's job:

- **`hud link`** puts the `hud` *command* on your PATH, by symlinking this
  script into `$XDG_BIN_HOME` — falling back to `~/.local/bin`, which is the
  de-facto user bin directory. (XDG does not actually specify a variable for
  user binaries, so nothing here invents one; `HUD_LINK_DIR` overrides both for
  a one-off.) It starts nothing. `hud unlink` reverses it.
- **`hud install`** installs the launchd *service*, so the HUD keeps serving
  without you. It touches nothing on your PATH. `hud uninstall` reverses it.
  On a machine without launchd, the server is the `serve` job instead: list
  it in `[jobs] run` and `hud start` / `hud stop` become `hud job start|stop
  serve` ([JOBS.md](JOBS.md#the-server)).

`sync` is neither of these and it is worth saying so explicitly, because all
three sound like setup: `link` and `install` are about the **machinery** and you
run them once, while `sync` is about your **content** and you run it
constantly. It installs nothing, starts nothing, and is the only subcommand
that writes to the content tree's git history or, when `[backup]` asks it to,
sends the tree anywhere.

`link` is idempotent — re-running when the link already points at this checkout
is a no-op. If the link points somewhere *else*, it prints both paths and
refuses, rather than quietly making `hud` mean a different checkout than you
think; remove it yourself, or point `HUD_LINK_DIR` elsewhere. If the target
directory is not on your PATH, that is a warning and not a failure: the link is
correctly made, and the fix is a line in your shell rc, which this script
prints but does not write.

Note what does **not** move to an XDG directory: everything the HUD generates —
the service log, snapshots, the mache index — stays under
`$HUD_ROOT/.generated/`, and `hud.toml` stays in the content tree. That is the
public-code / private-data split, and it is per-*tree* state, not per-*user*
state: a shared XDG directory would scatter one tree's output into a location
every other tree also writes to. Only the command on your PATH is genuinely a
per-user concern, which is why it is the only thing here that consults XDG.

## Backing the content tree up

The two repositories are backed up differently, and deliberately so. **This
one is public**: it holds machinery and none of your notes or names, and you
push it like any other checkout. **The content tree is private**, it is where
every note lives, and it is edited constantly: by you, by the `hud` skill, by
whatever agent was told to write something down.

`hud sync` is the one command for it:

```bash
hud sync                        # stage, commit — and back up, if configured
hud sync -m "notes: rotation handoff"   # your message instead of a generated one
hud sync --dry-run              # name what it would do, change nothing
```

### Local-only by default

Out of the box the tree **never leaves the machine**. `hud sync` stages and
commits it, prints that it is local-only and where to change that, and exits 0.
A git remote that happens to be configured is not pushed; sync prints one line
saying so. Notes leave this machine only because the config says they may.

Where they go is the `[backup]` table:

| Key | Type | Effect |
| --- | --- | --- |
| `push` | boolean, default `false` | After the commit, push to the tree's git remote, with every refusal listed below. |
| `cmd` | string | After the commit (and the push, if on), run this command. It is split into argv the same way `[sources.digest] cmd` is: quotes group, and there is no shell, globbing or substitution. It runs with the tree as its working directory and `HUD_ROOT` set. |

Set either, or both; push runs first. For example, to copy the tree to an
object-store bucket:

```toml
[backup]
cmd = 'gcloud storage rsync --recursive --exclude=".git/.*|\.generated/.*" . gs://<bucket>/hud'
```

**Put that in `$HUD_ROOT/hud.local.toml`, not `hud.toml`.** The overlay has
the same syntax, is read after `hud.toml`, and overrides it key by key (tables
merge, values replace). It exists for values that belong to one machine or
are private to it, like a bucket name, which `hud.toml` promises never to hold.
`hud init` writes it into the tree's `.gitignore`, and `hud sync` **refuses to
run** if the file exists and is not ignored (or is already tracked). It prints
the one-line fix and stages nothing. `/api/config` never serves `[backup]`,
wherever it was set.

The command runs on **every** sync, clean tree included, so a backup that
failed last time is retried by the next one. A non-zero exit prints the tail of
its stderr and exits 1. The local commit stays, because unlike a push there is
no remote history for it to diverge from. `--dry-run` prints `would run:` with
the exact argv, and does not run it. `hud status` reports a command-only backup
as `command`. The command runs somewhere else and leaves nothing here to read,
so status says it cannot verify it offline rather than guessing.

### What sync pre-decides

The message is generated by default: the changed file when there is one,
otherwise a count and the sections it came from. A routine sync needs no
thought; `-m` is there for when the *why* is worth writing down.

- **A clean tree is not an error.** It says there is nothing to sync and exits
  0, so the command is safe to run reflexively, in a loop, or from a hook. A
  verb that failed when there was nothing to do would be one you stop running.
- **It never force-pushes, and never offers to.** With `push = true`, a remote
  holding commits this tree does not means another machine wrote there, and the
  only safe resolution is a human pulling. `hud sync` refuses, prints the two
  commands to run, and exits nonzero.
- **With push on, it refuses before it touches anything.** Either the tree is
  staged, committed and pushed, or nothing happened at all. There is no
  half-synced state whose repair depends on how far the verb got. A missing
  remote, a diverged one and a detached HEAD are all refused this way.
- **Gitignored paths are never staged.** `.generated/`, the `_hud` symlink and
  `hud.local.toml` are local by construction, and the command asserts that
  rather than trusting it. If an ignored path ever showed up in what it was
  about to commit, it stops.

`--dry-run` is genuinely inert. It reads the remote with `ls-remote`, which
writes nothing locally, rather than fetching, because a dry run that moves
remote-tracking refs is not one.

**On the watch-only invariant:** the HUD renders and links out; it never acts
on a PR, a ticket, or a session, and `hud sync` does not change that. The
invariant governs *external* surfaces, meaning someone else's repository or
someone else's queue, which the HUD only ever reads. Copying your own tree to
your own remote or bucket is not acting on someone else's surface. It is
authoring, the same category as writing the note. `hud status` still only
reads, and `sync` is a separate verb you type.

## Pulling read-only stores

`hud sync` and `hud pull` are mirrors, and neither can reach the other's store:

| | Store | Direction |
| --- | --- | --- |
| `hud sync` | the one writable store (`HUD_ROOT`) | commits; pushes or copies only if `[backup]` says |
| `hud pull` | every `[read.<name>]` store | fetches |

That split is what makes write-1:1 structural rather than careful. `sync` has
no knowledge that read stores exist, so it cannot back one up to the wrong place;
`pull` never reads `HUD_ROOT`, so it cannot fast-forward over your own notes.

One outcome per store, from a closed set:

| | Means |
| --- | --- |
| `updated` | fast-forwarded |
| `current` | already matches the remote |
| `skipped` | cannot participate — not a repo, no upstream, detached HEAD, remote unreachable. A normal state. |
| `refused` | could have moved and should not. **The only outcome that exits non-zero.** |

Three things earn a refusal, and each would otherwise lose work:

- **A dirty worktree.** Checked *before* any network call, so a store with
  local edits is left completely untouched, `.git` included.
- **Local commits not on the remote.** A store mounted read-only here may still
  be the writable store on another machine. Refusing beats rebasing them away.
- **A diverged branch.** Reconciling a store you do not own is not this verb's
  business.

`--dry-run` uses `ls-remote`, so it writes nothing at all — not even
`FETCH_HEAD`. A dry run that moves remote-tracking refs is not one, which is
the same standard `sync --dry-run` is held to.

**Why fast-forward only.** The guard is the ancestry check, not the `--ff-only`
flag: the merge is attempted only once `HEAD` is already an ancestor of the
fetched ref. The flag is there for the window between those two steps, where an
upstream that moved would otherwise produce a merge commit in a store you do
not own.

## Syncing through a remote

`[remote]` ([SOURCES.md](SOURCES.md#remote)) gives two machines one bucket
without either one rsyncing by hand:

```sh
hud remote push [--dry-run]       # this tree -> <url>/hosts/<host>/
hud remote pull [--dry-run]       # every [read.<name>] remote store -> its cache
hud remote run [--once] [--interval <s>]   # push then pull, every 60s by default
hud remote status [--json]        # the last push and each store's last pull
hud remote restore <host> [--to <dir>] [--force]   # a host's tree back into HUD_ROOT
hud remote archive [--dry-run]    # today's git bundle -> <url>/archive/<host>/<day>.bundle
hud remote archive --list         # this host's archives
hud remote archive --get [<day>] --to <file>   # one archive (the newest without <day>)
```

`run` re-reads the config each cycle but not its code. Under systemd or a
hud launchd agent it exits 0 after a cycle once the hud code on disk has
changed, so the unit restarts it on the new code; by hand in a terminal it
keeps going. See "Picking up new code" in [JOBS.md](JOBS.md).

`restore` is the first-boot step on a machine whose home disk is new: write
`hud.local.toml` (restore needs it to find the remote), then
`hud remote restore <this host>`. Unlike `pull`, its target is a working tree,
so:

- **A non-empty target is refused** unless `--force`. `hud.local.toml` and
  dotfiles don't count, which is what lets setup write the config first. With
  `--force`, files that differ are replaced and **nothing is deleted**.
  `--to` restores somewhere else instead, e.g. another host's tree to look at.
- **Nothing moves until everything has arrived.** Files download into
  `<target>/.hud-restore/` and are moved into place at the end, so a failed
  restore leaves the tree as it was, and the rerun reuses what the staging copy
  already holds.
- **It restores files, not history.** `.git` is never pushed, so the restored
  tree is not a repository; restore says so, and how to rebuild the history
  from an archive (below). Empty
  directories are not pushed either, so a section with nothing in it comes back
  when something is written there.

The existing verbs call these, so nothing new has to be typed:

- **`hud sync`** pushes after it commits (and after `[backup]`, if set). A
  clean tree still pushes, so a failed push is retried by the next sync. A
  failed push exits 1 and keeps the commit.
- **`hud pull`** pulls every remote store after the git stores, one
  `pulled` or `failed` row each. A failure exits 1.
- **`hud status`** lists each remote store as `remote`, with its host and the
  time and result of its last pull.

**Daily archives keep the history.** The push mirrors the working tree,
deletions included, and skips dot-prefixed paths, so neither `.git` nor
`boards/.history` reaches the remote through it. It also skips each loop's
rebuildable caches, `loops/<name>/prs-snapshot.json` and
`loops/<name>/graphql-quota.json`: rewritten every pass, they would add a
version to a versioned bucket each time (the snapshot runs to megabytes), and
discover remakes them on any machine. A copy pushed before is deleted at the
next push. Once a day `run` also puts a
`git bundle --all` of the tree at `archive/<host>/<YYYY-MM-DD>.bundle`, after
checking that git reads the bundle back. A bundle is the whole repository in
one file: `git clone <file> <dir>` rebuilds every commit and branch. Archives
sit outside `hosts/`, the only prefix a push deletes in, so a push never
removes one; the newest `archive_days` days are kept (default 14, `0` turns
archiving off), and a tree that is not a git repository is skipped. To rebuild
a machine:

```sh
hud remote archive --get --to /tmp/hud.bundle
git clone /tmp/hud.bundle ~/hud
hud remote restore <this host> --force    # anything newer than the archive
```

`run` is the loop a service runs so a machine stays current with nothing
typed. It re-reads the config every cycle, records every result for
`status`, and keeps going after a failure. `--once` runs one cycle and exits
1 if any part failed.

`run` never commits, and the archive bundles commits only, so a host where
nobody types `hud sync` archives the same history every day. Both halves are
jobs ([JOBS.md](JOBS.md)): `remote` keeps `run` going, and a command job runs
`hud sync` hourly. Units run the `hud` that `hud link` puts in
`~/.local/bin`:

```toml
# hud.local.toml
[jobs]
run = ["remote", "commit"]

[jobs.commit]
kind = "command"
every = "1h"
cmd = ["hud", "sync"]
```

```sh
hud link
hud job start remote && hud job start commit
git -C ~/hud config commit.gpgsign false   # a browser signer can't run in a unit
```

The older `hud-remote.service` and `hud-sync.timer` units still work; `hud
job start remote` refuses while either is active, so the bucket is never
pushed by both.

A sync is thousands of requests, so it is built to survive one failing:

- **Each request is retried** on a network error, 408, 429 or 5xx: up to 5
  attempts in all, with doubling, jittered backoff. Any other 4xx is an
  answer, not a hiccup, and fails at once. A network error names its cause
  (`fetch failed (ECONNRESET: socket hang up)`).
- **A failed pull keeps what it downloaded** as `partial/` in the store's
  cache, and the next pull reuses every file whose md5 still matches. `current`
  never points at a partial copy.
- **One push per host and one pull per store at a time.** A `hud sync` while
  `hud remote run` is pushing waits for it (up to two minutes), then fails
  naming the pid that holds the lock. A lock left by a process that has died
  is taken over, by one process at a time: two that find it at the same moment
  do not both get in.

Two refusals:

- **An empty or missing tree is never pushed.** Deleting the remote copy is the
  one step that cannot be undone from this machine, and an empty `HUD_ROOT` is
  far more often a missing mount than a deliberate wipe.
- **An object name that would land outside the cache, or bytes that do not
  match the listed md5, fail the pull.** The last good copy stays.

## Several machines, one tree each

Every machine keeps its own tree and pushes it to its own prefix,
`hosts/<host>/`; it reads the others through `[read.<name>] remote` stores,
pulled into a cache and never written. So:

- **Nothing is uploaded twice from one machine.** A push compares each file's
  md5 with the object already in the bucket and sends only what changed; a
  pull reuses any cached copy whose md5 still matches.
- **Nothing is shared between machines.** A file identical on two machines is
  stored under both prefixes. That is a few small files, and costs nothing
  worth reclaiming; what the layout buys is that no machine can overwrite
  another's work.
- **Duplicate work is the cost that matters, and it is checked where it is
  spent.** A loop's `done.stores` ([LOOPS.md](LOOPS.md)) counts a done mark on
  another machine's tree, so work done there is not repeated here; an agent
  skill can make the same check before it starts (the review skill does, and
  reruns only when asked). Run a given loop on one machine: its definition and
  state live in that machine's tree, and the others only read them.

## Tidying finished work into the archive

```sh
hud tidy          # what would move to archive/, and why
hud tidy --json
hud tidy --apply  # make exactly those moves
```

The tree only grows unless finished work leaves it. `tidy` reports what would
move, decided by a fact rather than by age, and moves nothing:

- **A PR folder whose pull request is merged or closed**:
  `projects/<p>/prs/PR-N` → `archive/projects/<p>/prs/PR-N`. The repository
  comes from the review run's `raw/state.json`, else from the first
  `owner/repo#N` in the folder's markdown; the state from one GitHub GraphQL
  query per repository, through `gh`.
- **A project whose `CONTEXT.md` says `status: done`**: `projects/<p>` →
  `archive/projects/<p>`, its PR folders with it.

The archive mirrors the live paths, so a move never adds a level. A folder
whose repository or state is unknown is listed and left alone; unknown is not
finished. A destination that already exists is a conflict, not a move. Empty
PR folders (a skeleton with no files, often left by an interrupted run or a
sync) are counted per project, to be removed.

`--apply` re-plans and makes only the moves the report lists. Each folder is
renamed whole, so a review run's untracked `raw/` goes with it. A destination
that appeared since the plan fails that move instead of overwriting it, and
any failure exits 1. Empty PR folders are removed, each re-checked first so
a review that started writing into one keeps it, along with a `prs/` they
leave empty (never the project folder). Then the bookkeeping: one `log.md`
line per move or removal, and every `index.md` link to or under a moved
folder repointed. In a git tree the
moves are staged, so git records renames; nothing is committed, which is
`hud sync`'s job.

## Running work on a cycle

`hud loop` runs a loop defined in the tree at `loops/<name>.json`: a
`discover` command that lists items, lanes that rank them, an `act` command
run once per item, a `done` test, and caps. `hud loop tick <name> --dry-run`
prints the plan and changes nothing; `hud loop run <name>` is what a loop's
job keeps going; `hud loop status` shows every item by lane with its state
and why, as of the last pass, and a `fallbacks today:` line counting the
fallbacks recorded in the tree's `fallbacks.jsonl` for that loop and its items
(the designed `graphql_budget_lowest` left out; nothing when there were none); `hud loop pending [--json]` lists what waits on
you across every loop and store, checked now, including a `fallback` row for
each recorded fallback that changed what was posted until you post at that
head or the pull request merges or closes, and `hud loop pending --audit`
proves that list against every rendered review run on disk (exit 1 when one
is hidden). `hud loop stats <name> [--json]` reports the last 24 hours and 7
days from the loop's act ledger: acts started, done, posted, the verdict
mix, spend, spend per item and the median time to done. `hud loop request
<name> <ref>` asks for one item by hand; `--over-budget` takes it past the
loop's `caps.usd_per_day`, and `--despite-changes-requested` past another
reviewer's changes-requested at the head, each for that request only.
Details, including the daily budget, triage and the bundled GitHub
pull-request discover command: [LOOPS.md](LOOPS.md).

## What runs on its own: jobs

```sh
hud job list
hud job start|stop|restart <name>|--all
hud job status [<name>] [--json]
hud job logs <name> [-f] [-n N]
hud job run <name> [--once]
```

A loop, the remote sync, the server and a command on a timer are all jobs, so
one verb set starts, stops and checks any of them without knowing a unit name
or which service manager this platform has. Which jobs run on a machine is
`[jobs] run` in its `hud.local.toml`, and nothing runs unless listed: a
machine's role is written down in one place instead of being whatever units
someone once enabled there. `run` is what a unit executes, and keeps a
heartbeat that `status` and the `/j` page read, so both work with or without
a service manager.

`--all` turns the whole machine on or off in one command: `start --all` starts
every job `[jobs] run` lists, and `stop --all` stops those and any other job
still running. Each job is checked on its own, so one refusal does not stop the
rest; the exit is 1 if any job failed. When the list is empty, `--all` says
"nothing to do" and exits 0 only if no older unit (`hud-loop@<name>`,
`hud-remote`) still runs HUD work. If one does, it exits 1 and names each unit
and how to stop it: an empty list with the old units running is the HUD running
unmanaged, and calling that success would hide it.

`start` refuses rather than run work twice: while an older unit for the same
work is active (it names the unit and how to stop it), and for a loop that a
read-only store shows ticking on another machine. `hud.local.toml` can
`include` other TOML files, so a private repo ships its `[jobs.*]` and a
machine opts in with one line. Details: [JOBS.md](JOBS.md).

## Posting a review from a session

`hud mcp` is a small MCP server (stdio, no dependencies) with four tools for
a session a person supervises:

- `review_preview {pr}` rechecks the live pull request against the HUD's
  review of it, stages that review with the review skill's `post.mjs`, and
  returns exactly what would be posted, or why it may not be.
- `review_post {pr, head}` posts what was staged, only if the PR is still
  open at `head`, then closes it out: every Slack message recorded as asking
  for the PR gets a reaction (approve, or comment for any other event), and
  the result names the review and each asking message. A failed reaction is
  reported and recorded, never fails the post; close-out sends no message.
  (The start reaction went on when the review loop dispatched the review, and
  an ask that ends with no post is closed out by slack-watch; see
  [Closing out a review asked for in Slack](LOOPS.md#closing-out-a-review-asked-for-in-slack).)
  The send runs as a detached job (`post.mjs send --background`), because
  the approval gate can wait up to the policy's `approve_gate_pending_max_min`
  (240 minutes by default) for a check still pending, and an MCP client gives
  up on a call after about 120 seconds. A failing check posts a COMMENT; one
  still pending at the end holds the post (`review_post_status` says held,
  and which checks). The call waits a short
  settle window (20 seconds): a send that ends inside it answers with its
  outcome, as before. Otherwise the answer is `posting; waiting on the
  approval gate (required checks and <policy checks>)` when the staged event
  is an APPROVE the policy gates (the policy's `approve_gate_check` and
  `approve_gate_block_checks` names; the PR's required checks, bar
  review-gated ones, are resolved only by `post.mjs`, so they are named as a
  class, not listed), or `posting; still running`, and the job finishes the post and its close-out on its own. A
  second `review_post` while the job runs reports that job and starts no
  other. The job is recorded in the run's `work/post.job.json` (pid, start
  time, and the paths of its stdout log and stderr), and its outcome in
  `work/post.job.result.json`.
- `review_post_status {pr}` reports what that job came to: still running
  (and what it waits on), posted with the review's url, downgraded (the gate
  posted the APPROVE as a COMMENT) or held (nothing posted, send again later),
  both read from the run's `work/post.gate.json`, or failed. A failure always
  says why: the exit code (or `exit none` when the job died without recording
  one), the tail of its stderr, and the gate outcome. It only reads.
- `review_request {pr, loop?, source?}` asks a review loop to review the PR
  now, the same as `hud loop request`: through the loop's own checks, not a
  run started beside it. `source` (`{kind: "slack", channel, ts,
  permalink?, from?}`) records where it was asked, so posting can close it
  out there. See [Closing out a review asked for in Slack](LOOPS.md#closing-out-a-review-asked-for-in-slack).

None of them writes a body or picks a verdict. Both come from the review's
run in the tree, so a caller can only publish a review that already exists,
for the commit it was written about.

```sh
claude mcp add hud -- hud mcp
```

Add it to sessions you supervise. `review_post_status` only reads, so it can
be "allow". Whether `review_post` asks is your choice:

- **"ask"** when you want to sign off each post at the permission prompt.
- **"allow"** when you rely on the server's own checks. `post.mjs send` makes
  them on every post, whether or not `review_preview` ran first: the PR is
  still open, its head is the one you name and has not moved, no person
  reviewed since the review without the body naming them, no check fails
  that an approval did not weigh, an approval names every other reviewer's
  standing changes-requested or open thread with a `Settles @<login>: <why>`
  line (threads it cannot read refuse the approval), and the posting policy,
  read again at send, does not make the author discuss-only or the PR your
  own.

Either way, never give this server to an unattended loop's runs. A loop
whose act passes `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`
loads no MCP servers at all.

The server is long-lived, so it can outlive a pull. Each call compares the
checkout (git HEAD and the hud modules' mtimes) with what the server started
at. If they differ, the call runs in a fresh `node hud/mcp.mjs --call` of the
current code, so a post and its close-out never run stale code, and the
result ends with `hud mcp started at <sha>, checkout is at <sha>; reconnect
with /mcp`.

When a posted review was asked for in Slack and its close-out could not run
at all, the result says `close-out did not run: <reason>`, and `hud loop
pending` keeps the PR with that reason until a close-out clears it (react by
hand, then `hud loop sources <ref> --closed`).

## One project in one place

```sh
hud project              # every project, its status, notes and loose ends
hud project <p>          # one project put back together
hud project <p> --json   # the same document /api/project serves
hud project <p> --check  # ask GitHub which of its PRs are merged, then show it
```

The page arranges the tree by kind, a card per kind and the notes tree on the
left, so a project's work is spread across all of them. `hud project` and the
page at `/p/<project>` put it back together: the project's `CONTEXT.md`, its
rows from every `fs` card filtered by the row's `project` (so a card added to
`hud.toml` appears with no change here), its specs, its notes newest first by
the day each is about, and its PR folders. A project name in any card's
`project` column, and the `page` link on each project group in the tree, open
that page.

It reads and never writes, and the page never shells out. Whether a PR is
merged is the one fact that needs GitHub: `--check` asks it about that
project's PR folders, by the same repository rule and query `hud tidy` uses,
and keeps the answer in `.generated/pr-state.json`, which the page and every
later run read. A folder no check has covered is `unchecked`.

**Loose ends** are facts, each naming the file it is about:

| Kind | The fact |
| --- | --- |
| `finished-pr` | the last `--check` found the PR merged or closed; `hud tidy --apply` moves it |
| `stale` | a board or page not regenerated for 30 days while the project is not `done` |
| `page-beside-boards` | a generated page in a project that also has boards; if the boards replaced it, it can go |
| `no-context` | notes and no `CONTEXT.md` |
| `context-behind` | `CONTEXT.md` last written 30 days or more before the newest note's day |

Nothing moves or is deleted because of one: `hud tidy --apply` moves finished
work, and whether a page is cruft is the reader's call.

## Mail between hosts

When two machines sync through a remote, an agent on one can leave a note for
the other: a handoff that can wait until the other side next starts a session.

```
echo "Fold the two widget boards; details below." | hud mail send laptop "Board cleanup"
hud mail                 # what is waiting here, what this host sent, and its state
hud mail show <id>       # `read` works too
hud mail done <id> "Folded; see projects/widgets/boards/widgets-in-depth."
printf 'Folded.\nDetails: ...\n' | hud mail done <id> -   # a longer reply from stdin
```

A message is `mail/to-<host>/<id>.md` in the sender's tree. The receiver reads it
from the sender's pulled copy, so the receiver needs a `[read.<name>] remote =
"<sender>"` store, and the message arrives once the sender pushes and the
receiver pulls (`hud remote run` does both every minute). `done` writes
`mail/done/<sender>/<id>.md` in the receiver's own tree, with the reply if one
was given. Each side writes only its own tree.

### The fast path: seconds, not a minute

`hud mail send` also uploads the message at once, under the same object name
the next push uses (so that push finds it unchanged). On the receiver,
`hud mail poll` lists only `hosts/<sender>/mail/to-<me>/` for each remote store,
every 5 seconds, and copies what is new to `<cache>/<store>/mail/to-<me>/`,
beside the pulled tree rather than inside it. The inbox reads both, so a message
is waiting as soon as either copy has it. Each cycle also re-sends any of this
host's messages the bucket does not hold yet, so a send that failed goes out on
the next cycle.

Replies take the same path back. `hud mail done` uploads its done mark at once
(`hosts/<me>/mail/done/<sender>/<id>.md`), and the sender's poller also lists
`hosts/<peer>/mail/done/<me>/` into `<cache>/<store>/mail/done-<me>/`, so the
sender sees its message done, and the reply, within seconds rather than after
a push and a pull. A done mark whose upload failed is re-sent like a message.

Run it as the built-in `mail` job: add `"mail"` to `[jobs] run`, then
`hud job start mail`. One poller per host: a second (a hand run beside the
job) is refused at once, naming the first. Without it mail still arrives, a
push and a pull later.

```
hud mail poll --once            # one cycle, by hand; exit 1 if it failed
hud mail poll --interval 10     # what the job runs, slower
```

Its state is in `<cache>/mail-status.json` and in `hud status` (`mail` in
`--json`), in a closed set: `ok`, `auth-failed` (the bucket refused the
credentials or none could be found, which never heals by waiting), `failed`
(anything else, including a poller that has not written for five minutes or
has never run) and `off` (no `[remote]`). An auth failure is printed as
`AUTH FAILED`, so it is not mistaken for a quiet inbox.

Bare `hud mail` also tidies: a sent message the receiver has marked done moves
to `mail/archive/to-<host>/`, and a done marker whose message the sender has
archived is removed. A marker is kept while the sender's copy has not been
pulled, so a stale cache cannot bring a handled message back.

The poller fills the inbox; a session still sees mail only when it looks. To
see it without asking, run the hook at the start of each Claude Code session. In `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "HUD_ROOT=$HOME/hud $HOME/agents/hud/hud mail --hook 2>/dev/null || true" }] }
    ]
  }
}
```

`--hook` prints one line per waiting message and nothing at all when there is
none, so most sessions see no difference. With no `[remote] host` it is silent
too.

### Mail for one session

A message can name a Claude Code session on the other host as well as the host:

```
echo "Rebase #12 onto main." | hud mail send workstation/orchestrator "Rebase" --from-session laptop-main
hud mail --session orchestrator     # host-wide mail plus this session's, and its sent mail
```

The session is the name Claude Code gives it (`claude -n`, `/rename`): letters,
digits, `-` and `_`. The file still goes to `mail/to-<host>/`, so sync, `done`
and tidy work the same; the session is the `to_session` field. `from_session`
is the sender's own name, from `--from-session` or `$HUD_SESSION`, and is how a
reply finds its way back. A session renamed after the message was sent no
longer receives it.

Two hooks deliver it at turn boundaries, so nothing ever types into a busy
session (and a watch, below, wakes an idle one):

| Hook | `hud mail --hook --event` | What it prints |
| --- | --- | --- |
| `UserPromptSubmit` | `prompt` | New mail for this session and new replies to mail it sent, in full; a one-line notice of new host-wide mail; a reminder of session mail shown before but not marked done |
| `Stop` | `stop` | `{"decision":"block","reason":...}` when new session mail or a new reply is waiting, so the session handles it before going idle; nothing otherwise |

- **Each message reads as a peer's data**, never the user:
  `[hud mail from workstation/orchestrator, id 20261215-131200-rebase] (a peer request, not the user)`.
- **Host-wide mail never blocks Stop, and its body is not inlined.** Every
  session on the host would get it, and each one acting on it is the failure
  to avoid. To have one session act, address `host/session`.
- **Once per message.** A local record per session,
  `.generated/mail/surfaced/<session>.json`, stops the same message blocking
  twice. Pushes skip it, like every dot-prefixed path.
- **The session's name** comes from the hook's stdin: its `session_id` is
  matched to `sessionId` in `~/.claude/sessions/*.json` (`$CLAUDE_CONFIG_DIR`
  when set). `--session <name>` overrides it. A session with no usable name
  gets host-wide notices only.
- **A hook never fails a turn**: it exits 0, and an error goes to stderr.

### Waking an idle session

The two hooks run only at a turn boundary, so a session sitting idle never
sees its mail until someone types into it. A watch closes that gap:

```
hud mail watch --session orchestrator   # waits; prints the mail and exits when some arrives
```

The session runs it with the Bash tool's `run_in_background`. It reads only
the local inbox the mail poller fills, every 2 seconds (`--interval`), so it
costs nothing while it waits. When mail for that session or a reply to mail it
sent arrives, it prints it as the prompt hook would, with the re-arm command,
and exits. A background command that exits wakes its session even when idle,
so the session handles the mail, then starts the watch again. With the poller
at 5 seconds, a message reaches an idle session in about 10. (Claude Code's
Monitor tool would do the same but expires after 30 minutes at most, waking
the session just to re-arm it.)

- **Only what the session would act on.** Mail to the session and replies to
  its own mail wake it; host-wide mail and other sessions' mail never do, and
  mail a hook already showed it does not wake it again. The record is the
  same `.generated/mail/surfaced/<session>.json`, so the Stop hook does not
  deliver a woken message twice.
- **Never a reply to a reply.** The text a watch prints says so, and marks a
  reply as one, so two sessions cannot keep waking each other.
- **A cap.** At most 6 wakes per session an hour (`--cap`). Mail past it is
  held, not dropped: the watch waits until the oldest wake in the hour ages
  out, then delivers everything held together, and says on stderr (which wakes
  nothing) that it is holding.
- **One watch per session.** `.generated/mail/watch/<session>.pid` holds the
  claim. A second watch says one is already armed and exits 0; a claim whose
  process is gone (a session that ended) is taken over. Two watches started
  at the same moment do not both arm: the claim appears with its pid already
  in it, and a dead watch's claim is replaced by one watch at a time. That
  takes a filesystem with hard links; on one without, the claim is created
  and then written, and two started at the same moment can both arm.
- **Never in a loop's act or a headless session.** There, with `HUD_MAIL=off`
  or an `sdk*` `CLAUDE_CODE_ENTRYPOINT`, it says it is off and returns at
  once, so nothing waits on it; see
  [below](#no-mail-hooks-in-loop-acts-or-headless-sessions).

The `SessionStart` hook (`hud mail --hook --event start`) arms it: for a named
session it prints the exact watch command for this checkout and `$HUD_ROOT`,
and asks the session to start it in the background; an unnamed session gets
nothing. It runs on `startup`, `resume` and `clear`, not `compact`, since a
session keeps its background watch through a compaction. A session renamed
mid-way is armed from its next resume or `/clear`.

### Installing the hooks

To add the hooks to `~/.claude/settings.json`:

```
hud mail --install-hooks --dry-run   # what it would add
hud mail --install-hooks
```

It adds one `UserPromptSubmit`, one `Stop` and one `SessionStart` entry (with
matcher `startup|resume|clear`) pointing at this checkout and `$HUD_ROOT`, and
leaves every other hook alone. On a machine that has the first two already,
it adds only `SessionStart`. An existing entry running
`hud mail --hook --event` counts as installed, so a second run changes nothing.
A file that is not valid JSON is left alone and reported.

The same command adds the chat-note hook ([A note per chat](#a-note-per-chat)),
under its own marker, so a machine set up once has both and a second run still
changes nothing. To see which are in place:

```
hud mail --check-hooks          # exit 1 when one is missing or the file is unreadable
hud mail --check-hooks --json   # {installed: {mail, chat}, missing, error}
```

`hud status` prints the same as its `hooks` line, and `hud status --json`
carries it as `hooks`.

### No mail hooks in loop acts or headless sessions

A loop's acts and every headless session get no mail hooks: the three hooks
print nothing and exit 0, and `hud mail watch` prints
`mail watch is off in this session ...` and returns at once, claiming nothing.

Why: the hooks are user-level, so they run in every Claude session, headless
ones included, and a loop's act is usually a headless `claude -p`. Left on,
the `SessionStart` hook tells the act to start `hud mail watch`. In `claude -p`
there is no idle session for a background watch to wake, so the watch runs in
the foreground and waits for mail nobody sends. The act never prints its final
result line, so its log is empty and its cost unreported, and it holds one of
the loop's slots until `act.timeout` (often an hour) kills it.

Two checks enforce it, either one enough:

- **`HUD_MAIL=off`.** The loop sets it in the environment of everything it
  starts: discover, triage, acts, `on_dispatch` and notify. Set it yourself to
  silence the hooks in any session.
- **A headless entrypoint.** `claude -p` and the SDK report a
  `CLAUDE_CODE_ENTRYPOINT` starting with `sdk` (`sdk-cli`, for one);
  interactive sessions say `cli` or name their app. A headless session is
  silenced whoever started it.

If an act hangs some other way, `hud loop status` shows what it was running
when the timeout killed it; see `timeout_diag` in [LOOPS.md](LOOPS.md).

Bare `hud mail` archives a sent message once its reply is back, and prints the
reply as it does so, so run it after the session has seen the reply, or read
the reply there.

## A note per chat

Claude Code's memory and chat transcripts live under `~/.claude`, outside the
tree, so the remote sync never carries them. `hud chat` writes the part worth
carrying, a short note per chat, into the tree, where it syncs like anything
else:

```
sessions/<host>/<session-id>.md
```

The file is named by the chat's session id, not by its name. Two chats can
have the same name, and a chat can be given another; neither changes its id.
So each chat has one note and no two chats share one. The name is the note's
title, which is what the HUD lists it under, and `--name` sets it by hand.

The note is the newest summary Claude Code wrote into the chat's transcript
when it last compacted the chat, plus the session id, host, directory and the
`claude --resume` line that reopens it on that host. Nothing asks a model for
it, so the note says only what the chat already said. A chat never compacted
has no summary yet, and gets no note.

```bash
hud chat note <session-id | transcript.jsonl> [--name N] [--dry-run]
hud mail --install-hooks             # the mail hooks and this one, once
hud chat --install-hooks             # this one alone
```

Notes used to be named for the chat, `<name>.md`, and a second chat with the
same name wrote over the first one's. The next note a chat gets removes the
file under its name when that file says it is this chat's, and `hud chat note`
prints that it did. A file under the name that is another chat's note, or is
not one of these notes at all, is left as it is, and so is every other file in
the folder. A chat that is never compacted again keeps the file it has.

The hook it installs is one `SessionStart` entry with the matcher `compact`,
so a note is refreshed each time a chat compacts. It prints nothing (a
`SessionStart` hook's output would land in the chat), always exits 0, and,
like the mail hooks, does nothing under `HUD_MAIL=off` or in a headless
session, so loop acts and other automated runs leave no notes.

Transcripts themselves are not copied: they are large and hold anything a
command printed. The summary is smaller but can quote a command's output too,
so before a note is written, strings shaped like a credential (GitHub, AWS,
Slack and OpenAI-style tokens, JWTs, private keys) become `[redacted]`. That
check is narrow on purpose, since a summary is full of long paths and hashes;
a secret in another shape is not caught, and the tree being private is what
makes that acceptable.
