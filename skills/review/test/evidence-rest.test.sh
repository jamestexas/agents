#!/usr/bin/env bash
# The phase-7 recheck when GraphQL is spent and REST is not. GitHub keeps the
# two budgets apart: GraphQL can refuse every query ("API rate limit already
# exceeded") while REST still has thousands of calls left. The recheck reads
# what it needs (head, state, checks, reviews and threads) over REST then, and
# the freshness answer must be the one the GraphQL path gives for the same PR.
#
# Offline: a local bare repo stands in for GitHub and a fake `gh` answers both
# paths from one description of the PR. No test here reaches GitHub; the fake
# refuses `gh auth token`, so pr-context.mjs (which talks to api.github.com
# itself) never gets a token.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EV="$HERE/../scripts/review-evidence.sh"
FRESH="$HERE/../scripts/freshness.mjs"
tmp="$(mktemp -d)"
cleanup_tmp() {
    git -C "$tmp/clone" worktree prune 2>/dev/null || true
    rm -rf "$tmp"
}
trap cleanup_tmp EXIT
unset GH_TOKEN GITHUB_TOKEN

# ---- the "GitHub" side: o/r with main and PR 123 ---------------------------
src="$tmp/src"; mkdir -p "$src"; cd "$src"
git init -q -b main; git config user.email t@t; git config user.name t; git config commit.gpgsign false
echo base > a.txt; git add a.txt; git commit -qm base
git checkout -qb feat; echo one > a.txt; git commit -qam "feat"
git checkout -q main
remote="$tmp/gh/o/r"; mkdir -p "$(dirname "$remote")"
git clone -q --bare "$src" "$remote"
git -C "$remote" update-ref refs/pull/123/head "$(git -C "$src" rev-parse feat)"
clone="$tmp/clone"
git clone -q "$remote" "$clone"
git -C "$clone" remote rename origin upstream

# ---- fake gh ---------------------------------------------------------------
# FAKE_GRAPHQL=ok answers the GraphQL query and `gh pr checks`; anything else
# refuses both the way a spent GraphQL budget does. FAKE_REST=fail refuses
# every REST call too.
bin="$tmp/bin"; mkdir -p "$bin"
cat > "$bin/gh" <<'EOF'
#!/usr/bin/env bash
head="$(git -C "$FAKE_REMOTE" rev-parse refs/pull/123/head)"
base="$(git -C "$FAKE_REMOTE" rev-parse main)"
limited() { echo "GraphQL: API rate limit already exceeded for user ID 1." >&2; exit 1; }
[ "$1 $2" = "auth token" ] && { echo "not logged in" >&2; exit 1; }
if [ "$1 $2" = "api graphql" ]; then
    [ "${FAKE_GRAPHQL:-}" = ok ] || limited
    printf '{"data":{"repository":{"defaultBranchRef":{"name":"main"},"pullRequest":{"number":123,"title":"t","state":"OPEN","isDraft":false,"author":{"login":"octo-author"},"headRefOid":"%s","baseRefOid":"%s","baseRefName":"main","headRefName":"feat","mergedAt":null,"mergeCommit":null,"reviewDecision":null,"changedFiles":1}}}}\n' "$head" "$base"
    exit 0
fi
if [ "$1 $2" = "pr checks" ]; then
    [ "${FAKE_GRAPHQL:-}" = ok ] || limited
    # what gh prints for the check runs and status below: the latest run of
    # each check, a commit status by its context
    echo '[{"name":"lint","state":"FAILURE","link":"https://ci.test/lint","workflow":"ci"},{"name":"unit","state":"SUCCESS","link":"https://ci.test/unit2","workflow":"ci"},{"name":"deploy/preview","state":"PENDING","link":"https://ci.test/preview","workflow":""}]'
    exit 0
fi
if [ "$1" = api ]; then
    [ "${FAKE_REST:-}" = fail ] && { echo "HTTP 503: Service Unavailable (https://api.github.com/)" >&2; exit 1; }
    p=""; for a in "$@"; do case "$a" in repos/*) p="${a%%\?*}" ;; esac; done
    case "$p" in
    repos/o/r/pulls/123)
        printf '{"number":123,"title":"t","state":"open","draft":false,"merged_at":null,"merge_commit_sha":null,"user":{"login":"octo-author","type":"User"},"head":{"sha":"%s","ref":"feat"},"base":{"sha":"%s","ref":"main","repo":{"default_branch":"main"}},"changed_files":1,"auto_merge":null,"html_url":"https://github.test/o/r/pull/123","body":"","created_at":"2026-12-01T09:00:00Z","updated_at":"2026-12-01T12:00:00Z"}\n' "$head" "$base" ;;
    repos/o/r/pulls/123/reviews)
        printf '[[{"id":1,"user":{"login":"octo-cat","type":"User"},"state":"COMMENTED","submitted_at":"2026-12-01T11:00:00Z","body":"one question","commit_id":"%s","html_url":"https://github.test/o/r/pull/123#pullrequestreview-1"}]]\n' "$head" ;;
    repos/o/r/issues/123/comments) echo '[[]]' ;;
    repos/o/r/pulls/123/comments) echo '[[]]' ;;
    repos/o/r/commits/*/check-runs)
        echo '[{"total_count":3,"check_runs":[
            {"id":1,"name":"lint","status":"completed","conclusion":"failure","started_at":"2026-12-01T10:00:00Z","completed_at":"2026-12-01T10:05:00Z","details_url":"https://ci.test/lint","html_url":"https://github.test/r/1","check_suite":{"id":7}},
            {"id":2,"name":"unit","status":"completed","conclusion":"failure","started_at":"2026-12-01T10:00:00Z","completed_at":"2026-12-01T10:06:00Z","details_url":"https://ci.test/unit1","html_url":"https://github.test/r/2","check_suite":{"id":7}},
            {"id":3,"name":"unit","status":"completed","conclusion":"success","started_at":"2026-12-01T10:30:00Z","completed_at":"2026-12-01T10:36:00Z","details_url":"https://ci.test/unit2","html_url":"https://github.test/r/3","check_suite":{"id":7}}]}]' ;;
    repos/o/r/actions/runs) echo '[{"total_count":1,"workflow_runs":[{"id":70,"name":"ci","check_suite_id":7}]}]' ;;
    repos/o/r/commits/*/status)
        echo '[{"state":"pending","statuses":[{"context":"deploy/preview","state":"pending","target_url":"https://ci.test/preview"}]}]' ;;
    *) echo "fake gh: no REST answer for $p" >&2; exit 1 ;;
    esac
    exit 0
fi
echo "fake gh: $* not supported" >&2; exit 1
EOF
chmod +x "$bin/gh"
export PATH="$bin:$PATH" FAKE_REMOTE="$remote" REVIEW_WORKTREE_ROOT="$tmp/wt" HUD_ROOT="$tmp/nohud"

st() { jq -r --arg n "$2" '.probes[] | select(.name==$n) | .status' "$1/evidence/manifest.json"; }
head_sha="$(git -C "$remote" rev-parse refs/pull/123/head)"

# the review itself ran while GraphQL was healthy
run="$tmp/run"
FAKE_GRAPHQL=ok bash "$EV" --pr o/r#123 --repo-dir "$clone" --out "$run" 2>/dev/null
bash "$EV" --cleanup "$run" 2>/dev/null
echo '{"generated_at":"2026-12-01T10:30:00Z","reviews":{"status":"empty","items":[]},"threads":{"status":"empty","items":[]}}' > "$run/evidence/pr/context.json"

# 1. the GraphQL recheck, for comparison
FAKE_GRAPHQL=ok bash "$EV" --pr o/r#123 --repo-dir "$clone" --core-only --out "$run/recheck-graphql" 2>/dev/null
node "$FRESH" "$run" "$run/recheck-graphql" > /dev/null || true
cp "$run/work/freshness.json" "$tmp/fresh-graphql.json"

# 2. GraphQL spent: the recheck reads the same PR over REST and does not stop
err="$tmp/rest.err"
bash "$EV" --pr o/r#123 --repo-dir "$clone" --core-only --out "$run/recheck" 2>"$err" \
    || { echo "a recheck with GraphQL spent and REST answering must not stop: $(tail -3 "$err")"; exit 1; }
[ "$(st "$run/recheck" core/pr-shas)" = FAILED ] || { echo "the GraphQL read stays FAILED in the manifest: $(st "$run/recheck" core/pr-shas)"; exit 1; }
for p in pr-shas-rest pr-checks-rest pr-context-rest; do
    [ "$(st "$run/recheck" "core/$p")" = RAN ] || { echo "core/$p: $(st "$run/recheck" "core/$p") $(cat "$run/recheck/evidence/probes/core/$p.err" 2>/dev/null)"; exit 1; }
done
jq -e --arg h "$head_sha" '.head == $h' "$run/recheck/evidence/target.json" >/dev/null \
    || { echo "recheck head must come from REST: $(jq -c . "$run/recheck/evidence/target.json")"; exit 1; }
jq -e '.source == "rest" and .reviews.status == "ok" and .threads.status == "empty"' "$run/recheck/evidence/pr/context.json" >/dev/null \
    || { echo "pr/context.json must be the REST read: $(jq -c '{source, reviews: .reviews.status, threads: .threads.status}' "$run/recheck/evidence/pr/context.json")"; exit 1; }
[ "$(st "$run/recheck" core/objections)" = RAN ] || { echo "objections must be read from the REST context: $(st "$run/recheck" core/objections)"; exit 1; }

# 3. the freshness answer is the GraphQL path's on every axis both can see
node "$FRESH" "$run" "$run/recheck" > "$tmp/fresh.out" || true
cmp_keys='{state, head, checks, verdict_cap, postable}'
diff <(jq -S "$cmp_keys" "$tmp/fresh-graphql.json") <(jq -S "$cmp_keys" "$run/work/freshness.json") \
    || { echo "freshness over REST must match the GraphQL path"; exit 1; }
jq -e '.verdict_cap == "COMMENT" and .checks.failing == ["lint"] and .checks.pending == ["deploy/preview"]' "$run/work/freshness.json" >/dev/null \
    || { echo "the failing check must cap, the re-run unit must pass: $(jq -c .checks "$run/work/freshness.json")"; exit 1; }
# and it sees the activity the GraphQL recheck could not (no context there)
jq -e '[.activity[] | select(.author == "octo-cat" and .kind == "review")] | length == 1' "$run/work/freshness.json" >/dev/null \
    || { echo "the REST context's review must reach freshness: $(jq -c .activity "$run/work/freshness.json")"; exit 1; }
grep -q 'read over REST' "$tmp/fresh.out" || { echo "freshness must say which reads came over REST: $(cat "$tmp/fresh.out")"; exit 1; }

# 4. REST refused too: still fails closed, and says both reads failed
err2="$tmp/both.err"
if FAKE_REST=fail bash "$EV" --pr o/r#123 --repo-dir "$clone" --core-only --out "$run/recheck2" 2>"$err2"; then
    echo "with GraphQL and REST both refused, the recheck must fail"; exit 1
fi
grep -q 'cannot resolve PR o/r#123' "$err2" && grep -q 'rate limit' "$err2" && grep -q 'HTTP 503' "$err2" \
    || { echo "the failure must name both reads: $(tail -3 "$err2")"; exit 1; }

# 5. a full review never falls back: only the recheck reads over REST
if bash "$EV" --pr o/r#123 --repo-dir "$clone" --out "$tmp/full" 2>/dev/null; then
    echo "a full review with GraphQL spent must still stop"; exit 1
fi
[ -z "$(st "$tmp/full" core/pr-shas-rest)" ] || { echo "a full review must not read over REST"; exit 1; }
