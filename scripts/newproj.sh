#!/usr/bin/env bash
# newproj.sh [-b branch] <name> [path]
#
# One project = one git worktree = one tmux session = one Claude Code session,
# all called <name>.
#
#   repo      the repo [path] is in (any directory of it, or of one of its
#             worktrees); default the current directory
#   worktree  <repo>-<name>, beside the repo's main checkout
#   branch    -b <branch>, default $NEWPROJ_BRANCH_PREFIX<name> (prefix default
#             $USER/); reused if it exists, otherwise cut from the base (below)
#   tmux      session <name>, started in the worktree, its first window "claude"
#   claude    started with -n <name>; in a worktree that already existed it
#             continues the latest conversation there instead
#
# Rerunning it is safe: an existing worktree is reused, and an existing tmux
# session is switched to.
#
# The base is $NEWPROJ_BASE if set, else upstream/main when an `upstream`
# remote exists (a fork checkout), else origin's default branch.
#
# When the `hud` command is installed, the project also gets a HUD project
# (projects/<name>/CONTEXT.md, through `hud new context`), unless it already has
# one or NEWPROJ_HUD=0.
#
# With no terminal on stdin (run by an agent, as the newproj skill does) or with
# NEWPROJ_DETACH=1, the session is created and left running without switching
# to it, so the caller's own session is not pulled away mid-turn.
set -euo pipefail

usage="usage: newproj.sh [-b branch] <name> [path]   (name: letters, digits, - and _)"
branch=
while getopts b: opt; do
  case $opt in
    b) branch=$OPTARG ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
done
shift $((OPTIND - 1))
[ $# -ge 1 ] && [ $# -le 2 ] || { echo "$usage" >&2; exit 2; }
name=$1
case $name in
  *[!A-Za-z0-9_-]*) echo "$usage" >&2; exit 2 ;;
esac

# --git-common-dir names the main checkout's .git from inside any worktree, so
# a path in a worktree still puts the new worktree beside the main checkout.
common=$(git -C "${2:-.}" rev-parse --path-format=absolute --git-common-dir) || {
  echo "newproj: ${2:-the current directory} is not in a git repo" >&2
  exit 2
}
repo=$(dirname "$common")
branch=${branch:-${NEWPROJ_BRANCH_PREFIX:-$USER/}$name}
wt=$repo-$name

hud_project() {
  [ "${NEWPROJ_HUD:-1}" != 0 ] && command -v hud >/dev/null 2>&1 || return 0
  local gh
  gh=$(git -C "$repo" remote get-url upstream 2>/dev/null || git -C "$repo" remote get-url origin 2>/dev/null || true)
  gh=$(printf '%s\n' "$gh" | sed -nE 's#^.*github\.com[:/]([^/]+/[^/]+)$#\1#p')
  gh=${gh%.git}
  # hud new refuses, writing nothing, when the project already has a brief.
  if hud new context --project "$name" ${gh:+--set "repos=$gh"} --summary "worktree $(basename "$wt")" >/dev/null 2>&1; then
    echo "hud project $name: projects/$name/CONTEXT.md"
  else
    echo "hud project $name: already there (or hud refused); left as is"
  fi
}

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
hud_project
go_to
