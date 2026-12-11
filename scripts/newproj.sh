#!/usr/bin/env bash
# newproj.sh <name> [branch]
#
# One project = one git worktree = one tmux session = one Claude Code session,
# all called <name>.
#
#   worktree  <repo>-<name>, beside the repo's main checkout
#   branch    [branch], default $NEWPROJ_BRANCH_PREFIX<name>; reused if it
#             exists, otherwise cut from the base (below)
#   tmux      session <name>, started in the worktree, its first window "claude"
#   claude    started with -n <name>; in a worktree that already existed it
#             continues the latest conversation there instead
#
# Rerunning it is safe: an existing worktree is reused, and an existing tmux
# session is switched to.
#
# The repo is the one the current directory is in (any worktree of it), or
# $NEWPROJ_REPO. The base is $NEWPROJ_BASE if set, else upstream/main when an
# `upstream` remote exists (a fork checkout), else origin's default branch.
#
# With no terminal on stdin (run by an agent, as the newproj skill does) or with
# NEWPROJ_DETACH=1, the session is created and left running without switching
# to it, so the caller's own session is not pulled away mid-turn.
set -euo pipefail

usage="usage: newproj.sh <name> [branch]   (name: letters, digits, - and _)"
name=${1:?$usage}
case $name in
  *[!A-Za-z0-9_-]*) echo "$usage" >&2; exit 2 ;;
esac

repo=${NEWPROJ_REPO:-$(git rev-parse --path-format=absolute --git-common-dir)}
# --git-common-dir names the main checkout's .git from inside any worktree.
repo=$(cd "${repo%/.git}" && git rev-parse --show-toplevel)
branch=${2:-${NEWPROJ_BRANCH_PREFIX:-$USER/}$name}
wt=$repo-$name

detach=${NEWPROJ_DETACH:-}
[ -t 0 ] || detach=1

go_to() {
  if [ "$detach" = 1 ]; then
    echo "switch to it with: tmux switch-client -t '=$name'   (or attach -t '=$name' outside tmux)"
    return
  fi
  if [ -n "${TMUX:-}" ]; then tmux switch-client -t "=$name"; else tmux attach -t "=$name"; fi
}

if tmux has-session -t "=$name" 2>/dev/null; then
  echo "tmux session $name already exists"
  go_to
  exit 0
fi

if [ -d "$wt" ]; then
  echo "reusing worktree $wt ($(git -C "$wt" branch --show-current))"
  cmd="claude -n $name --continue || claude -n $name"
else
  if [ -n "${NEWPROJ_BASE:-}" ]; then
    base=$NEWPROJ_BASE
  elif git -C "$repo" remote get-url upstream >/dev/null 2>&1; then
    base=upstream/main
  else
    base=$(git -C "$repo" symbolic-ref -q --short refs/remotes/origin/HEAD || echo origin/main)
  fi
  git -C "$repo" fetch -q "${base%%/*}" "${base#*/}"
  if git -C "$repo" show-ref -q --verify "refs/heads/$branch"; then
    git -C "$repo" worktree add "$wt" "$branch"
  else
    git -C "$repo" worktree add -b "$branch" "$wt" "$base"
  fi
  cmd="claude -n $name"
fi

tmux new-session -d -s "$name" -n claude -c "$wt" "$cmd"
echo "started $name: $wt on $(git -C "$wt" branch --show-current)"
go_to
