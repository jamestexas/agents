## Decision ledger

| # | Question | Settled by | Decision |
|---|---|---|---|
| 1 | Does the new guard run before the signature check? | call order in `git/diff.patch` hunk 1 vs `probes/go-graph/modmap-impact.out` | |
| 2 | Is the migration safe for a rolling deploy? [`probe:deploy/staging`] | `probes/deploy/staging.out` and `.err` | |
| 3 | Is the retry budget bounded? | `config.go` default in worktree | |
| 4 | Is skipping deep safe for the callers? [`deep-skip`] | `git/files`, `git/diff.patch`, `probes/go-graph/modmap-impact.out` | |
| 5 | Does the PR describe its scope? | `pr/context.json` title | |
| 6 | Are there existing thread asks? | `pr/context.json` threads | |

Questions asked: 6.
