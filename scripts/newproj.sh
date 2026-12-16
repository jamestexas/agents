#!/usr/bin/env bash
# newproj.sh [-b branch] <name> [path]
#
# One project = one git worktree = one tmux or Rex session = one Claude Code
# session, all called <name>.
#
#   repo      the repo [path] is in (any directory of it, or of one of its
#             worktrees); default the current directory
#   worktree  <repo>-<name>, beside the repo's main checkout
#   branch    -b <branch>, default $NEWPROJ_BRANCH_PREFIX<name> (prefix default
#             $USER/); reused if it exists, otherwise cut from the base (below)
#   session   <name> in the configured multiplexer, started in the worktree,
#             its first window "claude"
#   claude    started with -n <name>; in a worktree that already existed it
#             continues the latest conversation there instead
#
# The multiplexer is $AGENTS_MUX, else `mux=` in
# ${XDG_CONFIG_HOME:-~/.config}/agents/config, else tmux: `mux=tmux` or
# `mux=rex`.
#
# Rerunning it is safe: an existing worktree is reused, and an existing session
# is switched to.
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

config_mux() {
  local f=${XDG_CONFIG_HOME:-$HOME/.config}/agents/config v=
  if [ -r "$f" ]; then
    v=$(sed -nE 's/^[[:space:]]*mux[[:space:]]*=[[:space:]]*([a-z]+)[[:space:]]*$/\1/p' "$f" | tail -n 1)
  fi
  printf '%s\n' "${AGENTS_MUX:-${v:-tmux}}"
}
mux=$(config_mux)
# rex is on PATH only in terminals Rex opened, so from tmux fall back to the
# server's own copy, which Rex keeps current across updates.
rex_bin=${REX_BIN:-$(command -v rex || echo "$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex")}
case $mux in
  tmux) ;;
  rex) command -v jq >/dev/null || { echo "newproj: mux=rex needs jq" >&2; exit 2; } ;;
  *) echo "newproj: mux must be tmux or rex, not '$mux'" >&2; exit 2 ;;
esac

detach=${NEWPROJ_DETACH:-}
[ -t 0 ] || detach=1

# rex_session NAME: the ID of the Rex session labelled NAME, if there is one.
rex_session() {
  "$rex_bin" session ls --json | jq -r --arg n "$1" 'first(.sessions[] | select(.label == $n) | .session_id) // empty'
}

go_to() {
  if [ "$mux" = rex ]; then
    local id
    id=$(rex_session "$name")
    if [ "$detach" = 1 ] || ! "$rex_bin" 'do' session.select session_id="$id" >/dev/null 2>&1; then
      echo "switch to it in Rex: session '$name' in the sidebar or the session picker (cmd+k)"
    fi
    return
  fi
  if [ "$detach" = 1 ]; then
    echo "switch to it with: tmux switch-client -t '=$name'   (or attach -t '=$name' outside tmux)"
    return
  fi
  if [ -n "${TMUX:-}" ]; then tmux switch-client -t "=$name"; else tmux attach -t "=$name"; fi
}

has_session() {
  case $mux in
    tmux) tmux has-session -t "=$name" 2>/dev/null ;;
    rex) [ -n "$(rex_session "$name")" ] ;;
  esac
}

if has_session; then
  echo "$mux session $name already exists"
  go_to
  exit 0
fi

if [ -d "$wt" ]; then
  echo "reusing worktree $wt ($(git -C "$wt" branch --show-current))"
  cmd="claude -n $name --continue || exec claude -n $name"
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
  cmd="exec claude -n $name"
fi

case $mux in
  tmux) tmux new-session -d -s "$name" -n claude -c "$wt" "$cmd" ;;
  rex) "$rex_bin" new "$name" -c "$wt" --window claude -- sh -c "$cmd" >/dev/null ;;
esac
echo "started $name: $wt on $(git -C "$wt" branch --show-current)"
hud_project
go_to
