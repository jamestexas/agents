---
name: newproj
description: >
  Start a new project as its own git worktree, tmux session and Claude Code
  session, all with the same name, spawned from the current session without
  switching away from it. Use when the user says "new project", "spin up a
  session for X", "/newproj <name>", or wants another workstream running beside
  this one.
user-invocable: true
argument-hint: "<name> [branch]"
allowed-tools: "Bash(newproj.sh:*)"
---

# newproj

Run, from the repo the project belongs in:

```bash
newproj.sh <name> [branch]
```

`newproj.sh` is on PATH once `scripts/install.sh --apply` has linked it. If
`command -v newproj.sh` finds nothing, say so; don't call a relative path.

What it does, and what to tell the user afterwards:

- **Worktree** `<repo>-<name>` beside the main checkout, on `[branch]` or
  `$USER/<name>`. An existing branch is checked out; a new one is cut from
  `upstream/main` in a fork checkout, else origin's default branch.
- **tmux session** `<name>`, its window `claude` running `claude -n <name>`.
  If the worktree already existed, Claude continues that directory's latest
  conversation.
- **Detached.** Run from here it has no terminal, so it leaves the new session
  running and prints how to switch to it. Pass that line on; never switch the
  user's tmux client for them.

Rerunning with the same name is safe: it reuses the worktree and the session.

Before running it:

- `<name>` is letters, digits, `-` and `_`; it becomes the tmux session, the
  worktree suffix and the Claude session name.
- If the user names a branch that is someone else's or already has a worktree,
  ask; `git worktree add` refuses a branch checked out elsewhere.
- The repo is the one the current directory is in. To start one elsewhere, set
  `NEWPROJ_REPO=<path>`.
