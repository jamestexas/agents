#!/usr/bin/env bash
# pr-repo.sh <clone> — the repository a bare PR number means in a clone: the
# one its `upstream` remote names, else the one `origin` names.
#
# Prints what that remote's fetch URL is cut to and exits 0: a trailing .git
# goes, then everything up to the last two path segments. For the URLs GitHub
# gives for a repository that is owner/repo. A URL the cut cannot shorten is
# printed whole, and the host is not looked at, so a caller that needs a
# GitHub owner/repo checks what it got. Exits 1 when git names neither remote
# in <clone>, which is also its answer for a directory that is no repository
# and on a machine with no git. Exits 2 when it is not given exactly one
# directory.
#
# In this skill the rule is written here and nowhere else. review-evidence.sh
# asks this for `--pr N` and the driver (adapter/review.mjs) for `start N`, so
# one number cannot come to mean two repositories. The two commands below are
# the ones review-evidence.sh had inline, moved here unchanged.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: pr-repo.sh <clone>" >&2; exit 2; }
url="$(git -C "$1" remote get-url upstream 2>/dev/null || git -C "$1" remote get-url origin 2>/dev/null)" \
    || { echo "pr-repo: no origin/upstream remote in $1" >&2; exit 1; }
echo "$url" | sed -E 's#\.git$##; s#.*[:/]([^/]+/[^/]+)$#\1#'
