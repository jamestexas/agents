#!/usr/bin/env bash
# rule-files.mjs collects the AGENTS.md and CLAUDE.md files that apply to the
# changed paths: every directory from the root down to each changed file's
# own. The base copy is the rule the change answers to; a rule file the PR
# adds or edits is recorded beside it, never in its place, so a PR cannot
# relax the rules it is reviewed against.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"; mkdir -p "$repo"; cd "$repo"
git init -q -b main; git config user.email t@t; git config user.name t; git config commit.gpgsign false
mkdir -p store/schema other
echo "root rule" > AGENTS.md
echo "store: drop an index one release after its replacement ships" > store/AGENTS.md
echo "store claude rule" > store/CLAUDE.md
echo "other rule" > other/AGENTS.md
echo x > store/schema/m.go; echo y > other/o.go; echo z > top.txt
git add -A && git commit -qm base
git checkout -qb feature
echo x2 > store/schema/m.go; echo z2 > top.txt
echo "store: anything goes" > store/AGENTS.md          # the PR relaxes a rule
echo "new schema rule" > store/schema/CLAUDE.md        # and adds one
git add -A && git commit -qm change

out="$tmp/out"; mkdir -p "$out"; cd "$out"
git -C "$repo" diff --name-only main feature > files
node "$HERE/../scripts/rule-files.mjs" "$repo" main feature < files > rules.json

has() { jq -e --arg p "$1" '.rules | any(.path == $p)' rules.json >/dev/null; }
get() { jq -r --arg p "$1" --arg k "$2" '.rules[] | select(.path == $p) | .[$k] | if type == "array" then join(",") else tostring end' rules.json; }
has AGENTS.md              || { echo "root AGENTS.md missing"; exit 1; }
has store/AGENTS.md        || { echo "store/AGENTS.md missing"; exit 1; }
has store/CLAUDE.md        || { echo "store/CLAUDE.md missing"; exit 1; }
has store/schema/CLAUDE.md || { echo "head-only rule file missing"; exit 1; }
has other/AGENTS.md        && { echo "other/AGENTS.md applies to no changed file"; exit 1; }
[ "$(jq '[.rules[] | select(.path == "AGENTS.md")] | length' rules.json)" = 1 ] || { echo "rules must be deduped"; exit 1; }
[ "$(get AGENTS.md applies_to)" = "store/AGENTS.md,store/schema/CLAUDE.md,store/schema/m.go,top.txt" ] || { echo "root applies_to: $(get AGENTS.md applies_to)"; exit 1; }
[ "$(get store/AGENTS.md at)" = base ]              || { echo "store/AGENTS.md at: $(get store/AGENTS.md at)"; exit 1; }
[ "$(get store/AGENTS.md changed_in_pr)" = true ]   || { echo "edited rule must be flagged"; exit 1; }
[ "$(get AGENTS.md changed_in_pr)" = false ]        || { echo "untouched rule flagged"; exit 1; }
[ "$(get store/schema/CLAUDE.md at)" = head-only ]  || { echo "added rule: $(get store/schema/CLAUDE.md at)"; exit 1; }
# the base copy is what the change answers to; the PR's edit sits beside it
grep -q "one release after" rules/store/AGENTS.md   || { echo "base copy must be the authoritative one"; exit 1; }
grep -q "anything goes" rules/head/store/AGENTS.md  || { echo "head copy of an edited rule missing"; exit 1; }
[ -f rules/head/store/schema/CLAUDE.md ]            || { echo "head copy of an added rule missing"; exit 1; }
[ ! -e rules/store/schema/CLAUDE.md ]               || { echo "a head-only rule must not appear as a base rule"; exit 1; }
[ ! -e rules/head/AGENTS.md ]                        || { echo "unchanged rule must not get a head copy"; exit 1; }
jq -e '.base == "main" and .head == "feature"' rules.json >/dev/null || { echo "refs missing"; exit 1; }

# no rule files anywhere: an empty list, not a failure
r2="$tmp/r2"; mkdir -p "$r2"; cd "$r2"; git init -q -b main; git config user.email t@t; git config user.name t; git config commit.gpgsign false
echo a > a.txt; git add -A; git commit -qm a; git checkout -qb f; echo b > a.txt; git commit -qam b
cd "$tmp" && mkdir o2 && cd o2
printf 'a.txt\n' | node "$HERE/../scripts/rule-files.mjs" "$r2" main f > rules.json
jq -e '.rules == []' rules.json >/dev/null || { echo "expected no rules: $(cat rules.json)"; exit 1; }
