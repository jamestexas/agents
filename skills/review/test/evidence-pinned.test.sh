#!/usr/bin/env bash
# Offline --at: a local bare repo stands in for GitHub and a fake `gh` answers
# the PR's shas and history. A pinned run reviews an earlier head in its own
# worktree, refuses a sha the PR never had, reaches a head a force-push
# replaced (or an earlier head that push rewrote away) by fetching it by sha,
# and replays a head the PR never moved past only with --as-of.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EV="$HERE/../scripts/review-evidence.sh"
tmp="$(mktemp -d)"
cleanup_tmp() {
    git -C "$tmp/clone" worktree prune 2>/dev/null || true
    rm -rf "$tmp"
}
trap cleanup_tmp EXIT

# ---- the "GitHub" side: main, a PR of two commits, a stray commit ----------
src="$tmp/src"; mkdir -p "$src"; cd "$src"
git init -q -b main; git config user.email t@t; git config user.name t; git config commit.gpgsign false
echo base > a.txt; git add a.txt; git commit -qm base
git checkout -qb pr1
echo one > a.txt; GIT_COMMITTER_DATE=2026-01-02T00:00:00Z git commit -qam c1; c1="$(git rev-parse HEAD)"
echo two > a.txt; GIT_COMMITTER_DATE=2026-01-03T00:00:00Z git commit -qam c2; c2="$(git rev-parse HEAD)"
git checkout -q main; git checkout -qb gone
echo older > a.txt; GIT_COMMITTER_DATE=2026-01-01T06:00:00Z git commit -qam "an earlier head the force-push rewrote away"; gone1="$(git rev-parse HEAD)"
echo old > a.txt; GIT_COMMITTER_DATE=2026-01-01T07:00:00Z git commit -qam "a head a force-push replaced"; gone="$(git rev-parse HEAD)"
git checkout -q main
remote="$tmp/gh/acme/widget"; mkdir -p "$(dirname "$remote")"
git clone -q --bare "$src" "$remote"
git -C "$remote" update-ref refs/pull/1/head "$c2"
git -C "$remote" update-ref -d refs/heads/gone
git -C "$remote" update-ref refs/keep/gone "$gone"   # still on the server, under no ref a clone fetches
git -C "$remote" config uploadpack.allowAnySHA1InWant true

clone="$tmp/clone"
git clone -q --no-local "$remote" "$clone"   # a local clone would hard-link every object, the replaced head too
git -C "$clone" remote rename origin upstream
git -C "$clone" rev-parse --verify -q "$gone^{commit}" >/dev/null && { echo "the clone must not have the replaced head yet"; exit 1; }
git -C "$clone" rev-parse --verify -q "$gone1^{commit}" >/dev/null && { echo "the clone must not have the rewritten-away head yet"; exit 1; }

bin="$tmp/bin"; mkdir -p "$bin"
cat > "$bin/gh" <<'EOF'
#!/usr/bin/env bash
if [ "$1 $2" = "api graphql" ]; then
    case "$*" in
    *userContentEdits*)
        # a version and a rename from after the pinned head's cutoff (2026-01-03)
        echo '{"title":"t","body":"LEAKED-AFTER-REVIEW","body_edits":{"total":2,"items":[{"at":"2026-01-04T00:00:00Z","text":"LEAKED-AFTER-REVIEW"},{"at":"2026-01-01T00:00:00Z","text":"as opened"}]},"renames":{"total":1,"items":[{"at":"2026-01-04T00:00:00Z","previous":"t-then","current":"t"}]}}'
        exit 0 ;;
    *HEAD_REF_FORCE_PUSHED_EVENT*)
        # two pages, so the history has to follow the cursor to find the push
        case "$*" in
        *c=p2*) printf '{"data":{"repository":{"pullRequest":{"timelineItems":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"createdAt":"2026-01-01T12:00:00Z","beforeCommit":{"oid":"%s"},"afterCommit":{"oid":"%s"}}]}}}}}\n' "$GONE" "$C1" ;;
        *) echo '{"data":{"repository":{"pullRequest":{"timelineItems":{"pageInfo":{"hasNextPage":true,"endCursor":"p2"},"nodes":[]}}}}}' ;;
        esac
        exit 0 ;;
    *"commits(first"*)
        printf '{"data":{"repository":{"pullRequest":{"commits":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"commit":{"oid":"%s","committedDate":"2026-01-02T00:00:00Z"}},{"commit":{"oid":"%s","committedDate":"2026-01-03T00:00:00Z"}}]}}}}}\n' "$C1" "$C2"
        exit 0 ;;
    esac
    head="$(git -C "$FAKE_REMOTE" rev-parse refs/pull/1/head)"; base="$(git -C "$FAKE_REMOTE" rev-parse main)"
    printf '{"data":{"repository":{"pullRequest":{"number":1,"title":"t","state":"OPEN","reviewDecision":"CHANGES_REQUESTED","author":{"login":"alice"},"headRefOid":"%s","baseRefOid":"%s","baseRefName":"main","headRefName":"pr1"}}}}\n' "$head" "$base"
    exit 0
fi
case "$*" in *check-runs*) echo '[{"name":"build","state":"FAILURE","link":"x","workflow":""}]'; exit 0 ;; esac
[ "$1 $2" = "pr list" ] && { echo '[]'; exit 0; }
echo "fake gh: $* not supported" >&2; exit 1
EOF
chmod +x "$bin/gh"
mkdir -p "$tmp/tmpdir"
export TMPDIR="$tmp/tmpdir" PATH="$bin:$PATH" FAKE_REMOTE="$remote" REVIEW_WORKTREE_ROOT="$tmp/wt" HUD_ROOT="$tmp/nohud" C1="$c1" C2="$c2" GONE="$gone" \
    REVIEW_WORKTREE_WAIT_MINUTES=0.1 REVIEW_WORKTREE_POLL_SECONDS=1
st() { jq -r --arg n "$2" '.probes[] | select(.name==$n) | .status' "$1/evidence/manifest.json"; }

# 1. --at an earlier commit: a worktree on that commit, target.json says so
run1="$tmp/run1"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --at "${c1:0:10}" --out "$run1" 2>/dev/null
t="$run1/evidence/target.json"
[ "$(jq -r .head "$t")" = "$c1" ] && [ "$(jq -r .pinned "$t")" = "$c1" ] && [ "$(jq -r .live_head "$t")" = "$c2" ] \
    || { echo "target.json must pin c1 with c2 as the live head: $(cat "$t")"; exit 1; }
[ "$(jq -r .cutoff "$t")" = 2026-01-03T00:00:00Z ] || { echo "cutoff must be c2's date: $(jq -r .cutoff "$t")"; exit 1; }
wt="$(jq -r .worktree "$t")"
# a pinned replay takes a pool slot like any run; the slot is its own while
# it holds it, so it never moves a live run's checkout
case "$wt" in *.slot-[0-9]*) ;; *) echo "a pinned run checks out into a pool slot, got $wt"; exit 1 ;; esac
[ "$(cat "$wt/a.txt")" = one ] || { echo "the worktree must sit on the pinned head"; exit 1; }
grep -q '^+one$' "$run1/evidence/git/diff.patch" || { echo "the diff must be the pinned head's"; exit 1; }
[ "$(jq -r '.[0].name' "$run1/evidence/probes/core/pr-checks.out")" = build ] || { echo "pr-checks must come from the pinned head's check runs"; exit 1; }
# text from after the pinned head never stays in the evidence: the title is
# the one it had then, the text history is a note, and the temp copy is gone
[ "$(jq -r .data.repository.pullRequest.title "$run1/evidence/probes/core/pr-shas.out")" = t-then ] \
    || { echo "pr-shas must carry the title as of the pinned head: $(cat "$run1/evidence/probes/core/pr-shas.out")"; exit 1; }
! grep -rq LEAKED-AFTER-REVIEW "$run1/evidence" || { echo "a body version from after the pinned head leaked: $(grep -rl LEAKED-AFTER-REVIEW "$run1/evidence")"; exit 1; }
for n in core/pr-text-history core/pr-shas; do
    [ -n "$(jq -r --arg n "$n" '.probes[] | select(.name==$n) | .redacted // empty' "$run1/evidence/manifest.json")" ] \
        || { echo "the manifest must record the redaction of $n"; exit 1; }
done
[ -z "$(ls "$TMPDIR" | grep review-pr-text || true)" ] || { echo "the temp text history must be removed"; exit 1; }
# today's review decision reflects reviews after the cutoff; it is dropped
[ "$(jq -r .data.repository.pullRequest.reviewDecision "$run1/evidence/probes/core/pr-shas.out")" = null ] \
    || { echo "pr-shas must not carry today's review decision in a pinned run"; exit 1; }
[ "$(jq -r .as_of "$t")" = null ] && [ "$(jq -r .moved_at "$t")" = 2026-01-03T00:00:00Z ] \
    || { echo "target.json must record moved_at and a null as_of: $(cat "$t")"; exit 1; }
bash "$EV" --cleanup "$run1" 2>/dev/null
[ ! -d "$wt.lock" ] || { echo "cleanup must give the pinned run's slot back"; exit 1; }

# 2. a sha the PR never had stops the run with the reason
stray="$(git -C "$clone" rev-parse main)"
if out="$(bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --at "$stray" --out "$tmp/run2" 2>&1)"; then
    echo "--at a commit the PR never had must fail"; exit 1
fi
grep -q "not a commit of this pull request" <<<"$out" || { echo "the refusal must say why: $out"; exit 1; }

# 3. a head a force-push replaced is fetched by its full sha and resolves
run3="$tmp/run3"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --at "$gone" --out "$run3" 2>/dev/null
[ "$(st "$run3" core/fetch-pinned)" = RAN ] || { echo "fetch-pinned: $(st "$run3" core/fetch-pinned)"; exit 1; }
[ "$(jq -r .pinned_how "$run3/evidence/target.json")" = force-pushed ] || { echo "how: $(jq -r .pinned_how "$run3/evidence/target.json")"; exit 1; }
bash "$EV" --cleanup "$run3" 2>/dev/null

# 4. a head the PR never moved past needs --as-of; with it, the cutoff is that time
if out="$(bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --at "$c2" --out "$tmp/run5" 2>&1)"; then
    echo "--at the current head without --as-of must fail"; exit 1
fi
grep -q "never moved past" <<<"$out" || { echo "the refusal must ask for --as-of: $out"; exit 1; }
run6="$tmp/run6"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --at "$c2" --as-of 2026-01-03T12:00:00Z --out "$run6" 2>/dev/null
t6="$run6/evidence/target.json"
[ "$(jq -r .cutoff "$t6")" = 2026-01-03T12:00:00Z ] && [ "$(jq -r .as_of "$t6")" = 2026-01-03T12:00:00Z ] && [ "$(jq -r .pinned_how "$t6")" = current ] \
    || { echo "--as-of must set the cutoff at the current head: $(cat "$t6")"; exit 1; }
bash "$EV" --cleanup "$run6" 2>/dev/null
if bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --as-of 2026-01-03T12:00:00Z --out "$tmp/run7" 2>/dev/null; then
    echo "--as-of without --at must be refused"; exit 1
fi

# 5. an earlier head a force-push rewrote away: fetched by sha, accepted as an
# ancestor of the replaced head (itself fetched by sha), cut at its next commit
run8="$tmp/run8"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --at "$gone1" --out "$run8" 2>/dev/null
t8="$run8/evidence/target.json"
[ "$(jq -r .pinned_how "$t8")" = before-force-push ] && [ "$(jq -r .cutoff "$t8")" = 2026-01-01T07:00:00Z ] \
    || { echo "an ancestor of a replaced head must resolve: $(cat "$t8")"; exit 1; }
bash "$EV" --cleanup "$run8" 2>/dev/null

# 6. --at belongs to PR mode
if bash "$EV" --path "$clone" --base main --head main --at "$c1" --out "$tmp/run4" 2>/dev/null; then
    echo "--at with --path must be refused"; exit 1
fi
echo ok
