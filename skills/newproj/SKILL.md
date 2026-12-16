---
name: newproj
description: >
  Start a new project as its own git worktree, tmux or Rex session, Claude
  Code session and HUD project, all with the same name, spawned from the
  current session without switching away from it. Use when the user says "new
  project", "spin up a session for X", "/newproj <name>", or wants another
  workstream running beside this one.
user-invocable: true
argument-hint: "<name> [path] [-b branch]"
allowed-tools: "Bash(newproj.sh:*)"
---

# newproj

Run:

```bash
newproj.sh [-b <branch>] <name> [path]
```

`[path]` is any directory in the repo the project belongs to, or in one of its
worktrees; leave it out for the current directory. Put `-b` first if the user
gave a branch.

`newproj.sh` is on PATH once `scripts/install.sh --apply` has linked it. If
`command -v newproj.sh` finds nothing, say so; don't call a relative path.

What it does, and what to tell the user afterwards:

- **Worktree** `<repo>-<name>` beside the repo's main checkout, on `-b
  <branch>` or `$USER/<name>`. An existing branch is checked out; a new one is
  cut from `upstream/main` in a fork checkout, else origin's default branch.
- **Session** `<name>` in the configured multiplexer, its window `claude`
  running `claude -n <name>`. If the worktree already existed, Claude continues
  that directory's latest conversation. The multiplexer is `$AGENTS_MUX`, else
  `mux=tmux` or `mux=rex` in `~/.config/agents/config`, else tmux; say which
  one it used.
- **HUD project** `projects/<name>/CONTEXT.md`, when `hud` is installed and the
  project has no brief yet. An existing brief is left alone. `NEWPROJ_HUD=0`
  skips it.
- **Detached.** Run from here it has no terminal, so it leaves the new session
  running and prints how to switch to it. Pass that line on; never switch the
  user's tmux client or Rex app for them.

Rerunning with the same name is safe: it reuses the worktree, the session and
the HUD project.

Before running it:

- `<name>` is letters, digits, `-` and `_`; it becomes the tmux or Rex session,
  the worktree suffix, the Claude session name and the HUD project.
- If the user names a branch that is someone else's or already has a worktree,
  ask; `git worktree add` refuses a branch checked out elsewhere.
