# hud-pending

A Claude Code mod: one line above the prompt saying what the HUD's loops hold
for you, so a review rendered but not posted, or a run that gave up, reaches
you without your asking.

```
3 reviews ready: 1 APPROVE, 2 REQUEST_CHANGES · hud loop pending
```

## Where the line comes from

`hud loop pending --json` ([LOOPS.md](../../docs/LOOPS.md#what-waits-on-you)),
run at session start and every two minutes. That command checks each item
live (a review posted by hand drops off on the next call), across this tree
and the read-only stores, so a laptop sees the loops a workstation runs.

The line names, in order: results ready by verdict, items held for you,
items the loop gave up on, and how many could not be checked just now. It
shows nothing when the list is empty, when a survey holds the band, or when
the `hud` CLI is missing or fails (never a stale count).

## What it never does

- **Sends nothing anywhere.** It runs the `hud` CLI on this machine
  (argument list, no shell) and keeps one line of text in session state.
- **Posts nothing and picks no verdict.** It only counts what waits; run
  `hud loop pending` for the list, then post through the review tools.

## Develop

```bash
claude --plugin-dir ./hud/mod/hud-pending   # load with hot reload
claude plugin validate ./hud/mod/hud-pending
(cd hud/mod/hud-pending && claude plugin test)
```

Needs `hud` on PATH (`hud link`). Mods are early access; the API can change
between releases.
