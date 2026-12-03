#!/usr/bin/env bash
# pr-context.sh — the stable entry point for scripts/pr-context.mjs, which
# gathers a PR's claims, reviews, threads, bot findings, linked tickets and
# similar PRs as one JSON document. See that file's header for the document's
# shape and `--help` for usage.
#
# Kept as a shell entry point because skills call it by this name and
# scripts/install.sh links it onto PATH. It resolves its own physical location
# first: on PATH it is normally a symlink into this repo, and the .mjs sits
# beside the real file, not beside the link. macOS has no `readlink -f`, hence
# the loop.
set -euo pipefail
SELF="${BASH_SOURCE[0]}"
while [ -L "$SELF" ]; do
    DIR="$(cd -P "$(dirname "$SELF")" && pwd -P)"
    SELF="$(readlink "$SELF")"
    [[ "$SELF" == /* ]] || SELF="$DIR/$SELF"
done
HERE="$(cd -P "$(dirname "$SELF")" && pwd -P)"
command -v node >/dev/null || { echo "pr-context: node not found" >&2; exit 1; }
exec node "$HERE/pr-context.mjs" "$@"
