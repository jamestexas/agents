---
name: wt-triage
description: >
  Find and safely remove stale git worktrees: the ones orchestrator and
  sub-agent sessions leave behind. A read-only script sorts every worktree into
  REMOVE / REVIEW / KEEP, then you validate each one (PR, issue tracker, the
  default branch's history, ignored runtime state, running sessions) and remove
  only what the user approves, archiving anything not on a branch first. Use
  when disk is filling up, when the user asks "which worktrees are stale?",
  "clean up my worktrees", "/wt-triage", or before removing any worktree at all.
user-invocable: true
argument-hint: "[repo-dir]"
allowed-tools: "Bash(python3:*)"
---

# wt-triage

A worktree that looks clean can still hold the only copy of something.
Local tooling often keeps runtime state in gitignored paths inside the
checkout: Terraform state, a local cluster's config, env files, caches that
are slow to rebuild. `git status` hides ignored files, and
`git worktree remove` deletes them **without --force**. Treat the script's
REMOVE as a candidate, not a verdict.

## 1. Sort

```bash
python3 <this skill's base directory>/scripts/wt-triage.py [repo-dir] [--gh OWNER/NAME]
```

Read-only, but slow on a large repo: it runs `git status --ignored` in every
worktree, which can take several seconds each for big trees, so run it in the
background and redirect to a file. It prints a TSV: verdict, worktree, branch,
issue key parsed from the branch, PR state, uncommitted count, unpushed count,
in use, age of the last commit, why. Save it to the scratchpad and show the
user a summary by verdict, not the raw table.

- **KEEP**: a process runs in it, it holds ignored runtime state (`.state/`,
  `*.tfstate*`, `terraform.tfstate.d/`, `.env*`), or its PR is open. Never
  remove; don't propose it.
- **REMOVE**: PR merged or closed, nothing uncommitted, untracked or unpushed,
  no runtime state, nothing running inside.
- **REVIEW**: anything else; `why` says what.

The runtime-state patterns are a floor, not a full list. If the repo keeps
local state under other ignored names, check for those too
(`git status --porcelain --ignored` in the worktree).

## 2. Validate before proposing anything

For every REMOVE candidate and every REVIEW row you might propose:

- **Who uses it.** Check the user's other running agent sessions, if your
  harness can list them. Ask any that build, test or run local environments
  in this repo whether a worktree holds state they need. Their answer outranks
  the script.
- **Issue tracker.** If the issue column has a key, look it up in whatever
  tracker the team uses. The key is a guess from the branch name, so a failed
  lookup just means no issue. Done or canceled supports removal. Deferred or
  unassigned, with a clean and pushed tree, is removable. In progress means
  keep.
- **Default branch history.** For unpushed commits or uncommitted changes,
  search the default branch (`git log <remote>/<default> -i --grep=<issue key>`)
  to see whether the work landed under another branch or PR. Say which commit
  or PR superseded it; if nothing did, flag it as possibly unfinished.
- **What's actually there.** `git status --porcelain` and
  `git log HEAD --not --remotes`: name the files and commit subjects; don't
  just count them.

Then give the user one list with a reason per row, and wait for approval.
Approving one batch doesn't approve the next.

## 3. Archive, then remove

Before removing anything the user approved:

- **Detached HEAD with unpushed commits**: `git branch archive/<name> <sha>`,
  or the commits become unreachable.
- **Uncommitted or untracked work**: copy it to an archive directory outside
  the repo (e.g. `~/.local/share/worktree-archive/<YYYY-MM-DD>/`). Save diffs
  with `git diff --binary HEAD > <name>.patch` and verify each with
  `git apply --check --reverse`. Copy untracked files and `diff -r` them.
  Write a README with each item's source worktree, branch and base commit, and
  how to restore it.
- Commits on a branch survive removal: the local branch stays. Say so.

Remove:

- `git -C <main checkout> worktree remove <path>`, one at a time. Never
  `rm -rf`. If git refuses, the tree changed since triage: report it, don't
  force.
- `--force` only for a worktree whose archive you just verified, and only
  after rechecking that `git status --porcelain` still lists exactly the
  archived files.
- Recheck what's running in it right before removing (`lsof -a -d cwd -Fn`);
  the script's in-use column can be stale.
- Large worktrees take a while to delete, so run a batch in the background,
  then `git worktree prune`.
- Report how many were removed or skipped, and free disk space before and
  after (`df -h`).

## Cleanup etiquette

Before any disk cleanup, tell the user's other sessions that build or run in
this repo, and wait for an OK from any that is mid-build. That covers worktree
removal, build or module cache cleans and container image pruning. Deleting a
cache out from under a running build breaks it.
