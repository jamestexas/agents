#!/usr/bin/env bash
# Offline: a pinned replay reads the base branch as it stood at the cutoff and
# never sees the author's other pull requests as they are today. A local bare
# repo stands in for GitHub; a fake `gh` answers the PR's shas, history and an
# open sibling PR. Main gains a commit after the cutoff that touches the PR's
# file; a non-pinned run must still see it, a pinned one must not.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EV="$HERE/../scripts/review-evidence.sh"
tmp="$(mktemp -d)"
cleanup_tmp() {
    git -C "$tmp/clone" worktree prune 2>/dev/null || true
    rm -rf "$tmp"
}
trap cleanup_tmp EXIT

src="$tmp/src"; mkdir -p "$src"; cd "$src"
git init -q -b main; git config user.email t@t; git config user.name t; git config commit.gpgsign false
echo base > a.txt; git add a.txt; GIT_COMMITTER_DATE=2026-01-01T00:00:00Z git commit -qm base; base="$(git rev-parse HEAD)"
git checkout -qb pr1
echo one > a.txt; GIT_COMMITTER_DATE=2026-01-02T00:00:00Z git commit -qam c1; c1="$(git rev-parse HEAD)"
echo two > a.txt; GIT_COMMITTER_DATE=2026-01-03T00:00:00Z git commit -qam c2; c2="$(git rev-parse HEAD)"
git checkout -q main
echo later > b.txt; echo later >> a.txt; git add a.txt b.txt
GIT_COMMITTER_DATE=2026-01-05T00:00:00Z git commit -qm "MAIN-AFTER-CUTOFF touches the PR's file"
remote="$tmp/gh/acme/widget"; mkdir -p "$(dirname "$remote")"
git clone -q --bare "$src" "$remote"
git -C "$remote" update-ref refs/pull/1/head "$c2"
clone="$tmp/clone"
git clone -q --no-local "$remote" "$clone"
git -C "$clone" remote rename origin upstream

bin="$tmp/bin"; mkdir -p "$bin"
cat > "$bin/gh" <<'EOF'
#!/usr/bin/env bash
if [ "$1 $2" = "api graphql" ]; then
    case "$*" in
    *userContentEdits*) echo '{"title":"t","body":"as opened","body_edits":{"total":0,"items":[]},"renames":{"total":0,"items":[]}}'; exit 0 ;;
    *HEAD_REF_FORCE_PUSHED_EVENT*) echo '{"data":{"repository":{"pullRequest":{"timelineItems":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}'; exit 0 ;;
    *"commits(first"*)
        printf '{"data":{"repository":{"pullRequest":{"commits":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"commit":{"oid":"%s","committedDate":"2026-01-02T00:00:00Z"}},{"commit":{"oid":"%s","committedDate":"2026-01-03T00:00:00Z"}}]}}}}}\n' "$C1" "$C2"
        exit 0 ;;
    esac
    head="$(git -C "$FAKE_REMOTE" rev-parse refs/pull/1/head)"; base="$(git -C "$FAKE_REMOTE" rev-parse main)"
    printf '{"data":{"repository":{"pullRequest":{"number":1,"title":"t","state":"OPEN","author":{"login":"alice"},"headRefOid":"%s","baseRefOid":"%s","baseRefName":"main","headRefName":"pr1"}}}}\n' "$head" "$base"
    exit 0
fi
case "$*" in *check-runs*) echo '[]'; exit 0 ;; esac
if [ "$1 $2" = "pr list" ]; then
    # an open sibling by the same author touching the same file, opened after the cutoff
    echo '[{"number":2,"title":"SIBLING-AFTER-CUTOFF","headRefOid":"abc","baseRefName":"main","files":[{"path":"a.txt"}]}]'
    exit 0
fi
if [ "$1 $2" = "pr diff" ]; then
    printf 'diff --git a/a.txt b/a.txt\n+SIBLING-AFTER-CUTOFF\n'; exit 0
fi
echo "fake gh: $* not supported" >&2; exit 1
EOF
chmod +x "$bin/gh"
mkdir -p "$tmp/tmpdir"
export TMPDIR="$tmp/tmpdir" PATH="$bin:$PATH" FAKE_REMOTE="$remote" REVIEW_WORKTREE_ROOT="$tmp/wt" HUD_ROOT="$tmp/nohud" C1="$c1" C2="$c2"
st() { jq -r --arg n "$2" '.probes[] | select(.name==$n) | .status' "$1/evidence/manifest.json"; }

# 1. not pinned: today's base, the sibling PR and the later main commit are all seen
run0="$tmp/run0"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$run0" 2>/dev/null
[ "$(st "$run0" core/sibling-prs)" = RAN ] || { echo "a live run must list sibling PRs: $(st "$run0" core/sibling-prs)"; exit 1; }
grep -q SIBLING-AFTER-CUTOFF "$run0/evidence/probes/core/sibling-prs.out" || { echo "a live run must see the sibling"; exit 1; }
grep -q MAIN-AFTER-CUTOFF "$run0/evidence/probes/core/base-drift.out" || { echo "a live run must see today's base drift"; exit 1; }
[ "$(jq -r '.base_as_of // "absent"' "$run0/evidence/target.json")" = absent ] || { echo "a live run records no pinned base"; exit 1; }
bash "$EV" --cleanup "$run0" 2>/dev/null

# 2. pinned with a cutoff after the PR's base: the base as of the cutoff is used
run1="$tmp/run1"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --at "$c2" --as-of 2026-01-04T00:00:00Z --out "$run1" 2>/dev/null
t="$run1/evidence/target.json"
[ "$(jq -r .base_as_of.sha "$t")" = "$base" ] || { echo "the base must be main as of the cutoff ($base): $(cat "$t")"; exit 1; }
[ "$(jq -r .base_sha "$t")" = "$base" ] || { echo "base_sha must be the pinned base: $(jq -r .base_sha "$t")"; exit 1; }
[ "$(st "$run1" core/base-at)" = RAN ] || { echo "base-at: $(st "$run1" core/base-at)"; exit 1; }
[ "$(st "$run1" core/sibling-prs)" = UNAVAILABLE ] || { echo "a pinned run must withhold sibling PRs: $(st "$run1" core/sibling-prs)"; exit 1; }
[ "$(cat "$run1/evidence/git/behind-base")" = 0 ] || { echo "behind-base must count against the pinned base: $(cat "$run1/evidence/git/behind-base")"; exit 1; }
! grep -rq -e SIBLING-AFTER-CUTOFF -e MAIN-AFTER-CUTOFF "$run1/evidence" \
    || { echo "later activity leaked into the pinned evidence: $(grep -rl -e SIBLING-AFTER-CUTOFF -e MAIN-AFTER-CUTOFF "$run1/evidence")"; exit 1; }
jq -e '.withheld | index("core/sibling-prs")' "$t" >/dev/null || { echo "target.json must list the withheld probes: $(jq -c .withheld "$t")"; exit 1; }
bash "$EV" --cleanup "$run1" 2>/dev/null

# 3. pinned with a cutoff before anything on main: the base cannot be pinned, so
# staleness and base drift are withheld rather than computed against today's base
run2="$tmp/run2"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --at "$c1" --as-of 2025-12-31T00:00:00Z --out "$run2" 2>/dev/null
t2="$run2/evidence/target.json"
[ "$(jq -r .base_as_of "$t2")" = null ] || { echo "an unresolved base must be recorded as null: $(cat "$t2")"; exit 1; }
[ "$(st "$run2" core/base-at)" = UNAVAILABLE ] || { echo "base-at: $(st "$run2" core/base-at)"; exit 1; }
for n in core/staleness core/base-drift core/sibling-prs; do
    [ "$(st "$run2" "$n")" = UNAVAILABLE ] || { echo "$n must be withheld when the base is unresolved: $(st "$run2" "$n")"; exit 1; }
done
! grep -rq -e SIBLING-AFTER-CUTOFF -e MAIN-AFTER-CUTOFF "$run2/evidence/probes" \
    || { echo "later activity leaked into the unresolved-base run's probes"; exit 1; }
bash "$EV" --cleanup "$run2" 2>/dev/null
echo ok
