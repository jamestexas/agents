# The review-queue board

`scripts/review-queue.mjs` turns what the review loop and the review runs
know into one HUD board, `projects/<project>/boards/review-queue.json`: a row
per pull request that wants the operator today.

| Stage | When |
| --- | --- |
| needs your OK | a run rendered a verdict at the pull request's current head and nothing is posted there |
| approve when green | the run says APPROVE, but the operator's posted review at the head is a COMMENT (a hold while checks are red) |
| running | the loop is running a review of it |
| queued | the loop has it queued or requested, or an ask names it and no review is posted |
| held on you | the loop holds it waiting on the operator |
| posted today | a review was posted today, through the post tool or by hand |

Inputs: `hud loop status --rows`, `loops/<loop>/requests.jsonl`, every
`projects/*/prs/*/raw/state.json`, `projects/<project>/asks.jsonl`, and one
GraphQL call per 50 pull requests for their state, head and the operator's
reviews. A review posted by hand counts as posted: the check is
`posted-at-head.mjs`'s `postedAtHead`, the same one the post tool and the
HUD's preview use. Closed and merged pull requests leave the board.

When an input cannot be read, the board says so rather than looking complete.
A failed `hud loop status`, `gh` call or unreadable ledger line adds an
**Incomplete** note naming what is missing, and the matching `sources` entry
loses its `at`, so the page does not claim a fresh read. A pull request
GitHub did not answer for is shown with its stage marked `(PR state
unknown)`: it may be merged, and it is never read as open. An empty board,
nothing waiting, is valid and renders as such.

## Running it

```bash
node ~/agents/skills/review/scripts/review-queue.mjs write [--root ~/hud] [--project reviews] [--loop reviews] [--hud-url http://127.0.0.1:4870]
```

`write` checks the board's shape with builtins, writes it atomically, and
refuses an invalid one, so a bad run leaves the last good board standing.
Follow it with `hud board render <project>/review-queue` for the HUD's full
schema check, the page and a history snapshot.

`print` writes the board to stdout instead, for a HUD `command` job, which
validates and writes it through the HUD's own board writer:

```toml
[jobs.review-queue]
kind  = "command"
every = "5m"
cmd   = ["node", "~/agents/skills/review/scripts/review-queue.mjs", "print"]
board = "reviews/review-queue"
```

Or a systemd user timer:

```ini
# ~/.config/systemd/user/hud-board-review-queue.service
[Service]
Type=oneshot
Environment=HUD_ROOT=%h/hud
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env node %h/agents/skills/review/scripts/review-queue.mjs write
ExecStartPost=%h/.local/bin/hud board render reviews/review-queue

# ~/.config/systemd/user/hud-board-review-queue.timer
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
```

The script needs a subcommand: run bare, it prints its usage and writes
nothing.

## Reading the reviews loop's PR snapshot

The HUD's GitHub discover keeps a snapshot of its last pass,
`<HUD_ROOT>/loops/<loop>/prs-snapshot.json` (its format is in the HUD's
`docs/LOOPS.md`, "The PR snapshot"). Name it, and the board stands on it
instead of asking GitHub again about the pull requests the loop just read:

```toml
[jobs.review-queue]
kind  = "command"
every = "5m"
cmd   = ["node", "~/agents/skills/review/scripts/review-queue.mjs", "print",
         "--pr-snapshot", "~/hud/loops/reviews/prs-snapshot.json"]
board = "reviews/review-queue"
```

or `Environment=REVIEW_PR_SNAPSHOT=%h/hud/loops/reviews/prs-snapshot.json`
in the systemd unit. `--pr-snapshot-max-age <minutes>`
(`REVIEW_PR_SNAPSHOT_MAX_AGE`, default 10: twice a 5-minute loop's `every`)
is how old, by the snapshot's own `at`, it may be. Fresh, it answers for
every pull request it shows merged or closed, or whose last read is as of
its latest update, and supplies your login; GitHub is asked only about the
rest. Stale, missing, broken or not named: every pull request is read live,
as before. The board is the same for the same pull-request state either way.
The file is read as JSON data; the script imports nothing from the HUD, so
the license line between the two is not crossed.
