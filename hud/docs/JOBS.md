# Jobs

A job is anything the HUD runs on its own: a loop, the remote sync, the
server, or a command on a timer. Before jobs, each of those ran a different
way: a systemd unit per loop, another for the sync, `nohup` or a launchd
agent for the server, and hand-written units for anything else. Starting,
stopping or checking one meant knowing its unit name and the platform's
service manager, and which machine ran what was visible only in which host
had enabled which unit.

Jobs give that one noun, one verb set and one page:

```sh
hud job list                    # every job, its kind, and whether it runs here
hud job start reviews           # install the unit if needed, enable, start
hud job status [reviews]        # heartbeat, unit state, a loop's caps and spend
hud job status --json           # the same, as one document (hud.job-status/1)
hud job logs reviews [-f] [-n N]
hud job restart reviews
hud job stop reviews            # stop and disable; an act in flight finishes
hud job start --all             # every job [jobs] run lists: this machine on
hud job stop --all              # those, and any other job still running: off
hud job run reviews [--once]    # what the unit runs; rarely typed by hand
```

and a page: `/j` lists every job, `/j/<name>` shows one.

## Where a job is declared

| what | where | why there |
| --- | --- | --- |
| a loop job | `loops/<name>.json` in the tree | the loop file is the job. Job name, unit instance and the loop's state directory are one name, so they cannot drift apart |
| `remote` (kind `sync`), `mail` (kind `mail`) and `serve` (kind `serve`) | built in | every machine can run them; `[remote]` and `[serve]` configure them, as before. `mail` is the fast mail poller (`hud mail poll`, CLI.md) |
| any other job | `[jobs.<name>]` in `hud.local.toml` | it names commands, and a command path can name something private |
| which jobs run on **this** machine | `[jobs] run` in `hud.local.toml` | machine-local by design: nothing runs unless listed |

```toml
# hud.local.toml
[jobs]
run = ["reviews", "watch", "remote", "queue-board"]

[jobs.queue-board]
kind  = "command"
every = "5m"
cmd   = ["node", "~/private/producers/queue-board.mjs"]
board = "reviews/queue"

[jobs.queue-board.hours]
from = "08:00"
to   = "18:00"
days = [1, 2, 3, 4, 5]
```

`hud.local.toml` is never synced, never committed (`hud sync` refuses while
the tree's `.gitignore` lets it in) and never served: `/api/config` drops
`[jobs]` and `include` wherever they came from. `[jobs]` in the shared
`hud.toml` is ignored, and `hud job list` says so: a shared file that said
"run this loop" would have every machine claim it.

### Kinds

The set is closed. Something that is not a loop, the sync, the mail poller or
the server is a command, so a private context extends the HUD with commands and config, never
with a new kind.

| kind | runs | settings |
| --- | --- | --- |
| `loop` | `hud loop run <name>`, pass by pass | none here: the loop file is its config. A `[jobs.<name>]` for a loop may say only `kind = "loop"`; `hours` is refused because the loop owns its hours |
| `sync` | `hud remote run` | none beyond `[remote]` |
| `mail` | `hud mail poll`, the fast mail poller | none beyond `[remote]` |
| `serve` | the HUD server | none beyond `[serve]` |
| `command` | `cmd` every `every`, inside optional `hours` | `cmd` (argv, no shell, `~/` expanded, run from the tree with `HUD_ROOT` set), `every` (under 24 days: a longer wait overflows the timer), `hours` (as a loop's), `board`, `stop_grace` (default `10s`) |

With `board = "<project>/<name>"`, a command's stdout must be a
[hud.board/1](BOARDS.md) document. It is written through the same
`writeBoard` as `hud board`, which validates before it replaces anything: a
producer that prints something invalid leaves the last good board standing,
and the heartbeat says why. Without `board`, stdout goes to the job's log.

A stanza is checked on its own, as cards are: one that cannot run is kept with
its reason, shown by `list`, `status` and the page, and every other job is
unaffected. A kind that is declared but not built yet is told apart from a
typo, as with cards.

### `include`

A private repo can ship a fragment (`[jobs.*]`, `[cards.*]`) and a machine
opts in with one line:

```toml
# hud.local.toml
include = ["~/private/hud/work.toml"]
```

Files are merged in order, `hud.local.toml` last, so the machine has the last
word. Same parser, same posture: a missing file or a bad line is a warning
naming that file, and everything else loads. An included file cannot include
another, so the order is always readable in one place.

### `[jobs.env]`

Environment for **every** job on this machine: loops and their acts, and also
`remote`, `mail`, `commit`, `serve` and any command job. The runner applies it
itself, so it behaves the same under systemd, launchd or `hud job run`, and
`hud job start` rewriting a unit does not lose it.

```toml
# hud.local.toml
[jobs.env]
HUD_OPERATOR = "octo-cat"
HUD_GH_TOKEN_COMMAND = "/path/to/mint-read-token"
HUD_GH_POST_TOKEN_COMMAND = "gh auth token"
```

A loop's `act.env` can still override a value for that loop's acts. `env` is
a reserved name under `[jobs]`, like `run`. Names are upper-case, `HUD_ROOT`
is the runner's, and values are strings. A value shaped like a token (a
GitHub `ghp_`/`github_pat_` prefix, a JWT, or a long unbroken run of token
characters) is refused: this file is plain config and holds commands that
print a token, never the token. Any error refuses the whole table, and no job
runs on part of it.

Setting `HUD_GH_TOKEN_COMMAND` here makes every job's `gh` go through the
token shim (see [LOOPS.md](LOOPS.md)). Posting is then refused everywhere
until `HUD_GH_POST_TOKEN_COMMAND` is set too.

## Running

`hud job run <name>` is the only thing a unit executes. It refuses a job this
machine does not list, then runs it by kind and keeps a heartbeat in
`.generated/jobs/<name>.json`: pid and machine, when it started, and its last
run (when, its exit code or the signal that ended it, the board it wrote).
`status` and the page read the heartbeat, so they work the same with or
without a service manager. A heartbeat that says running for a pid gone from
this machine is shown as dead.

The heartbeat is served, so a failed run is described by the command's name
and how it ended (`node: exit 4`, `sh: killed by SIGTERM`, `tool: not
found`), never by its arguments: a command line can name something private,
which is why `[jobs]` is not served either. What the command printed is in
`hud job logs`.

`hud job start <name>`:

- **systemd**: installs `service/systemd/hud-job@.service` as a user unit
  once, and writes this machine's `HUD_ROOT` and `PATH` as a drop-in,
  `hud-job@<name>.service.d/hud.conf`, then enables and starts the instance.
  The template carries no job's settings and no path but `~/.local/bin/hud`
  (put there by `hud link`), so editing a job never needs a unit change.
- **launchd**: renders `service/launchd/job.plist.template` to
  `~/Library/LaunchAgents/local.hud.job.<name>.plist` with absolute paths,
  and bootstraps it. The server's own agent (`hud install`) is separate and
  unchanged.

Stopping a job never kills an act in flight: the unit stops the runner only
(`KillMode=process`; `AbandonProcessGroup` under launchd), and the next start
settles the act from its done mark, as a loop restart always has. Everything
else a runner started goes with it. A sync or serve runner passes the stop on
to its child, so a server does not outlive its job and hold the port against
the next start. A command job runs its command in its own process group and
stops the whole group, so a restart never runs a fresh pass beside the last
one's leftovers: SIGTERM first, then SIGKILL after the job's `stop_grace`, on
a stop and on a run that outlasts its `every` alike, so a command that ignores
TERM cannot outlive its runner.

### Picking up new code

A job's runner is one node process that loads its code when it starts, so
updating the checkout (a `git pull`, a fast-forward) does not reach a job
that is already running. Under a service manager a runner notices for
itself: after each cycle it compares the hud code on disk with the code it
started with, and on a difference it logs `hud code changed under <dir> ...`
and exits 0. The unit starts it again (`Restart=always`, `KeepAlive`) on the
new code, `RestartSec` or `ThrottleInterval` later. A loop waits until no
act is in flight, since an act's exit handler lives in the runner. `hud
remote run`, `hud mail poll` and `hud loop run` do the same, under a `sync`,
`mail` or `loop` job or an older unit alike. The server does not: restart
`serve` (or `hud stop`, `hud start`) to serve new code.

"Under a service manager" is read from the environment: systemd's
`INVOCATION_ID`, or a hud launchd label in `XPC_SERVICE_NAME`. Run by hand in
a terminal, nothing would start a job again, so it never exits for this.
`HUD_RESTART_ON_CODE_CHANGE=0` turns the check off and `=1` forces it on.

### What start and restart refuse

`restart` is checked like `start`: a service manager's restart starts a
stopped unit, so it is the natural retry after a refused start and must not
be a way round it.

- **A job this machine does not list.** Add it to `[jobs] run` first, so the
  config says what the machine runs.
- **The same work under an older unit.** `hud-loop@<name>` for a loop,
  `hud-remote` or `hud-sync.timer` for `remote` (on macOS, launchd agents
  named `<label>.remote` and `<label>.sync`), the server's launchd agent
  for `serve`: start names the unit and the command that stops it, and
  `hud job list` shows such a job as `runs here the old way: <unit>`
  rather than `-`, so the list says what actually runs. An old
  unit refuses while it is active, on its way up (a `Restart=always` unit
  waiting out its `RestartSec` reads `activating`) or enabled (it starts
  again at the next login), so the command to run is always `disable --now`.
  The old units keep working until you move; both at once would run the work
  twice.
  `hud-sync` committed the tree hourly, which `remote` does not do; if you
  relied on it, keep it as a command job:
  `[jobs.commit] kind = "command"`, `every = "1h"`, `cmd = ["hud", "sync"]`.
- **A loop another machine runs.** Loop state lives in the synced tree, so two
  hosts running one loop would write one state file. If a read-only store
  (`[read.<name>]`) shows the loop ticking within its `every`, start refuses
  and names the store. The rule is one host per loop; the check is only as
  fresh as that store's last pull, so a stopped machine is not proof the loop
  stopped.

### The server

With `serve` in `[jobs] run` on a machine without launchd, `hud start` and
`hud stop` are `hud job start|stop serve`, so one unit owns the server and the
two verbs cannot start a second copy beside it. If anything but the job's own
server holds the port (a server started the old way, say), starting `serve`
is refused with the holder's pid, by `hud start`, `hud job start` and `hud
job restart` alike, rather than report "serving" from the old process while
the job's server fails to bind; `hud stop` stops the job and that old server
both. On
macOS the server keeps its launchd agent; a tree that does not list `serve`
keeps the backgrounded `node server.mjs`.

## The page

`/j` is a table of every job: kind, whether it runs here, its heartbeat, a
loop's acts against its cap, a command's board, and spend today. `/j/<name>`
adds a job's facts and, for a loop, its items, one table per group: running,
queued, held (one table per hold kind), failed, deadlettered, done today, and
the rest. Each item carries its latest review run, joined on the pull request
it names the way the reviews card joins. Items from another machine's store
are listed as that machine's, read-only, with which store they came from.

The page reads `/api/job` and `/api/job/<name>`, the document `hud job status
--json` prints. The server asks no service manager, so the unit's state is
the CLI's alone, and no command line is served. While a job page is open, the
sidebar cards that list the same items (a `loop` card, the review runs) are
hidden, so an item is not shown twice side by side. The page is tables and
lists on purpose: a queue of many pull requests reads better as rows than as
graph nodes.

Nothing on the page acts. Requesting, pausing or posting changes what the
HUD may do, and is not this page's job.

## Spend

A loop's act may report what it cost. Name the field in the loop file:

```json
"act": { "cmd": ["claude", "-p", "--output-format", "json", "..."], "cost_field": "total_cost_usd" }
```

After an act exits, the loop reads the last JSON object in that act's log for
the field (dots reach into objects), records `cost_usd` on the `done`,
`failed` or `deadletter` event, and adds it to `spend` in the loop's state for
the day. A settle done later by `reap`, after a restart, reads the same log.
An act that reports nothing is counted as not reported and the event says
`"cost": "not reported"`: the page shows "not reported", never $0, because an
act that did not say what it cost did not cost nothing. A crash that loses
the log loses the cost the same way. No estimate from tokens stands in for a
missing report: tokens are not dollars, and there is no price table here.

With `caps.usd_per_day` the line reads `spend today: $X of $Y`, and the loop
holds acts that would go past it (see [LOOPS.md](LOOPS.md#spend-and-the-daily-budget)).
The budget fails closed: there, an act that reports nothing is charged the
`--max-budget-usd` it was given, marked `cost_source: "budget"` and said
apart as charged at its budget, so a lost cost cannot let the cap stop
holding. It is a ceiling, not an estimate from tokens.
Each settled act is also a line in `loops/<name>/acts.jsonl`, which
`hud loop stats <name>` reads for its 24-hour and 7-day figures.

## Several loops over one discover

Running several loops over one source is the documented pattern (`oldest.only`
in [LOOPS.md](LOOPS.md)). Two things keep them from doing one item twice:

- **Canonical item ids.** Every discover that can name the same work emits
  the same id (for a pull request, `owner/repo#N`), so the cross-loop running
  guard and a shared done mark both see the duplicate.
- **The guard is not a lock.** Two loops ticking at the same instant can both
  dispatch one item. That costs one duplicate run and is rare; the fix if it
  bites is a lease file per item id with an expiry the running act refreshes.
