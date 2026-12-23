# Loops

A loop runs work on a cycle: it finds what needs doing, does the most important
of it, checks that it got done, and remembers, so the next pass acts only on
what changed. `hud loop` is the engine; what a loop does is up to its
definition.

Every decision a loop makes is code: what to pick, whether it worked, when to
retry and when to give up. The act it runs may be an agent. The loop around
it is not, so it never stops because something felt finished.

New to loops? [A first loop, no AI in it](ARCHITECTURE.md#a-first-loop-no-ai-in-it)
is the whole engine in two shell scripts and one file. This page is the
reference; its examples are the bundled pull-request review loop.

## A pass

```
discover ──► items ──► plan ──► dispatch ──► act ──► done? ──► state + events
                        ▲                                         │
                        └───────────── next pass ◄────────────────┘
```

1. **Reap.** Settle any act whose process is gone, from its done mark. A pid
   counts only on the machine and boot that recorded it, and only within the
   act's timeout: a state restored onto a new machine, or read after a reboot,
   settles its acts rather than waiting on whatever process now has their pid.
2. **Discover.** Run the `discover` command; it prints the candidate items.
3. **Plan.** Rank and filter, without side effects (`--dry-run` stops here).
4. **Dispatch.** Start `act` for each item the plan picked.
5. **Record.** Write the state and append to the event log.

An item is any JSON object with an `id` and a `generation`. The generation is
the item's version: an item whose generation was already done is not acted on
again, and when the generation changes, it is new work. That is what makes a
pass cheap and what makes a loop safe to run often.

## The definition

A loop is content, so it lives in the tree beside everything else:
`$HUD_ROOT/loops/<name>.json`, schema `hud.loop/1`.

```json
{
  "schema": "hud.loop/1",
  "title": "Pull requests waiting on me",
  "every": "20m",
  "hours": { "days": [1, 2, 3, 4, 5], "from": "09:00", "to": "17:00", "tz": "America/Denver" },
  "quiet": "15m",
  "caps": { "per_day": 20, "concurrent": 2, "attempts": 2 },
  "lanes": [
    { "name": "project-one", "match": { "paths": ["services/one/"], "tickets": ["ONE-*"] } },
    { "name": "project-two", "match": { "repos": ["org/two"] } }
  ],
  "discover": [
    "node", "{machinery}/loops/github-prs.mjs",
    "--query", "is:open is:pr review-requested:@me archived:false", "--weight", "2",
    "--query", "is:open is:pr reviewed-by:@me archived:false",
    "--skip-reviewed-at-head", "--bot-max-lines", "100"
  ],
  "act": {
    "cmd": ["claude", "-p", "/your-skill {url}", "--session-id", "{session}",
            "--permission-mode", "auto", "--max-budget-usd", "15"],
    "cwd": "~/src/your-repo",
    "timeout": "60m"
  },
  "done": {
    "file": "projects/*/prs/PR-{number}/raw/state.json",
    "equals": { "head": "{head}", "phase": ["rendered", "posted"] },
    "not": { "verdict": "PRELIMINARY" },
    "awaiting": { "equals": { "phase": "rendered" }, "reason": "rendered {verdict} at {head}, not posted" },
    "stores": true
  }
}
```

`@me` in a query, and "mine" everywhere the discoverer decides it (review
requests, my last review, replies since), is the login the GitHub token
belongs to. When the token is an app's rather than yours, set `HUD_OPERATOR`
to your login in the job's environment (`[jobs.env]` in `hud.local.toml`, [JOBS.md](JOBS.md)): every GraphQL `viewer` then reads as
that login, and each `:@me` qualifier in a query is rewritten to it. The
review scripts read the same variable, so put it in `act.env` too. A value
that is not a GitHub login is refused, never ignored ([hud/operator.mjs](../operator.mjs)).

Every `gh` a loop runs uses `gh`'s stored login by default. To use minted
tokens instead, name commands that print one, in the job's environment (`[jobs.env]`)
(discover reads it there) and, if acts need different ones, in `act.env`:

| variable | used for |
| --- | --- |
| `HUD_GH_TOKEN_COMMAND` | every read: acts, the review scripts and agents in them, git through `gh auth git-credential` |
| `HUD_GH_DISCOVERY_TOKEN_COMMAND` | discover only, when set; else the read command |
| `HUD_GH_POST_TOKEN_COMMAND` | the one POST that publishes a review, and nothing else |

For example, acts on a minted read-only token while discover keeps your own
login:

```sh
HUD_GH_TOKEN_COMMAND=/path/to/mint-read-token
HUD_GH_DISCOVERY_TOKEN_COMMAND='gh auth token'
HUD_GH_POST_TOKEN_COMMAND='gh auth token'
```

A command runs with the shim off its `PATH`, so `gh auth token` there is the
real `gh` and its stored login. Once `HUD_GH_TOKEN_COMMAND` is set, posting
needs `HUD_GH_POST_TOKEN_COMMAND` as well, even to keep posting as yourself
(as above), because it never falls back.

When any is set, `hud` and the loop put a `gh` shim first on `PATH`. It
mints for its use, keeps the token for `HUD_GH_TOKEN_TTL` seconds (default
2700) in a private file under `$XDG_RUNTIME_DIR`, and runs the real `gh`
with `GH_TOKEN`. A command that fails, or a post with no post command, stops
the call: it never falls back to the stored login. The shim keeps the uses
apart against accidents, not against an agent determined to run a command
itself ([hud/gh-token.mjs](../gh-token.mjs)).

| key | what | default |
| --- | --- | --- |
| `every` | time between passes, from the start of one to the start of the next: `45s`, `20m`, `2h` (durations also take `d`, as in `7d`). A pass longer than `every` is followed by a 30s rest. A pass never waits on running acts | `20m` |
| `hours` | weekdays (0 is Sunday) and a `from`–`to` window, in `tz` (an IANA zone like `America/Denver`) or else this machine's zone; outside it a pass still settles acts and records what waits, but starts nothing. The daily cap counts days in the same zone. Absent: always | always |
| `caps.per_day` | acts started per local day | 20 |
| `other` | `act`: items matching no lane are acted on, ranked last. `hold`: they are listed as `held` and never acted on, without an announcement each. Switch to `act` for a stretch when you want the whole queue covered | `act` |
| `quiet` | how long a new generation must stop changing before it is acted on, so a burst of changes is one act on the last of them. Counted from the item's `changed_at`, else from when the loop first saw the generation | none |
| `caps.per_item_per_day` | optional: fresh generations one item may start per day; a retry of a failed act does not count | no limit |
| `caps.usd_per_day` | optional: a daily dollar budget, a positive number. Before each dispatch the loop projects the act's cost; an act that would take the day past it is held, kind `budget`. See [Spend and the daily budget](#spend-and-the-daily-budget) | no budget |
| `caps.concurrent` | acts running at once | 2 |
| `caps.attempts` | tries per generation before the item is deadlettered | 2 |
| `oldest.per_day` | optional: of each day's acts, up to this many go to the oldest eligible items, oldest first, after requests and before everything else. They count toward `caps.per_day` and respect `caps.concurrent`, hours, quiet and every skip and hold except those in `oldest.holds` | off |
| `oldest.min_age` | how old an item must be for an oldest slot, by its `created_at` (else `waiting_since`): `7d`, `36h` | any age |
| `oldest.holds` | hold kinds an oldest slot may go through, like `["you", "team"]` for a pull request someone else approved that now waits on you or your team. An item held only by one of these is a candidate for an oldest slot and stays held if it gets none | none |
| `oldest.only` | when true, the loop acts only on its oldest picks (and on requests) and skips everything else. Run it beside a loop with the same discover to work a backlog without competing for new work. Either loop skips an item the other is running | false |
| `lanes` | priority order: an item ranks in the first lane it matches. A lane's `vars` override the loop's for its items | none |
| `vars` | template values for the act, as strings (`{"mode": "--default"}`); a lane may override them | none |
| `discover` | a command (argv, no shell) that prints items: one JSON array, or one object per line | required |
| `act.cmd` | a command (argv, no shell) run once per dispatched item | required |
| `act.cwd`, `act.env` | where it runs and extra environment; `~/` is expanded | the tree |
| `act.timeout` | how long before the act is stopped and counted as failed. Just before the kill the loop records what the act was doing, as `timeout_diag` (see [Stats](#stats)) | `60m` |
| `act.cost_field` | the field the act reports its cost in, in the last JSON object it prints (`total_cost_usd`; dots reach into objects). Each settle puts it on the event as `cost_usd` and adds it to the day's `spend`; an act that reports nothing is "not reported", never 0, and with `caps.usd_per_day` is charged its `--max-budget-usd` ([JOBS.md](JOBS.md#spend)) | none |
| `act.on_dispatch` | optional: a command (argv, no shell) run once for each act the loop starts, right after it starts, filled with that act's vars (`{id}`, `{session}`, `{lane}`, the item's fields) plus `{machinery}` and `{root}`. Only a dispatch reaches it: an item held, skipped, settling or over a cap never does. Fire and forget; a failure is an `error` event. The review loop uses it for the start reaction on a Slack ask, see [Closing out a review asked for in Slack](#closing-out-a-review-asked-for-in-slack) | none |
| `act.triage` | optional: `{ cmd?, small_lines?, small_mode?, timeout? }`, deciding before each dispatch whether the act runs `fast`, `full` or not at all (`skip`). See [Triage](#triage) | off |
| `done.file` | the file a successful act leaves behind; `*` matches within one path segment | required |
| `done.equals` | fields that file's JSON must have; a list accepts any of its values (a mark that moves on after the act, as `["rendered", "posted"]`, stays done) | none |
| `done.awaiting` | `{ equals, reason?, hold_kind?, check? }`: a done mark that also matches `equals` means the act finished but its result waits on the operator (a verdict rendered, not posted). The item is `held` with `reason` (filled from the mark's fields, then the item's) and `hold_kind` (default `you`, so `notify` can name it), never re-run, and a request for it stands until the mark moves on. Items recorded `done` are checked again each pass, so a result that only rendered comes back into view. `check` is a command `hud loop pending` runs to ask whether the result still waits, now (see [What waits on you](#what-waits-on-you)) | off |
| `done.not` | fields that file's JSON must not have at these values: for a mark that looks finished but isn't the work, such as a preliminary pass | none |
| `notify.cmd`, `notify.hold_kinds`, `notify.attention_kinds`, `notify.outcomes` | a command (argv, no shell) run once each time an item is newly held with one of the named `hold_kind`s (`["you", "team"]`: holds that wait on you, or on a team you named with `--team`), or gets new attention of one of the named `attention_kind`s (`["blocking"]`: your changes-requested review stands at an older head), or an act ends in one of the named `outcomes` (`["deadletter"]`: the loop gave up on an item after its attempts, so work does not vanish silently; add `"failed"` to hear of each failed attempt too). At least one list. Filled with `{id}`, `{url}`, `{title}`, `{text}`, `{hold_kind}` and `{kind}` (the hold or attention kind, or the outcome). Fire and forget: a failure is an `error` event | none |
| `done.modes` | optional: `{ "<mode>": { file?, equals?, not?, awaiting? } }`, a done test of its own for an item that names that `mode`, each key replacing the loop's own (`awaiting: null` drops it). An item without a matching mode is tested by the loop's own. See [Follow-ups](#follow-ups) | none |
| `done.stores` | also look for the done mark in every read-only store (`[read.<name>]`, such as another machine's synced tree), so work done there is not repeated here | false |

Placeholders like `{url}` are filled from, last one winning: the item's own
string and number fields, the loop's `vars`, its lane's `vars`, and then
`{session}` (a fresh UUID per act), `{lane}`, `{root}` and `{machinery}` (this
directory, for the bundled adapters), and `{mode}` when the item names its
own mode or a triage decided one. Each act also gets `HUD_LOOP_GENERATION`,
the generation it is for, in its environment. Everything the loop starts
(discover, triage, acts, `on_dispatch`, notify) gets `HUD_ROOT` and
`HUD_MAIL=off`: the user's mail hooks run in a headless `claude -p` act too,
and would have it wait on a `hud mail watch` until `act.timeout`, so
`HUD_MAIL=off` silences them ([CLI.md](CLI.md#no-mail-hooks-in-loop-acts-or-headless-sessions)).
A placeholder with no value refuses the
act rather than running a half-built command. So one lane can run its acts
differently, `{"vars": {"mode": "--deep"}}` against a loop-wide
`{"vars": {"mode": "--default"}}` and an act of `[..., "/review {url} {mode}"]`.

Every lane an item matches contributes its `vars`, not only the lane that
owns the item. A lane that says how to treat an area (deeper reviews for
some paths) still applies when an earlier lane (who wrote it) wins the item.
On a conflict the owning lane wins, then the earlier lane. Keep such a lane's
`match` to the paths that need the different treatment: it now applies to
every item that touches them.

### Items

Only `id` and `generation` are required. The engine also reads:

| field | used for |
| --- | --- |
| `title`, `url` | the card and the event log |
| `lane` | names a lane directly, instead of matching |
| `paths`, `tickets`, `repo`, `author`, `groups` | lane matching |
| `weight` | rank within a lane: heavier first |
| `waiting_since` | rank within a weight: longest waiting first |
| `created_at` | when the work was opened; an `oldest` slot ranks by it (the bundled pull-request command emits it). Falls back to `waiting_since`, which restarts on each of your reviews and so understates a long-stuck item |
| `changed_at` | when the generation last changed, for `quiet` |
| `skip` | a reason not to act; recorded, so the loop can say why |
| `hold` | a reason it wants a person rather than the act: shown as `held` on the card, announced as a `hold` event when it starts or changes, never dispatched; when discover stops saying it, the item is ordinary work again |
| `hold_kind` | what the hold waits on, for `notify` to match: the bundled pull-request command says `you`, `team` or `ci` |
| `hold_by`, `hold_review`, `hold_for` | who the hold is about: who reviewed at the head, what they did (`approved`, `requested changes`) and what it still waits on (`you` or a team). Kept on the record while the hold stands, so `pending` labels a team hold "sam approved; waits on your team org/owners" |
| `attention` | news about the item that is not new work (a reply, a label); announced as an `attention` event when it changes, never dispatched. Announced apart from a hold, so news never masks one |
| `mode` | the mode the item's act runs in, decided by discover: it fills `{mode}` and `HUD_REVIEW_MODE`, wins over a `mode` in `vars`, and no triage runs for the item. Its done test is `done.modes.<mode>` when the loop has one. The bundled pull-request command says `followup` (see [Follow-ups](#follow-ups)) |
| `attention_kind` | what the attention is about, for `notify` to match: the bundled pull-request command says `blocking` when your latest review asked for changes at a head the PR has since moved past. That item is dispatched, not held or skipped: the review checks whether your blockers are fixed (see the review skill's prior-only re-review) |

Any other field is available to the templates.

Choose the generation carefully: it is what costs money. It should change only
when the work the act does would come out differently. News that wants a
person rather than another act belongs in `attention`.

### Lanes

Lanes are the loop's priorities, in order. An item goes to the first lane it
matches:

- `repos`: the item's `repo` equals one listed.
- `paths`: one of the item's `paths` is the listed path or inside it, by whole
  segments (`services/one/` matches `services/one/x.go`, not
  `services/one-two/x.go`).
- `tickets`: one of the item's `tickets` equals one listed, or starts with it
  when the pattern ends in `*`.
- `authors`: the item's `author` is one listed.
- `groups`: the item lists one of these in its `groups` (a discover command
  decides what a group is; the GitHub one uses teams).
- `modes`: the item names one of these as its own `mode` (the GitHub one's
  follow-ups say `followup`), so a lane can give such acts their own `vars`.

An item that matches no lane goes to `other`, ranked last; no lane may take
that name. A growing
other lane is the signal that the lanes no longer describe the work coming
in.

Within the caps, a pass dispatches by lane, then by `weight`, then by
`waiting_since`.

## When an item waits

`hud loop tick <name> --dry-run` and `hud loop status` give a reason for every
item not dispatched:

| reason | meaning |
| --- | --- |
| `done at this generation` | already done, by this loop or any other way (its done mark is on disk); waits for the generation to move |
| `running` | its act is still going |
| `backing off until …` | it failed; retries wait 30m, then 1h, 2h, up to 4h |
| `deadlettered: …` | it failed `caps.attempts` times at this generation; a new generation clears it |
| `no free slot (N at once)` | `caps.concurrent` is full |
| `daily cap of N reached` | `caps.per_day` is spent for today |
| `settling: changed Nm ago …` | the generation changed within `quiet`; it acts once it stops changing |
| `already started N time(s) today …` | `caps.per_item_per_day` is spent for this item |
| `outside hours` | the pass ran outside `hours` |
| `held: budget reached: $X/$Y, …` | the act would take the day past `caps.usd_per_day`; it resumes tomorrow, or with `hud loop request <name> <ref> --over-budget` |
| `skipped by triage: …` | `act.triage` decided this generation needs no act, with its why; a new generation is triaged again |
| `held: …` | discover says it wants a person, not the act; or, with `other: hold`, it matches no lane |
| `<login> approved at this head; still waiting on you` | the pull-request command, an item nobody asked for: another person approved the current head while a review request to you stands. An ask (Slack or `hud loop request`) is not held for this; it is dispatched with `[asked: <login>'s approval at this head does not hold an ask]` |
| `<login> requested changes at this head; …` | the pull-request command, an asked-for item: another person blocked the current head. A push re-arms the ask, or request again with `--despite-changes-requested` |
| `you reviewed this head` | the pull-request command: your latest review is at the current head and, with `--followup`, nobody answered since. A reply, a review or a re-request makes it a follow-up item instead; a thread of yours resolved with no new comment does not. A hand request (`hud loop request`, not a Slack ask) makes it a full review, once ([Follow-ups](#follow-ups), Escalation) |
| `needs a full review: request it` | a follow-up drafted FULL REVIEW and its full review has not run yet: it runs on the next pass with a free slot, within the caps; `hud loop request <name> <ref>` runs it ahead of the rest and outside hours |
| anything else | discover's own `skip` reason |

Before dispatching, a pass checks each item's done mark on disk, so work
already done another way (by hand, or by an earlier run) is recorded as done
and not repeated. An act's exit code is recorded but does not decide success:
only the done mark does. An act that exits 0 without leaving it has failed; one that is
killed after leaving it is done.

## Defaults every loop shares

`loops/_defaults.json` holds what every loop on the tree gets unless it says
otherwise, so a feed all loops share is written once, not copied into each:

```json
{
  "notify": { "cmd": ["<a command that reaches you>", "{id}", "{text}"], "hold_kinds": ["you"], "attention_kinds": ["blocking"], "outcomes": ["deadletter", "failed"] },
  "done": { "awaiting": { "equals": { "phase": "rendered" }, "reason": "rendered {verdict} at {head}, not posted",
                          "check": ["node", "{machinery}/../skills/review/scripts/still-waiting.mjs", "{run}"] } }
}
```

Only `notify` and `done.awaiting` are inherited, each whole: a loop's own
block wins, and `"notify": null` or `"awaiting": null` in a loop opts it out.
A loop's own `done.awaiting` without a `check`, while the default has one,
is listed by `pending` unchecked, so `hud loop list` and `status` warn about
it. One key belongs to the tree rather than to any loop: `"pending_kinds":
["you"]` sets the hold kinds `hud loop pending` lists by default (otherwise
`you` and `team`).
Both are checked by the same rules as a loop's own. A defaults file that does
not check out is applied to nothing, and `hud loop list` and `status` say
why, rather than stopping every loop on the tree. `status` names what a loop
inherited. The leading underscore keeps the file out of the loop list.

## What waits on you

```sh
hud loop pending            # every result and hold waiting on you, checked now
hud loop pending --json     # the same as one document (hud.loop-pending/1)
hud loop pending --no-check # from the done marks alone, without the checks
hud loop pending --kind team  # only these hold kinds (default: you and team)
hud loop pending --audit      # prove the list: every rendered review run on disk, against it
```

**The guarantee.** Every rendered, unposted review at the current head, on
an open pull request, whose item a loop knows, is listed. `hud loop pending
--audit` checks it, so an empty list can be trusted rather than hoped for.

`status` reports the last pass, so a review posted since then still reads as
waiting until the next one. `pending` asks now, across this tree and every
read-only store (a machine that runs no loop sees the one that does), and
lists:

- **awaiting**: an act finished and its result waits on you
  (`done.awaiting`). The done mark is read again, so a result posted through
  the review tools drops off at once. With `done.awaiting.check`, that
  command is asked too, filled with the item's vars, `{run}` (the done mark's
  directory) and `{mark}` (its file): exit 0 still waiting, exit 3 not
  waiting any more (posted by hand, closed, moved on), anything else could
  not tell. An item whose check could not tell is kept, marked `unverified`,
  rather than hidden. The review skill's `still-waiting.mjs` is such a check.
  The mark is read for every item of a loop with `done.awaiting`, whatever
  the item's recorded status: an act that ended since the last pass (the
  settle marks the hold too, in the same write, but a state from an older
  writer may still say `done`), an item discover holds for another reason
  (a team hold, checks running), or a record still saying `running` after
  its process ended. A held result is remembered 14 days after its item
  leaves discovery, as a done one is, unless discovery's PR snapshot shows
  its pull request merged or closed (below).
  A follow-up whose draft escalated to FULL REVIEW is listed as
  `needs a full review: request it`, naming the request that runs it, not
  as a draft to post: a FULL REVIEW draft is never posted.
- **held**: discover holds it for one of the `--kind`s (default `you` and
  `team`, or `pending_kinds` in `_defaults.json`), in discover's own words. A
  team hold (someone else reviewed at the head; it still waits on a team you
  named with `--team`) is labelled with who and which team. A hold is the
  view of the loop's last pass, so one from a loop whose job is off is
  marked `stale (loop off since <t>)`: the job's heartbeat
  (`.generated/jobs/<name>.json`, which `hud job run` writes) says
  `state: "stopped"`, as it does once `hud job stop` has stopped and disabled
  the unit, and no pass ran after that time. It is marked rather than
  dropped: nothing refreshes it, but the pull request may still wait on you
  or the team, and pending never hides work it cannot rule out. A tree
  without the heartbeat (a store synced without `.generated/`) marks nothing.
  Where a live loop holds the same item, its row is the one shown.
- **deadletter**: the act gave up after its attempts.
- **held (budget)** and **skipped by triage**: the loop's own limits, listed
  unless an explicit `--kind` leaves them out (`--kind budget`,
  `--kind triage` list them alone). A triage skip names the request that
  reviews the item anyway.
- **fallback**: the review skill recorded a fallback that changed what was
  posted, or whether anything was (`changed_outcome: true` in
  [`fallbacks.jsonl`](#fallbacks), other than the intended
  `request_changes_downgrade`): a gate that held the post or downgraded an
  APPROVE, a render that fell back to the plain body. One row per pull request
  and head, with the kind and the reason, listed unless an explicit `--kind`
  leaves `fallback` out. It drops once it is answered: a review of the
  operator's at that head submitted after the fallback (a fresh snapshot's
  reviews, a review run recorded `posted` at that head, or a close-out at that
  head), or the fresh snapshot showing the pull request merged, closed or
  moved to another head. A post from before the fallback, such as the
  downgraded COMMENT itself, does not answer it. Unanswered, it is listed for
  14 days.

One item held by several loops is one row naming each. Where several trees
carry one loop's state, the one that ticked last is read. `pending` writes
nothing, to the tree or to a store.

**Discovery's PR snapshot.** A loop whose discover is `loops/github-prs.mjs`
has `loops/<name>/prs-snapshot.json` ([below](#the-pr-snapshot)). When it is
fresh, younger than twice the loop's `every`, `pending` stands on it instead
of asking GitHub once per row: a pull request it shows merged or closed drops
out, whatever the row's kind (an awaiting result, a hold, a give-up); an
awaiting result whose head moved, or that you posted at its head, drops out;
one open at its head with nothing of yours posted there is checked without
running `done.awaiting.check`. A follow-up's draft (a mark whose `mode`, or
whose item's, is `followup`) is answered at a head you already reviewed, so
there only a review of yours submitted **after** the draft counts as posted:
the cutoff is the mark's own `ended`, else `started`, else `since`, the rule
the review skill's `followup.mjs still-waiting` applies. Your original review
at the same head leaves the follow-up waiting. What the snapshot cannot vouch
for (a pull request it does not hold, one it watches but has not re-read since
it moved, or a follow-up whose mark carries none of those dates or whose
review at the head has no time) is asked through `done.awaiting.check` as
before. A review run keeps the plain rule: any review of yours at its head,
as the review skill's `posted-at-head.mjs` decides. A stale or missing snapshot changes nothing. A
pass likewise forgets a held item, rendered result or not, whose pull request
the fresh snapshot shows merged or closed, so `hud loop status` stops listing
it.

`--audit` walks every review run's `projects/*/prs/PR-*/raw/state.json` in
this tree and every read-only store. Each run at phase `rendered` (and not
refused by a loop's `done.not`, a preliminary pass) that `pending` lists at
its head, or that was closed out at its head, is covered. Each one left is
asked of GitHub once (`gh pr view`): open at the run's head means `pending`
hides it, and it is named with the loops that know its item, or as outside
every loop (`hud loop request <loop> <ref>` brings it in). No model runs and
nothing is written. Exit 0 when nothing is hidden; 1 when a run is hidden or
GitHub could not answer for one.

## Running a loop

```sh
hud loop tick reviews --dry-run   # the plan, changing nothing
hud loop tick reviews             # one pass
hud loop run reviews              # pass after pass on `every`
hud loop status reviews           # every item by lane, with its state and why
hud loop status --stores          # also the loops other machines run, from their synced trees
hud loop pending                  # what waits on you across every loop, checked now
hud loop stats reviews            # the last 24h and 7d: acts, posted, verdicts, spend
```

As a service, a loop is a job ([JOBS.md](JOBS.md)): list it in `[jobs] run`
in `hud.local.toml`, so the machine says it runs it, and start it:

```sh
hud job start reviews     # systemd or launchd, whichever this machine has
hud job status reviews    # heartbeat, unit state, today's caps and spend
```

The unit stops the runner only (`KillMode=process`): stopping or restarting
the job stops the loop, not the acts it started. An act in flight runs to the
end; the next start finds its process alive, waits for it, and settles it
from its done mark. So restarting to pick up a change never throws away work
in flight.

Run a loop on one machine. Its state lives in the synced tree, so two hosts
running it would write one state file; `hud job start` refuses a loop that a
read-only store shows ticking. The older `hud-loop@<name>` unit still works,
and `hud job start` refuses while it is active, naming it.

## Asking for one item by hand

```sh
hud loop request reviews owner/repo#123
```

A request goes through the loop's own path instead of a run started beside
it: the same holds, caps, act, done mark and events. The loop
finds the item with its `request` command, a one-item version of `discover`
that names `{ref}`:

```json
"request": ["node", "{machinery}/loops/github-prs.mjs", "--pr", "{ref}", "--ci"]
```

A requested item is planned ahead of the rest, and is acted on outside
hours, outside every lane (`other: hold` does not hold it) and without
waiting out `quiet`, since a person asked and so says the change is done. It
still waits for anything discover holds it for (checks running, say). The
running loop wakes within seconds of a request instead of at its next
interval. A request is settled once its item is done, skipped, deadlettered
or no longer found, not when it is dispatched: a run that ends without its
done mark, because the head moved mid-run for instance, leaves the request
standing for the next generation. A request lapses after a day.

```sh
hud loop request reviews owner/repo#123 --over-budget                # past caps.usd_per_day, this request only
hud loop request reviews owner/repo#123 --despite-changes-requested  # past another reviewer's block at the head
```

Each flag is stored on the request's row and applies to that request only.
The loop tells the `request` command who asked through its environment, one
variable per fact: `HUD_LOOP_REQUEST=1`, `HUD_LOOP_REQUEST_SOURCE=slack` or
`hand` (`slack` when the row carries a Slack source),
`HUD_LOOP_DESPITE_CHANGES_REQUESTED=1`, and `HUD_LOOP_REQUEST_AT` (when it
was asked). What the bundled pull-request
command does with them is under [`loops/github-prs.mjs`](#loopsgithub-prsmjs).

## Spend and the daily budget

With `act.cost_field`, each settled act's reported cost goes on its event,
into the day's `spend` in the state, and onto one line of the act ledger.
`hud loop status` and `hud job status` show `spend today: $X of $Y` with
`caps.usd_per_day`, `$X` without, and `not reported` when no act reported a
cost today, which is not a claim of $0. There is no fallback that estimates
a cost from a transcript's tokens: the repository carries no price table,
and tokens are not dollars. (A Claude Code session transcript records token
usage, not dollars, and lives outside the HUD tree, so it is not read.)

**With a budget, an act that reports nothing is charged its budget.** A long
act can end with an empty log: killed, or its stdout lost, before it prints
its final line. Counted as $0, such acts would let `caps.usd_per_day` stop
holding. So with `caps.usd_per_day` set, an act that settles with no cost is
charged the `--max-budget-usd` it was given: read at dispatch from its filled
command, so a lane's `{budget}` var counts, and kept on the record as
`budget_usd` (a record from before that falls back to the loop's own
`--max-budget-usd`). The charge is marked an estimate everywhere it lands:
`cost_usd: null, cost_charged_usd: <budget>, cost_source: "budget"` on the
record, the event and the ledger line, and `estimated` in the day's `spend`.
`spend today` adds it in and says `N act(s) charged at their budget (no cost
reported)`. It never feeds the projection, which reads reported costs only.
An act with no `--max-budget-usd` to charge, or a loop with no budget, is
`not reported` as before.

How each act's process ended goes on its record and ledger line: `exit` (its
exit code) and `signal` (the signal that killed it, like `SIGTERM`), so an
act killed after its work finished, before it printed its cost, is visible.
Both are null when the act was settled by `reap`: the process that started
it died, and a process that is not one's own child cannot have its exit read
back.

A budget the loop cannot count is a warning in `hud loop status`,
`hud loop list` and `hud loop stats`, not a quiet `not reported`: either
`caps.usd_per_day` is set with no `act.cost_field`, or the last 3 settled acts
all reported nothing at the field (usually an act whose last output line is
not `claude -p --output-format json`'s result, or one killed before it). The
second says whether the budget charged those acts their `--max-budget-usd` or
could not count them at all, and points at their `exit` and `signal`.

`caps.usd_per_day` is checked in planning, before each dispatch. The
projected cost of the next act is the median of the last 20 reported act
costs in the ledger, capped by the act's own `--max-budget-usd` when its
command carries that flag. With no reported act yet, nothing is projected,
and the budget binds once today's reported spend reaches it. Acts in flight
count at the projection, and so does each act the same pass starts. An act
that would take spent plus projected past the budget is held, kind
`budget`, with `budget reached: $X/$Y, resumes tomorrow or with
\`hud loop request <name> <ref> --over-budget\``. It is visible in
`hud loop pending`, quietly, item by item. The loop says it once a day: the
first pass that holds anything for the budget writes a `budget` event and
runs the loop's `notify` command (whichever kinds it names), and the state
remembers the day so later passes stay quiet. Requests count against the
budget too, unless the request said `--over-budget`.

## Stats

```sh
hud loop stats reviews          # the last 24h and 7d, for a person
hud loop stats reviews --json   # the same, hud.loop-stats/1
```

Every number comes from what the loop already keeps, and each says where:

| number | source |
| --- | --- |
| started | ledger acts whose `started` falls in the window, plus acts running now (`state.json`) |
| done, failed, gave up | ledger outcomes of acts settled in the window |
| skipped by triage | ledger lines with outcome `triage-skip` |
| posted | done acts whose done mark, read now, no longer matches `done.awaiting` (the result left your hands). Not tracked for a loop without `done.awaiting`. A mark that a later act rewrote is read as it is now |
| verdicts | the done mark's `verdict`, read now |
| spend, spend per item | the ledger's `cost_usd`, summed, and summed by item id; acts that reported nothing are counted apart, and those the budget charged (`cost_charged_usd`) are counted and summed apart again, never in the reported dollars |
| median start to done | over done acts |
| modes | the triage mode each act ran in |

The ledger is `loops/<name>/acts.jsonl`, one line per settled act or triage
skip: id, generation, session, lane, started, settled, outcome (`done`,
`failed`, `deadletter`, `triage-skip`), `cost_usd` (null when not reported),
`cost_charged_usd` and `cost_source: "budget"` when the budget charged an act
that reported nothing, `exit` and `signal` (null when unknown), mode and
triage when a triage decided, and the done mark's file. Once it
passes 512 KB it is cut to its last 30 days.

An act the loop killed at `act.timeout` also carries `timeout_diag`, on its
line and on its item in `state.json`, taken just before the kill:

```json
"timeout_diag": {
  "children": [{ "pid": 4242, "ppid": 4240, "command": "node .../mail.mjs watch --session loop-review-1" }],
  "log_idle_s": 4380,
  "transcript_idle_s": 4375
}
```

- `children`: every process under the act (`ps -o pid=,ppid=,command=`,
  walked down from its pid), at most 20, commands cut at 300 characters.
  What it was waiting in is usually the deepest one.
- `log_idle_s`: seconds since the act's log was last written.
- `transcript_idle_s`: seconds since its Claude session transcript was last
  written, found as `<config dir>/projects/*/<session>.jsonl` (the act's
  `CLAUDE_CONFIG_DIR`, else `~/.claude`). Null when the act did not run
  `claude` with `--session-id {session}`, so no transcript has that name.

A part that fails is null, with the reason in `errors`; diagnostics never fail
a settle. `hud loop status` shows the last three such acts under
`## killed at timeout`, one line each:
`- <settled> <id>  killed at timeout; log idle 73m, transcript idle 73m; running: 4242 node .../mail.mjs watch ...`.
An act reaped after a restart has none: the process that would have looked
was gone.

## Triage

`act.triage` decides, before each act starts, how much act the item needs:

```json
"act": {
  "cmd": ["claude", "-p", "/your-skill {url} --mode {mode}", "--max-budget-usd", "15"],
  "triage": {
    "cmd": ["claude", "-p", "--model", "haiku", "--max-budget-usd", "0.05",
            "Read the pull request on stdin (JSON). Print one JSON line: {\"mode\": \"skip\"|\"fast\"|\"full\", \"why\": \"...\"}."],
    "small_lines": 150,
    "small_mode": "fast",
    "timeout": "2m"
  }
}
```

- A request asked from Slack whose item changed fewer than `small_lines`
  lines (its `changed_lines`, else `additions` + `deletions`) takes
  `small_mode` without running the command.
- Otherwise, with `cmd`, the command runs with the item on stdin as JSON,
  bounded: id, title, url, repo, author, a body excerpt, the diffstat, up to
  100 paths, a summary of the reviews, and whether and from where it was
  requested. It prints one JSON line `{mode, why}`; a `claude -p
  --output-format json` wrapper whose `result` holds that line is read too.
  A failure, a timeout or no such line runs the act `full`, and the why says
  so. Without `cmd`, `full`.
- The mode fills `{mode}` in `act.cmd` and is set as `HUD_REVIEW_MODE` in the
  act's environment (with triage on, it wins over a `mode` in `vars`).
- An item that names its own `mode` is not triaged: that mode fills `{mode}`
  and `HUD_REVIEW_MODE`, whatever the triage or `vars` would say. The
  pull-request command's follow-ups (`followup`) work this way, so a
  follow-up never becomes a `full` review and is never skipped by triage.
- `skip` starts nothing: the item is settled as skipped by triage for this
  generation, with its why, shown by `status` and `pending`, and triaged
  again when the generation moves. Its slot is given back to the day's cap.
  A request is never skipped: a person asked, so `skip` becomes `fast` and
  the why says so, and `hud loop request` is how to have a skipped item
  reviewed anyway.
- The decision is kept on the item's record (`triage`: mode, why, by
  `small`, `cmd`, `fallback` or `default`, and the generation), written as a
  `triage` event, and carried onto the act's ledger line. A triage command
  that reports a cost in `act.cost_field` adds it to the day's spend.

A `--dry-run` pass does not run the triage command: it would spend.

## Follow-ups

When you have reviewed a pull request's current head and the author answers
in threads, or re-requests your review, without pushing, the item used to stay
`skipped — you reviewed this head` until a push, and the only way to act on
the replies was a full re-review. With `--followup`, the pull-request command
turns that into light work:

- **Trigger.** The head is the one your latest review is at, and since that
  review another person (not a bot, not you) replied in a review thread or
  the conversation, or reviewed; or your review was re-requested. A thread
  you opened that someone resolved is not a trigger on its own: GitHub
  records a resolution only as `isResolved` and `resolvedBy` on the thread,
  with no comment, no timeline event and no time, so it cannot be placed
  after your review, and there is nothing in it to answer. (An approval you
  posted at this head, then the author resolving your older threads, would
  otherwise run a follow-up with nothing new to say.) Resolving with a note
  adds a thread comment, and that is a reply. A bare review is not a reply
  either: an approval or comment with an empty body and no inline comments,
  such as another person re-approving. A changes-requested review always
  counts, body or not.
- **Generation.** `<head>:followup:<latest activity>`. A new reply re-arms
  it; reading the same replies again does not, and neither does a further
  resolution. With nothing new the
  item stays `skipped — you reviewed this head`, and a push makes it an
  ordinary review again.
- **Mode.** The item carries `mode: "followup"`, so its act runs with `{mode}`
  and `HUD_REVIEW_MODE` set to `followup` whatever `vars` or `act.triage`
  say. The review skill's followup mode reads your last review and the
  replies, not the code: no evidence script, readers, refute pass or
  `--deep`. It drafts an answer per point and a short follow-up body, and
  recommends a full review when the replies change what the code means.
- **Item fields.** `followup` holds `since` (your review), `at`, up to 20
  `replies` (`by`, `at`, `kind`), `rerequested_at`, the `resolved` threads
  (`path`, `line`, `by`, `by_author`; listed when something else armed the
  follow-up) and `flags`, one per thread the
  author resolved instead of you. `followup_since` is the same time, as a
  string a template can use.
- **Done mark.** A follow-up leaves its own mark, so the loop needs a done
  test for the mode. Without one, the review's mark at this head satisfies
  the loop's own test, so the item reads done and nothing runs (and nothing
  is spent).
- **Lanes, caps, holds.** As for any item: it ranks in its lane, counts
  against `caps.per_day`, `caps.concurrent` and `caps.usd_per_day`, waits for
  `hours`, and the `--ci` hold applies. Another person's review at this head
  does not hold it: weighing that review is part of what the follow-up does.
- **Budget.** A follow-up reads a few replies, so give its act a small
  `--max-budget-usd` of its own, well under a full review's: the act command
  names a `{budget}` var, and a lane matching `modes: ["followup"]` sets it
  (below). No dollar amount lives in code. The cost is reported through
  `act.cost_field` like any other act, counts in the day's spend. The budget projection (the median of recent
  act costs) is capped by `--max-budget-usd` as filled from the loop's own
  `vars`, not a lane's, so it errs high, never low, for a follow-up. A
  follow-up that reports no cost is charged its own, lane-filled budget.
- **Posting.** Nothing is posted by the act. The draft waits on you, as
  `done.awaiting` reports it, and posts through the review skill's
  `post.mjs` when you say so: always as a COMMENT, never an approval.
- **Escalation.** A draft whose verdict is FULL REVIEW (its done mark says
  `escalates: true`, or `verdict: "FULL REVIEW"`) is never posted, so it is
  not held as one. The next pass runs a full review of the head instead, in
  the mode `--engage --fresh` (it fills `{mode}` and `HUD_REVIEW_MODE`, so
  `/review {url} {mode}` reads `/review <url> --engage --fresh`). `--fresh`
  is what makes it run: the head is one `/review` already covered, and
  `/review` hands that run back instead of reviewing the same head again
  unless told to (`prior-context.mjs reuse`); with `--engage` alone the act
  returns in seconds, writes no new mark and fails. It runs at the follow-up's
  generation, ranked in the lanes a review matches rather than the
  follow-ups lane (so its budget is a review's, not a follow-up's), and
  within `caps.per_day`, `caps.concurrent`, `caps.per_item_per_day`,
  `caps.usd_per_day` and `hours`, its cost counted like any act's. The
  review's mark at that head is already on disk, so the done test is not
  asked before it runs, and the act is done only by a mark written since it
  started. Once it ran, the record carries `full_review: <generation>` and
  the full review's own mark decides: rendered and unposted, it is held as
  any review is; it never runs twice for one generation. While it waits on a
  cap, `status` and `pending` say `needs a full review: request it`;
  `hud loop request <name> <ref>` runs it ahead of the rest and outside
  hours, still within the caps.
- **A request at a head you reviewed.** With nothing to follow up, a hand
  request (`hud loop request`, `review_request`; not a Slack ask, which
  slack-watch queues for every mention) goes past `you reviewed this head`
  as a full review in the same mode (`--engage --fresh`), at the generation
  `<head>:again:<HUD_LOOP_REQUEST_AT>`: one request, one full review, by the
  same rules (fresh mark, caps, spend). Its other holds still apply.

```json
"discover": ["node", "{machinery}/loops/github-prs.mjs", "--query", "is:open is:pr reviewed-by:@me archived:false", "--followup"],
"request":  ["node", "{machinery}/loops/github-prs.mjs", "--pr", "{ref}", "--followup"],
"vars": { "mode": "--default", "budget": "15" },
"lanes": [
  { "name": "followups", "match": { "modes": ["followup"] }, "vars": { "budget": "<small>" } },
  { "name": "project-one", "match": { "paths": ["services/one/"] } }
],
"act": {
  "cmd": ["claude", "-p", "/review {url} {mode}", "--session-id", "{session}",
          "--permission-mode", "auto", "--output-format", "json", "--max-budget-usd", "{budget}"],
  "cost_field": "total_cost_usd"
},
"done": {
  "file": "projects/*/prs/PR-{number}/raw/state.json",
  "equals": { "head": "{head}", "phase": ["rendered", "posted"] },
  "modes": {
    "followup": {
      "file": "projects/*/prs/PR-{number}/followup/state.json",
      "equals": { "followup": "{generation}", "phase": ["rendered", "posted"] },
      "awaiting": { "equals": { "phase": "rendered" }, "reason": "follow-up drafted ({verdict}) at {head}, not posted",
                    "check": ["node", "{machinery}/../skills/review/scripts/followup.mjs", "still-waiting", "{run}"] }
    }
  }
}
```

The `followups` lane comes first here, so follow-ups (cheap, and someone is
waiting on the answer) rank ahead of reviews. Placed last instead, it still
gives them its `budget`, since every lane an item matches contributes its
`vars`, unless the lane that owns the item sets `budget` itself.

## Closing out a review asked for in Slack

```sh
hud loop request reviews owner/repo#123 --slack-channel C0000000000 --slack-ts 1765300000.000100
hud loop sources owner/repo#123             # where it was asked, and whether it closed out
hud loop sources owner/repo#123 --closed    # you reacted by hand: clear a missed close-out
hud loop sources owner/repo#123 --start     # the review started: start reaction on each asking message
hud loop sources --backfill --dry-run       # what slack-watch's done marks would attach
hud loop sources --backfill --write         # attach them
```

A request can name the message that asked for it. slack-watch does this for
every PR it queues, and `review_request` takes the same as `source`. The
source goes into `loops/_sources.jsonl`, a ledger keyed by pull request
(review-sources.mjs). A second message asking for the same PR is appended;
the same message twice is not. Because the ledger belongs to the PR and not
to a run, a review run again at a new head keeps every message that asked
for it.

The start reaction (👀) goes on when the review starts, not when it is
asked for. The review loop's `act.on_dispatch` runs `--start` for each act
it dispatches:

```json
"act": { "cmd": [...], "on_dispatch": ["node", "{machinery}/loop.mjs", "sources", "{id}", "--start"] }
```

`--start` reacts `reactions.start` from `_closeout.json` (default `eyes`)
on every asking message not already showing it, and writes an `ack` line
per message, landed or not (a failed one claims nothing and is tried on the
next dispatch). A PR nobody asked for in Slack reacts nothing, and a message
that already got its final reaction is not claimed again (a follow-up, or a
re-review after a fix, starts no new claim on it). An ask that
is held, skipped, deadlettered before it starts, or merged while the loop
was stopped never shows a claim. A second message asking for a PR whose
review is already running has missed that dispatch, so slack-watch gives it
the start reaction when it records the source. Without `on_dispatch` no
start reaction is added at all: slack-watch no longer reacts when it
queues.

When `review_post` posts a review, after every check it already makes, it
closes the review out. Each Slack source gets one reaction, `approve` for an
approving review and `comment` for any other. The reaction is the same
headless, one-tool call the start reaction uses (slack-react.mjs). Then
a `closeout` line is written (what reacted, what failed, `closed_at`), and the
tool result names the review and each asking message (when the post waited
in the approval gate, it is the background job that closes out, and
`review_post_status` carries that result). A reaction that fails
is recorded and reported, and the post stands. A PR with no source closes as
it always did: no reaction, no line. Close-out never sends a message.

The emoji are the workspace's, so they are config, in
`loops/_closeout.json`:

```json
{ "reactions": { "approve": "<emoji>", "comment": "<emoji>",
                 "start": "eyes", "settled": "heavy_minus_sign" },
  "remove_tool": "<the Slack MCP tool that removes a reaction>",
  "model": "haiku", "slack_url": "https://<workspace>.slack.com" }
```

`slack_url` only builds a permalink for a source recorded without one. With
no `approve` or `comment` emoji configured, that reaction is recorded as
failed, never guessed. `start` (default `eyes`) and `settled` (default
`heavy_minus_sign`) have defaults: neither says anything about the review's
verdict.

A message that asked for several PRs is closed out as one. Its final
reaction waits until every PR it asked for is settled: posted, merged or
closed. A PR that was not yours was never recorded, so it does not wait.
Then it gets `approve` when each was approved or merged, and `comment`
otherwise, once. With `"progress": "<emoji>"` in `_closeout.json`, the
first post marks the message in the meantime. `hud loop pending` lists such
a message once, under `asks` in `--json`, with its PRs and the ones still
open. The check runs when a review is posted, so if the last unsettled PR
merges after the last post, no post comes to finish the message: it stays
under `asks` with that PR named, and needs a reaction by hand.

### An ask that ends with no post from us

An ask showing our start reaction can end without a review from us: the PR
merged or closed while the review ran, or after it rendered a verdict that
was never posted (an approval on a PR already approved, say), or the review
loop deadlettered or skipped it. Close-out never runs for those, so
slack-watch closes them out instead. Each discover pass, at most every
`settle_every_min` (default 15) and only while some message shows our start
reaction with no final one, it asks of each such message whether every PR
it asked for is settled:

- posted: a close-out recorded since the start reaction
- in review: the review loop (the watch config's `loop`) holds it running,
  queued or settling; it waits, and gh is not asked
- deadletter or skipped in the review loop: settled, no post
- otherwise gh is asked: merged, closed or not found is settled with no post;
  open (a rendered verdict still waits on you) or no answer waits

A message settles when nothing waits and at least one PR got no post. It
becomes a `settle` item, and its act removes our start reaction and adds
`reactions.settled`, or, for a message for several PRs where some were
posted, close-out's final reaction (`approve` when each post approved and
every other PR merged, `comment` otherwise). This also finishes the message
close-out leaves under `asks` when its last PR merges after the last post.
A `settled` line goes to the ledger either way. A message that never got our
start reaction gets nothing.

Removing a reaction needs a Slack MCP tool that calls `reactions.remove`.
The Slack connector this was built against has `slack_add_reaction` and no
remove tool, so none is assumed: name one in `remove_tool`. Without it the
start reaction stays beside the settled one, and the `settled` line says so
(`removed: false`, `remove_reason`).

`hud loop status <watch loop>` lists the asks with no post from us: every
request the watch queued whose PRs have no close-out and whose message has
no final reaction yet, each PR with the status a loop holds for it, and
`[our :eyes: still on it]` while our start reaction stands. The heading
counts the dangling acks: asks showing our start reaction while no loop is
reviewing any of their PRs.

`hud loop pending` shows each row's sources (`sources` in `--json`, each
with its permalink). A PR closed out at the head its row is about drops off.

When the review posted but close-out did not run at all (post.mjs printed no
posted review, closeOut threw, a stale server's fresh process failed),
`review_post` (or `review_post_status`, for a post that finished in the
background) says `close-out did not run: <reason>` and writes a
`closeout_missed` line to the ledger. `pending` keeps that PR, with the
reason (`closeout_missed` in `--json`), even after the loop has let it go,
until a later `closeout` line clears it: a close-out that runs, or
`hud loop sources <ref> --closed` once you have reacted by hand.

`--backfill` matches slack-watch's handled requests (`watch/*/done/*.json`)
to the review runs in the tree by PR. An older mark is read through its key
and its thread file, while that file still exists. It prints what it would
attach and writes nothing unless `--write` is given.

## State and events

Beside the definition, in the tree, so they sync with it:

- `loops/<name>/state.json`: every item the loop knows, with its lane,
  generation, status, attempts, session, reason and the item's own fields
  (`vars`, so a reader can fill the done test). A done generation, or a
  result held on you, is kept for 14 days after its item stops being
  discovered, so an item that drops out and comes back unchanged is not acted
  on twice. While a pass runs, `tick_in_progress` says since when; `status`
  shows it, the acts running, and a last pass too old for the loop's `every`
  with none under way (the loop is not running).
- `loops/<name>/events.jsonl`: append-only, one line per `dispatch`, `done`,
  `failed`, `deadletter`, `attention`, `hold`, `triage`, `budget`, `error`
  and `tick`.
- `loops/<name>/acts.jsonl`: the act ledger, one line per settled act or
  triage skip, for `hud loop stats` and the budget's projection (see
  [Stats](#stats)).
- `loops/<name>/discover-wait.json`: written and removed by discover (path in
  `HUD_LOOP_WAIT_FILE`), read by the loop: `{ until, reason }` when the
  upstream asked it to wait (a GitHub rate limit). Until then a pass skips
  discover and requests and fails with that reason; `status` shows it, and
  does not call the old last pass a stopped loop.
- `fallbacks.jsonl`, at the root of the tree: the fallback ledger
  ([Fallbacks](#fallbacks)).

An act's output goes to `.generated/loops/<name>/`, which is not content.

The event log is the integration point. Anything that should hear about the
loop (a terminal, a chat session, a notifier) follows that file; it does not
need to know how the loop works.

### Fallbacks

Every fallback a loop or the review skill takes appends one line to
`<root>/fallbacks.jsonl`, so a fallback is never silent and how often each
kind happens can be counted:

```json
{ "at": "2026-12-01T11:00:00.000Z", "source": "loop:reviews", "kind": "snapshot_full_sweep",
  "pr": null, "head": null, "from": "incremental", "to": "full sweep",
  "reason": "snapshot unreadable (loops/reviews/prs-snapshot.json is not a hud.prs-snapshot/1 document)",
  "changed_outcome": false }
```

`source` is `loop:<name>` or `review`; `pr` is `owner/repo#N` when known;
`reason` is the real error text; `changed_outcome` is true when what got
posted, or whether anything got posted, differs from the path without the
fallback. A write that fails is dropped with one line on stderr and never
breaks the caller. The loops write (`loop/fallbacks.mjs`):

| kind | when | changed_outcome |
|---|---|---|
| `snapshot_full_sweep` | an incremental pass was due, and a full sweep ran because the PR snapshot was missing, unreadable, from other queries or flags, or from the future. The scheduled `--full-every` sweep is not a fallback | false |
| `graphql_budget_lowest` | the reserve check stood on a GraphQL reading lower than the one just taken (a kept one still in force, or an earlier one this pass), or on a kept one when none could be taken. This is the designed path for one token answered from two budgets, so it is recorded at most once per budget window (the standing reading's reset; the readings of a recorded window carry `noted` in `graphql-quota.json`), and neither counted in `fallbacks today` nor listed by `pending` | false |
| `discovery_skipped_reserve` | a pass skipped to leave the `--graphql-reserve` | false |
| `reserve_check_skipped` | no GraphQL reading could be taken at all, so the pass went ahead without the reserve check | false |
| `triage_fallback` | `act.triage` failed, timed out or printed no mode, so the act runs in full mode | false |

The review skill writes its own (`gate_downgrade`, `gate_held`,
`request_changes_downgrade`, `render_fallback`, `rest_recheck`; see its
SKILL.md) with its own appender: the two sides share the file format, never
code. A discover records only when its wait file is a loop's
(`<root>/loops/<name>/discover-wait.json`), so a hand run writes nothing.

`hud loop status <name>` counts today's (the local day its spend line uses):
this loop's `loop:<name>` records and the `review` records whose pull request
is one of the loop's items, by kind, with the last one (`graphql_budget_lowest`
left out: it is the designed path, kept in the ledger only as evidence),
`fallbacks today: 3 (gate_held 1, snapshot_full_sweep 2), last: gate_held
could not read check runs at <sha>: ... HTTP 503 ... at <iso>`; nothing when
there were none. The outcome-changing review records are rows in `hud loop
pending` until answered ([What waits on you](#what-waits-on-you)); the rest
are only counted.

## On a card

```toml
[cards.loops]
kind    = "cmd"
shape   = "loop"
title   = "Loops"
scope   = "open"
refresh = "1m"
cmd     = ["hud", "loop", "status", "--rows", "--stores"]
```

`--stores` also reads the loops in every read-only store, so a HUD on one
machine shows the loop another machine runs, from its synced tree (about a
minute behind). Rows from a store name it: `reviews (workstation)`.

One row per item: lane, status, title and why. `scope = "open"` hides done and
skipped items.

## Bundled discover commands

### `loops/github-prs.mjs`

Open pull requests from GitHub searches (`--query`) or named one by one
(`--pr`, found while it is open), through `gh`. A search is read page by page,
20 at a time so GitHub does not time out, up to 300 results per query; a page
GitHub answers with a 502, 503 or 504 is retried twice. So an older pull
request that sorts past the first page is still found.

```
node {machinery}/loops/github-prs.mjs --query "<search>" | --pr owner/repo#N [--weight N] [...]
                                      [--team org/slug ...] [--group org/slug ...]
                                      [--skip-reviewed-at-head] [--bot-max-lines N]
                                      [--ci] [--review-gated <regex>]
                                      [--requested] [--request-source slack|hand]
                                      [--despite-changes-requested] [--followup]
                                      [--graphql-reserve N] [--full-every 1h]
```

- **id** `owner/repo#N`; **generation** the head commit, so only a push is
  new work. **replies** counts comments from people (not bots, not you) since
  your own last review, and **attention** announces them: a reply wants an
  answer from you, not another review.
- **paths** the changed files, **tickets** ids like `ABC-123` in the title,
  branch or body, **repo**, **number**, **head**, **url**, **title**,
  **author**, **weight** from the query that found it (the heaviest when
  several did), **groups** the `--group` teams its author is in, for lanes,
  **waiting_since** your last review, else when it was opened,
  **changed_at** the head commit's date, for `quiet`.
- **hold**: one another person reviewed at its current head while a review
  request to you, or to a `--team org/slug` you named, is still pending. It
  wants your call, often a quick approval, not another full review. A
  requested item (the loop runs its `request` command with
  `HUD_LOOP_REQUEST=1`, or pass `--requested`) is never skipped for this,
  the rules are the same whoever asked (`HUD_LOOP_REQUEST_SOURCE`, or
  `--request-source slack|hand`, is recorded, not weighed):
  - **another person approved at the current head**: the ask goes past it.
    The item is dispatched with the attention
    `asked: <login>'s approval at this head does not hold an ask`, shown in
    `hud loop status` and on its `--dry-run` line, and the review names the
    approval so the post weighs it.
  - **another person requested changes at the current head**: held,
    `<login> requested changes at this head; …`, kind `you`, unless the
    request said `--despite-changes-requested`
    (`HUD_LOOP_DESPITE_CHANGES_REQUESTED=1`). The hold is on the head, so a
    push re-arms the standing request.
  - A changes-requested at an older head does not hold: the review checks
    whether it was addressed (and the post step refuses an approval over a
    standing changes-requested).
  - An ask still waits on running checks, the caps, the budget and a draft,
    and is skipped when your own review is at the current head.

  Each item also carries **additions**, **deletions**, **changed_lines**, a
  600-character **body_excerpt** and a **reviews_summary**, for a loop's
  [triage](#triage).
  With `--ci`, also held while the head's checks are failing or still
  running: a red pull request is the author's to fix first, and one whose
  checks still run is likely to be pushed to again. The hold lifts on the
  first pass after the checks go green. Checks that wait on a review (a
  codeowners or approval gate, or the names `--review-gated` matches) don't
  count. **checks** carries the head's rollup state. Which names wait on a
  review, and which states fail or pass, follow
  [Check and bot rules](#check-and-bot-rules).
- **followup** (`--followup`): a head you already reviewed that someone
  answered since is an item with `mode: "followup"` and a generation of its
  own. See [Follow-ups](#follow-ups).
- **skip**: drafts, your own pull requests, one you already reviewed at its
  current head (with `--followup`, only while nobody answered since), and optionally one another person
  already reviewed at its current head when nothing waits on you, or a bot's
  pull request over N lines.
- **Precedence**: the skip and hold rules above are applied first match
  wins, in the order of the exported `RULES` table in
  `loops/github-prs.mjs`; each rule there carries a one-line `why`. That
  table, not this list, is the order.
- **GraphQL reserve** (`--graphql-reserve N`, default 500, `0` off): the
  hourly GraphQL budget is per account, shared with `gh` at your prompt and
  every other tool. A pass that would start with fewer points left fails
  before any search, `GitHub GraphQL budget low: R of L left until HH:MM UTC`,
  so the loop never spends the last of it. It asks GraphQL itself
  (`query { rateLimit { limit remaining resetAt } }`), not `gh api
  rate_limit`, whose graphql bucket has been seen reporting thousands of
  points left while GraphQL's own count was 0 and every query was refused.
  GraphQL's own `rateLimit` has also been seen answering one token from two
  budgets at random (thousands left with one reset, 0 with an earlier one),
  so no single reading is trusted: each is kept, in
  `loops/<name>/graphql-quota.json`, until its own reset, and the guard acts
  on the lowest one still in force. If it cannot ask, the pass goes ahead.
- **Rate-limit refusals** are named and waited out. Every call runs
  `gh api --include`, so the response headers (`x-ratelimit-resource`,
  `-remaining`, `-reset`, `retry-after`) come back on a failure too; gh
  itself prints only one line ("API rate limit already exceeded for user ID
  n."), which cannot tell the two limits apart. A refusal is the
  **primary** limit when the resource has 0 left (waited out to its reset),
  and a **secondary** (short-term) one when GitHub sends `retry-after`, a 429,
  says "secondary rate limit", or refuses while points remain. A refused
  GraphQL call that came with no headers is settled by GraphQL's own
  `rateLimit`, read three times and taken at its lowest with the readings
  still in force (a refusal is the truth, so a budget at 0 is looked for):
  points left is secondary, none is primary. The pass fails with one line
  naming it, `GitHub refused gh api graphql: secondary limit (graphql 4038 of
  5000 left); waiting 60s, until 12:01 UTC: gh: ...`, and records the wait in
  `loops/<name>/discover-wait.json` (the loop passes the path as
  `HUD_LOOP_WAIT_FILE`). The wait is `retry-after` or the reset when GitHub
  gives one, else 60s, doubling on each repeat up to 15m; a pass that gets
  through removes the file, so the next refusal starts at 60s again. Until
  then each pass skips discover and requests, asks GitHub nothing, and fails
  with `discover waits until HH:MM UTC (Nm): <reason>`; `hud loop status`
  shows the same line. Any discover command may use the file: `{ "until":
  ISO time, "reason": "..." }`; one missing, unreadable or past never stops a
  pass.

#### Check and bot rules

The canonical rule for reading checks and authors is a plain data file in the
review skill, `skills/review/data/checks.json` (`review.checks/1`): the
review-gated regex (`review_gated`, compiled with `review_gated_flags`), the
`failing_states` and `passing_states`, and the bot login rule
(`bot_login_suffixes`, matched at the end of a login, and `bot_login_names`,
matched at its start before a word boundary, case ignored). This command
reads it at runtime as JSON, from `../../skills/review/data/checks.json`
relative to `hud/loops/`; the review skill's `freshness.mjs` and `bots.mjs`
read the same file, so the hold and the post read a check, and a bot, the
same way. Edit the file, not either reader.

- **Override.** `--review-gated <regex>` still replaces the file's
  review-gated rule for one loop (the review skill's is
  `FRESHNESS_REVIEW_GATED`).
- **Standalone.** Where the file is missing or does not parse (a hud
  installed without the skills beside it) the command uses built-in values,
  today's values of the file; a field missing or malformed keeps its
  built-in. A test pins the built-ins to the file.
- **Bots.** An author is a bot when GitHub types it `Bot` or its login
  matches the rule. One intended difference from the review skill: an entry
  with no author at all (a deleted account) counts as a bot here, since
  nobody can be named as having answered, so it never re-arms a follow-up.
- **Posted at the head.** Not in the file, and different on purpose by what
  is asked. Whether a head is one you reviewed (`--followup`, the skip rule)
  takes any review of yours at it; a review run's result is posted by any
  review of yours at its head (`posted-at-head.mjs`, and the snapshot); a
  follow-up's draft only by one submitted after the draft
  ([What waits on you](#what-waits-on-you)).

#### The PR snapshot

A loop's discover keeps what each pass read in `loops/<name>/prs-snapshot.json`,
beside the wait file (only a discover run by a loop, with only `--query`s,
keeps one; a `--pr` lookup reads what it names). Between full sweeps a pass
does not read every page again. It asks GitHub three cheaper things:

1. **A probe**: every pull request the snapshot holds, a hundred to a call,
   for its `updatedAt`, state, head and checks rollup. A call has no
   connection but the head commit's, so it costs about a point however many
   it names.
2. **Each query updated since the last pass** (less a two-minute overlap),
   pages of 5, not 20: GraphQL charges a page by the results it asks for.
   New pull requests come from here, with every field.
3. **A re-read** of only those the probe saw move (a new `updatedAt`, head
   or rollup) that the search did not already return, twenty to a call.

With `--ci`, each head's checks come with the search and the re-read; a red
or running head reused from the snapshot is asked again, fifty heads to a
call, since its checks can change without its `updatedAt` moving. No check
is asked one pull request at a time. `--group` members are read on full
sweeps and reused between them.

A **full sweep** (every page of every query, as before snapshots) runs on its
own cadence, `--full-every` (default `1h`), and whenever the snapshot is
missing, unreadable, from other queries or flags, or from the future. It
catches what an incremental pass cannot see: a pull request that left a
search without moving (between sweeps it stays an item, from its last read,
and a skipped one if it moved since), and fields GitHub changes without
bumping `updatedAt` (a thread resolved, a team's members). A full sweep the
snapshot forced, rather than the cadence, is a `snapshot_full_sweep` line in
[`fallbacks.jsonl`](#fallbacks), with which of those it was.

A pull request the probe or a search finds merged or closed leaves the items
and is remembered under `closed` for 14 days. One that left the search, and
any the loop holds (`status: "held"` in `loops/<name>/state.json`) that left
it, is watched: probed each pass until it merges, closes, or is 14 days
unseen. Items are the same for the same pull-request state: the snapshot
keeps each pull request as the search returned it and builds items from it
with the same code.

```json
{
  "schema": "hud.prs-snapshot/1",
  "key": "<the queries and flags it was read with>",
  "viewer": "octo-cat",
  "at": "<this pass>", "full_at": "<the last full sweep>", "full_every_ms": 3600000,
  "members": { "org/team": ["octo-cat"] },
  "queries": [{ "q": "is:open is:pr review-requested:@me", "weight": 0, "refs": ["o/r#123"] }],
  "prs": { "o/r#123": { "updatedAt": "...", "state": "OPEN", "head": "<sha>", "rollup": "SUCCESS",
                        "member": true, "seen_at": "...", "node": { "...": "the search result" } } },
  "closed": { "o/r#124": { "state": "MERGED", "at": "...", "head": "<sha>" } },
  "last_pass": { "mode": "incremental", "reread": 3, "reused": 292, "requests": 6, "points": 14, "at": "..." }
}
```

`node.updatedAt` older than the entry's `updatedAt` means the pull request is
watched and moved since it was last read: its state and head are current, its
reviews are not. `hud loop status <name>` shows the snapshot in one line:
`discovery snapshot: 2m old; last pass incremental: re-read 3, reused 292, 6
requests, 14 points; full sweep 41m ago, next due 13:00 UTC`.

**Who reads it.** `hud loop pending` and a pass's forgetting, when it is
younger than twice the loop's `every` ([What waits on
you](#what-waits-on-you)). The review skill's queue board
(`skills/review/scripts/review-queue.mjs`) reads it as plain JSON when its
job names it, `--pr-snapshot ~/hud/loops/reviews/prs-snapshot.json` (or
`REVIEW_PR_SNAPSHOT`), and stands on it while it is younger than
`--pr-snapshot-max-age` minutes (default 10, twice a 5-minute `every`),
asking GitHub only about the pull requests it does not hold. The review
skill's post-time recheck does not read it: a post is checked against
GitHub itself, at the moment of posting.

**What a pass costs.** GraphQL charges a query about one point per hundred
connection lookups it asks for. A full page of 20 with `--followup` and
`--ci` measured 22 points (GraphQL's own `rateLimit(dryRun: true)`), most of
it the review threads' comments (50 threads by 20 comments, twice with
`--followup` for each thread's opener); about 11 without `--followup`. Each
review's comment count (`comments { totalCount }`, for the bare re-approval
rule) adds a lookup per review, up to about 10 points more a page. For about
300 open pull requests a full sweep is 15 pages, 330 to 480 points, and
before snapshots every pass was one, plus a request per red or running head
with `--ci`. An incremental pass is three probe calls (about a point each),
a page of 5 per query (a quarter of a full page), and the re-reads of what
moved (one to two points per pull request): typically 10 to 30 points and
under ten requests. A 5-minute loop goes from 4,000 to 6,000 points an hour
(more than the 5,000 an account has) to 500 to 800.

### `loops/slack-watch.mjs`

A watch that runs outside any session: it finds review requests, replies in
their threads, and the operator's own commands in Slack, and turns them into
work for another loop or a notification for a person. A pass with nothing new
prints `[]` and nothing else, so an idle watch reaches no session and no chat.

- **discover** runs a headless, read-only detector (`claude -p` with only
  Slack's read and search tools, a small model, and a budget) over each search,
  the command channel and every watched thread, each since its own cursor.
  Cursors move only after a good detector run, and only as far as the newest
  message the detector reported from that source. Where a pass starts is not
  left to the model: a search is bounded by the search tool's `after`
  parameter (a Unix timestamp) and never the `after:` filter, which takes a
  date and so drops the cursor's whole day; results are read oldest first,
  every page, so a backlog longer than one page is not cut to its newest
  twenty; and a cursor the model claims beyond what it reported is ignored,
  since moving to it would skip the messages in between for good. A watch
  stopped for hours therefore picks up where it stopped. A source with no
  cursor yet starts `lookback_hours` ago (default 24), not at the beginning
  of a search's history.
- **act** handles one item:
  - `request`: a top-level post naming a PR nobody has asked for yet. Each
    open PR that is yours is queued on the review loop with `hud loop
    request`, naming the message as its source (so posting the review closes
    it out there, see
    [Closing out a review asked for in Slack](#closing-out-a-review-asked-for-in-slack)),
    and its thread is watched for `thread_days` (default 7). The message gets
    no reaction yet: the review loop adds the start reaction when it
    dispatches the review (see
    [Closing out a review asked for in Slack](#closing-out-a-review-asked-for-in-slack)). A PR is yours when it requests your GitHub
    login (`github`, or `gh api user` when unset) or one of `teams` (matched
    with or without the org), or when you have reviewed it before, since a
    review clears the request. A shared channel carries other teams' PRs
    too; those are left alone, and so is one that is merged, closed or not
    found (a 404). A read that gets no answer (a rate limit, a timeout, any
    other error) settles nothing: the act changes nothing, leaves no done
    mark and exits non-zero, so the ask stays in the backlog and the loop
    retries it after its backoff, as a failed attempt; after
    `caps.attempts` of them it is deadlettered, which `notify.outcomes`
    can announce. A direct
    message to you (an IM channel) is exempt: asking you is the request.
    When nothing in a post is yours there is no queue and no thread,
    and the done mark lists each skipped PR with its reason. A reply
    carrying a link, or a second post of the same PR, is not a request.
  - `reply`: someone else's reply in a watched thread. A fix or a re-request
    queues each open PR again; a question or pushback reaches the operator
    through `notify`; a thanks, or every PR merged, closed or not found, ends
    the watch. A PR whose state cannot be read leaves the reply pending, as
    for a request.
  - `command`: the operator's own line starting with one of the command
    prefixes, in the command channel. It goes to `notify` verbatim, for a
    session to act on.
  - `settle`: an ask showing our start reaction that ended with no post from
    us (found by discover, see
    [An ask that ends with no post from us](#an-ask-that-ends-with-no-post-from-us)):
    the start reaction comes off and the settled one goes on.

The config file is local and personal (ids and channels live there, never in
this repo). An example loop definition, with the config at
`$HUD_ROOT/watch.json`:

```json
{
  "schema": "hud.loop/1",
  "title": "Slack watch",
  "every": "3m",
  "caps": { "per_day": 200, "concurrent": 2, "attempts": 2 },
  "discover": ["node", "{machinery}/loops/slack-watch.mjs", "discover", "--config", "{root}/watch.json", "--name", "watch"],
  "act": {
    "cmd": ["node", "{machinery}/loops/slack-watch.mjs", "act", "--config", "{root}/watch.json", "--name", "watch",
            "--kind", "{kind}", "--key", "{key}", "--channel", "{channel}", "--ts", "{ts}", "--thread", "{thread}",
            "--from", "{from}", "--class", "{class}", "--refs", "{refs}", "--text", "{text}"],
    "timeout": "5m"
  },
  "done": { "file": "watch/watch/done/{key}.json" }
}
```

and the config:

```json
{
  "self": "<your Slack member id>",
  "loop": "<the review loop's name>",
  "hud": "hud",
  "searches": [
    { "id": "requests", "keywords": ["github.com/<org>/<repo>/pull"], "in": ["<channel id>", "<channel id>"] },
    { "id": "dms", "keywords": ["github.com/<org>/<repo>/pull"], "channel_types": "im,mpim" }
  ],
  "commands": { "channel": "<your self-DM id>", "prefix": ["cc:", "cc "] },
  "github": "<your GitHub login>",
  "teams": ["<org>/<team slug>"],
  "thread_days": 7,
  "lookback_hours": 24,
  "detector": { "model": "haiku", "budget_usd": "0.10" },
  "senders": { "apps": "people", "vip": ["<user id>"], "groups": ["<user group id>"] },
  "max_refs": 20,
  "settle_every_min": 15,
  "notify": ["<a command that reaches you>", "{text}"]
}
```

`hud` is the command the watch runs for the review loop: `hud` on `PATH` when
unset, or a path, where a leading `~/` is your home directory
(`"~/.local/bin/hud"`), so the config needs no absolute home path.

### Who an ask counts from

`senders` (slack-senders.mjs) decides which messages are asks:

- `apps`: a message a person sends through an app or agent is flagged by
  Slack as a bot message, though it carries the person's user id. `people`
  (the default) searches with bot messages included and keeps those whose
  author's profile is a person, not a bot or app user. `vip` keeps them
  only from VIP senders, and `none` leaves them out. Whether an author is a
  person comes from the profile's flags, never the name. Each is looked up
  once and cached under `watch/<name>/senders.json` for `ttl_hours`
  (default 24).
- VIP senders are `vip` ids, members of the user groups in `groups`, and the
  members of `github_teams` that map to a Slack user exactly. Group members
  come from `group_members_cmd` (`["<cmd>", "{group}"]`, printing member
  ids), since the Slack read tools list no group members. A group it cannot
  resolve counts as empty. A team member maps only when their public GitHub
  email matches exactly one Slack user. Whatever does not resolve is
  written to `loops/<name>/discover-warnings.json`, and `hud loop list`
  shows it under the loop, which stays valid.
- A channel watch is a search with `channels` and `from: "vip"`. Only VIP
  senders count there, unless `mentions: true` also admits a message that
  mentions you or one of your `groups`. Its PRs still pass the same
  yours-or-your-teams check as any other ask.

```json
"searches": [
  { "id": "dms", "keywords": ["github.com/", "/pull/"], "channel_types": "im,mpim" },
  { "id": "team-asks", "channels": ["<channel id>"], "from": "vip", "keywords": ["github.com/", "/pull/"], "history": true }
]
```

`"history": true` on a search with `in` or `channels` also reads those
channels' history since the search's cursor, every page, and counts every
top-level message naming a pull request as a hit for that search, whether or
not search returned it. Slack search can miss a link glued to the text before
it, like `:emoji:<https://github.com/o/r/pull/12>`; the read is the backstop.
The model only makes the reads (the reader, below); code parses what Slack
returned and decides what is an ask, so the backstop is as testable as the
rest. A channel it cannot read, or that runs past 10 pages in one pass, gives
no hits that pass and a warning in `hud loop list`, so its cursor never moves
past a message nobody read. It costs one reader run per pass (more when a
channel has more than 100 new messages), so turn it on for the channels where
asks come in, not for DMs.

Refs come from each ask's message as read, in the order written: pull URLs
(Slack's `<url|label>` markup included), bare `owner/repo#N`, and in a
watched thread whose PRs share one repo, bare `#N`. A message naming more
than `max_refs` (default 20) reaches you through `notify` instead of
queueing. A message asking for a PR another message already asked for adds
itself as a source of it (so close-out reacts there too) and queues nothing.

Cost: a pass with no hits costs what it did, one detector run. A pass with
hits adds one reader run, making one read per hit and one per uncached
author or email. Group and team lookups are commands (no model), cached.

State lives under `$HUD_ROOT/watch/<name>/`: `cursors.json` (discover's),
`threads/<channel>-<ts>.json` (one per watched thread, written by the act
that started it, so concurrent acts never share a file), `done/<key>.json`
(the done marks; a request's names its channel, ts and the PRs it queued),
`settle.json` (when discover last asked whether claimed asks settled) and
`backlog.json`. The cursor moves past every hit a good pass reports, so an ask
the loop could not take that tick (`concurrent`, a cap, a hold) would never be
found again. `backlog.json` keeps every item found and not yet acted on, and
discover offers it again each pass until its done mark appears. One carried
longer than `backlog_days` (default `thread_days`) is dropped and named in
`discover-warnings.json`.
