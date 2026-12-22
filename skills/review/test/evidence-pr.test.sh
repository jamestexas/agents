#!/usr/bin/env bash
# Offline PR mode: a local bare repo stands in for GitHub (refs/pull/N/head
# included) and a fake `gh` answers the one GraphQL query for the PR's shas.
# Covers what path mode cannot: the worktree a PR run owns, its cleanup, the
# phase-7 recheck, and a re-run after the PR was force-pushed.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EV="$HERE/../scripts/review-evidence.sh"
tmp="$(mktemp -d)"
cleanup_tmp() {
    git -C "$tmp/clone" worktree prune 2>/dev/null || true
    rm -rf "$tmp"
}
trap cleanup_tmp EXIT

# ---- the "GitHub" side: acme/widget with main and two PR heads -------------
src="$tmp/src"; mkdir -p "$src"; cd "$src"
git init -q -b main; git config user.email t@t; git config user.name t; git config commit.gpgsign false
echo base > a.txt; git add a.txt; git commit -qm base
git checkout -qb pr1; echo one > a.txt; git commit -qam "pr1"
git checkout -q main; git checkout -qb pr2; echo two > b.txt; git add b.txt; git commit -qm "pr2"
git checkout -q main
remote="$tmp/gh/acme/widget"; mkdir -p "$(dirname "$remote")"
git clone -q --bare "$src" "$remote"
git -C "$remote" update-ref refs/pull/1/head "$(git -C "$src" rev-parse pr1)"
git -C "$remote" update-ref refs/pull/2/head "$(git -C "$src" rev-parse pr2)"

# ---- the reviewer's clone, with the repo as `upstream` ---------------------
clone="$tmp/clone"
git clone -q "$remote" "$clone"
git -C "$clone" remote rename origin upstream

# ---- fake gh: answers pr-shas from the bare repo, fails everything else ----
bin="$tmp/bin"; mkdir -p "$bin"
cat > "$bin/gh" <<'EOF'
#!/usr/bin/env bash
if [ "$1 $2" = "api graphql" ]; then
    n=""; for a in "$@"; do case "$a" in n=*) n="${a#n=}" ;; esac; done
    head="$(git -C "$FAKE_REMOTE" rev-parse "refs/pull/$n/head")"
    # A PR's base is main unless FAKE_BASE_<n> names another branch.
    bvar="FAKE_BASE_$n"; bname="${!bvar:-main}"
    base="$(git -C "$FAKE_REMOTE" rev-parse "$bname")"
    printf '{"data":{"repository":{"defaultBranchRef":{"name":"main"},"pullRequest":{"number":%s,"title":"t","state":"OPEN","author":{"login":"alice"},"headRefOid":"%s","baseRefOid":"%s","baseRefName":"%s","headRefName":"pr%s"}}}}\n' "$n" "$head" "$base" "$bname" "$n"
    exit 0
fi
[ "$1 $2" = "pr checks" ] && { echo '[]'; exit 0; }
# alice has a third open PR that also edits a.txt, and PR 2 touches only b.txt
if [ "$1 $2" = "pr list" ]; then
    echo '[{"number":1,"title":"pr1","headRefOid":"aaa","baseRefName":"main","files":[{"path":"a.txt"}]},
           {"number":2,"title":"pr2","headRefOid":"bbb","baseRefName":"main","files":[{"path":"b.txt"}]},
           {"number":3,"title":"pr3 edits a too","headRefOid":"ccc","baseRefName":"main","files":[{"path":"a.txt"},{"path":"z.txt"}]}]'
    exit 0
fi
if [ "$1 $2 $3" = "pr diff 3" ]; then
    printf 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-base\n+three\ndiff --git a/z.txt b/z.txt\n+++ b/z.txt\n+zzz\n'
    exit 0
fi
echo "fake gh: $* not supported" >&2; exit 1
EOF
chmod +x "$bin/gh"
export PATH="$bin:$PATH" FAKE_REMOTE="$remote" REVIEW_WORKTREE_ROOT="$tmp/wt" HUD_ROOT="$tmp/nohud" \
    REVIEW_WORKTREE_WAIT_MINUTES=0.1 REVIEW_WORKTREE_POLL_SECONDS=1

st() { jq -r --arg n "$2" '.probes[] | select(.name==$n) | .status' "$1/evidence/manifest.json"; }
registered() { git -C "$clone" worktree list --porcelain | grep -qx "worktree $(cd "$1" 2>/dev/null && pwd -P || echo "$1")"; }
wt1="$tmp/wt/acme-widget.slot-1"
held() { [ -d "$1.lock" ]; }

# 1. a PR run checks the PR out into a slot of the repository's worktree pool
run1="$tmp/run1"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$run1" 2>/dev/null
[ "$(st "$run1" core/fetch)" = RAN ] || { echo "fetch: $(st "$run1" core/fetch)"; exit 1; }
[ -d "$wt1" ] && registered "$wt1" || { echo "the PR worktree must exist and be registered"; exit 1; }
[ "$(cat "$wt1/a.txt")" = one ] || { echo "the worktree must sit on the PR head"; exit 1; }
# the author's other open PR that edits a.txt is evidence, cut to the shared file
[ "$(st "$run1" core/sibling-prs)" = RAN ] || { echo "sibling-prs: $(st "$run1" core/sibling-prs) $(cat "$run1/evidence/probes/core/sibling-prs.err")"; exit 1; }
sp="$run1/evidence/probes/core/sibling-prs.out"
grep -q '^## #3 pr3 edits a too' "$sp" && grep -q '^shared: a.txt$' "$sp" && grep -q '^+three$' "$sp" || { echo "sibling-prs must list #3 with its a.txt hunk: $(cat "$sp")"; exit 1; }
! grep -q '#2\|zzz\|^## #1 ' "$sp" || { echo "sibling-prs must leave out non-overlapping PRs, other files, and this PR: $(cat "$sp")"; exit 1; }

held "$wt1" || { echo "the run must hold its slot"; exit 1; }

# 2. cleanup gives the slot back and keeps the checkout for the next review;
# the phase-7 recheck after it must not take a slot again
bash "$EV" --cleanup "$run1" 2>/dev/null
! held "$wt1" || { echo "cleanup must give the slot back"; exit 1; }
[ -d "$wt1" ] || { echo "cleanup must keep the slot's checkout for the next review"; exit 1; }
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --core-only --out "$run1/recheck" 2>/dev/null
! held "$wt1" && [ ! -d "$tmp/wt/acme-widget.slot-2" ] || { echo "a --core-only recheck must not take a slot"; exit 1; }
jq -e '.worktree == ""' "$run1/recheck/evidence/target.json" >/dev/null || { echo "recheck target.json must name no worktree"; exit 1; }
[ "$(st "$run1/recheck" core/merge-base)" = RAN ] || { echo "recheck must still compute git facts"; exit 1; }
# the fake gh answers no pr-context query, so there is no context to read
# objections from: recorded UNAVAILABLE, not absent, and no objections.json
[ "$(st "$run1/recheck" core/objections)" = UNAVAILABLE ] || { echo "objections without a context: $(st "$run1/recheck" core/objections)"; exit 1; }
[ ! -f "$run1/recheck/evidence/pr/objections.json" ] || { echo "no objections.json without a context"; exit 1; }

# 3. cleanup gives back only the slot its own run holds: a recheck dir that
# names another run's slot does not free it
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$tmp/run1b" 2>/dev/null
mkdir -p "$run1/recheck/evidence/git"
cp "$tmp/run1b/evidence/target.json" "$run1/recheck/evidence/target.json"
cp "$tmp/run1b/evidence/git/worktree-path" "$tmp/run1b/evidence/git/repo-dir" "$run1/recheck/evidence/git/"
bash "$EV" --cleanup "$run1" 2>/dev/null
held "$wt1" || { echo "cleanup of one run must not free another run's slot"; exit 1; }
bash "$EV" --cleanup "$tmp/run1b" 2>/dev/null
! held "$wt1" || { echo "cleanup must give back the slot its run holds"; exit 1; }

# 4. re-run after a force-push: refs/review/1 from the earlier run is not a
# fast-forward of the new head, and the fetch must still take it
git -C "$src" checkout -q pr1; git -C "$src" commit -q --amend -m "pr1 rewritten"
git -C "$remote" fetch -q "$src" "+pr1:refs/pull/1/head"
git -C "$clone" show-ref --quiet refs/review/1 || { echo "refs/review/1 should survive cleanup"; exit 1; }
run2="$tmp/run2"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$run2" 2>/dev/null || { echo "re-run after force-push failed: $(cat "$run2/evidence/probes/core/fetch.err")"; exit 1; }
[ "$(jq -r .head "$run2/evidence/target.json")" = "$(git -C "$src" rev-parse pr1)" ] || { echo "re-run must review the rewritten head"; exit 1; }
[ "$(git -C "$clone" rev-parse refs/review/1)" = "$(git -C "$src" rev-parse pr1)" ] || { echo "refs/review/1 must move to the rewritten head"; exit 1; }

# 5. a worktree dir whose registration was lost (dead .git file) is replaced
bash "$EV" --cleanup "$run2" 2>/dev/null
# the slot's checkout stays after cleanup: drop it and its registration, so
# what is left at the path is a dead worktree dir
rm -rf "$wt1"; git -C "$clone" worktree prune
mkdir -p "$wt1"; echo "gitdir: $clone/.git/worktrees/gone" > "$wt1/.git"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$tmp/run3" 2>/dev/null || { echo "a dead worktree dir must not stop the run"; exit 1; }
registered "$wt1" || { echo "the replaced worktree must be registered"; exit 1; }
bash "$EV" --cleanup "$tmp/run3" 2>/dev/null

# 6. a registered worktree whose dir was deleted by hand is pruned and re-added
rm -rf "$wt1"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$tmp/run4" 2>/dev/null || { echo "a registered-but-missing worktree must not stop the run"; exit 1; }
[ -d "$wt1" ] || { echo "worktree must be re-added"; exit 1; }
bash "$EV" --cleanup "$tmp/run4" 2>/dev/null

# 7. a reused worktree that a probe dirtied is re-pointed anyway
echo scribble > "$wt1/a.txt"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$tmp/run5" 2>/dev/null || { echo "a dirty reused worktree must not stop the run"; exit 1; }
[ "$(cat "$wt1/a.txt")" = one ] || { echo "reused worktree must be reset to the PR head"; exit 1; }

# 8. a directory at the worktree path that is not a worktree is left alone
bash "$EV" --cleanup "$tmp/run5" 2>/dev/null
rm -rf "$wt1"; git -C "$clone" worktree prune   # a slot path someone else filled
mkdir -p "$wt1"; echo mine > "$wt1/keep.txt"
if bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$tmp/run6" 2>/dev/null; then echo "a foreign dir at the worktree path must stop the run"; exit 1; fi
[ -f "$wt1/keep.txt" ] || { echo "a foreign dir must not be removed"; exit 1; }
rm -rf "$wt1"
bash "$EV" --cleanup "$tmp/run6" 2>/dev/null
! held "$wt1" || { echo "cleanup must give back a slot its run took before failing"; exit 1; }

# 9. reviews of two PRs at once: each fetches the base into its own ref, the
# shared remote-tracking ref is never written, and both runs complete
git -C "$src" checkout -q main
echo moved > "$src/c.txt"; git -C "$src" add c.txt; git -C "$src" commit -qm "main moved"
git -C "$remote" fetch -q "$src" "+main:main"
before="$(git -C "$clone" rev-parse refs/remotes/upstream/main)"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$tmp/par1" 2>"$tmp/par1.err" & p1=$!
bash "$EV" --pr acme/widget#2 --repo-dir "$clone" --out "$tmp/par2" 2>"$tmp/par2.err" & p2=$!
wait "$p1" || { echo "parallel run 1 failed: $(grep -v 'RAN\|UNAVAILABLE' "$tmp/par1.err" | tail -5)"; exit 1; }
wait "$p2" || { echo "parallel run 2 failed: $(grep -v 'RAN\|UNAVAILABLE' "$tmp/par2.err" | tail -5)"; exit 1; }
for n in 1 2; do
    [ "$(st "$tmp/par$n" core/fetch)" = RAN ] || { echo "parallel fetch $n: $(st "$tmp/par$n" core/fetch)"; exit 1; }
    jq -e --arg sha "$(git -C "$remote" rev-parse main)" --arg ref "refs/review-base/$n" \
        '.base == "upstream/main" and .base_ref == $ref and .base_sha == $sha' "$tmp/par$n/evidence/target.json" >/dev/null \
        || { echo "run $n target.json base: $(jq -c '{base, base_ref, base_sha}' "$tmp/par$n/evidence/target.json")"; exit 1; }
    [ "$(cat "$tmp/par$n/evidence/git/behind-base")" = 1 ] || { echo "run $n must measure staleness against the fetched base"; exit 1; }
done
[ "$(git -C "$clone" rev-parse refs/remotes/upstream/main)" = "$before" ] || { echo "the shared remote-tracking ref must not be written"; exit 1; }
bash "$EV" --cleanup "$tmp/par1" 2>/dev/null; bash "$EV" --cleanup "$tmp/par2" 2>/dev/null

# 9b. the pool caps checkouts: with the only slot held (here by this test,
# through the pool itself) a run waits rather than making a second worktree,
# and takes the slot once it is given back
mkdir -p "$tmp/holder"; echo '{}' > "$tmp/holder/state.json"
POOL_JS="$HERE/../scripts/worktree-pool.mjs"
POOL_JS="$POOL_JS" ROOT="$tmp/wt" HOLDER="$tmp/holder" HOLDER_PID="$$" node -e '
  const e = process.env;
  import(e.POOL_JS).then((m) => m.acquire({ root: e.ROOT, repo: "acme/widget", run: e.HOLDER, pr: 99, pid: Number(e.HOLDER_PID), pool: 1, log: () => {} }));
'
REVIEW_WORKTREE_POOL=1 REVIEW_WORKTREE_WAIT_MINUTES=1 bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --out "$tmp/cap" 2>"$tmp/cap.err" & cap=$!
for _ in $(seq 1 150); do grep -q 'are in use; waiting' "$tmp/cap.err" 2>/dev/null && break; sleep 0.2; done
grep -q 'all 1 review worktrees for acme/widget are in use' "$tmp/cap.err" || { echo "with the only slot held, a run must wait: $(cat "$tmp/cap.err")"; exit 1; }
[ "$(find "$tmp/wt" -maxdepth 1 -name '*.lock' | wc -l | tr -d ' ')" = 1 ] || { echo "a pool of 1 must not hold a second slot"; exit 1; }
node "$POOL_JS" release --root "$tmp/wt" --run "$tmp/holder" 2>/dev/null
wait "$cap" || { echo "the waiting run must finish once the slot is free: $(tail -3 "$tmp/cap.err")"; exit 1; }
[ "$(jq -r .worktree "$tmp/cap/evidence/target.json")" = "$(cd "$tmp/wt" && pwd)/acme-widget.slot-1" ] || [ "$(jq -r .worktree "$tmp/cap/evidence/target.json")" = "$tmp/wt/acme-widget.slot-1" ] \
    || { echo "the run must take the freed slot: $(jq -r .worktree "$tmp/cap/evidence/target.json")"; exit 1; }
bash "$EV" --cleanup "$tmp/cap" 2>/dev/null
[ -z "$(find "$tmp/wt" -maxdepth 1 -name '*.lock')" ] || { echo "no slot may stay held after cleanup"; exit 1; }
[ -z "$(find "$tmp/wt" -maxdepth 1 -name '*.lock')" ] || { echo "no slot may stay held after cleanup"; exit 1; }

# 10. --since: a re-review lists what moved since the head the last review saw
prior="$(jq -r .head "$run2/evidence/target.json")"
git -C "$src" checkout -q pr1; echo four > "$src/a.txt"; git -C "$src" commit -qam "pr1 follow-up"
git -C "$remote" fetch -q "$src" "+pr1:refs/pull/1/head"
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --since "$prior" --out "$tmp/since" 2>/dev/null
so="$tmp/since/evidence/probes/core/since-last-review.out"
[ "$(st "$tmp/since" core/since-last-review)" = RAN ] || { echo "since-last-review: $(st "$tmp/since" core/since-last-review)"; exit 1; }
grep -q 'pr1 follow-up' "$so" && grep -q 'a.txt' "$so" || { echo "since-last-review must list the new commit and its file: $(cat "$so")"; exit 1; }
bash "$EV" --pr acme/widget#1 --repo-dir "$clone" --since 0123456789abcdef0123456789abcdef01234567 --out "$tmp/since2" 2>/dev/null
[ "$(st "$tmp/since2" core/since-last-review)" = UNAVAILABLE ] || { echo "an unknown earlier head must be UNAVAILABLE"; exit 1; }
bash "$EV" --cleanup "$tmp/since" 2>/dev/null; bash "$EV" --cleanup "$tmp/since2" 2>/dev/null

# 11. Repo packs are trusted only from the default branch: a PR based on any
# other branch, which anyone with push access can create and fill with packs,
# gets none of them, and the run says why.
packs_yaml='packs:
  repo-pack:
    question: "from the repo"
    match: ["**/*.txt"]
    probes:
      who: "echo repo-pack-ran"
'
git -C "$src" checkout -q main
mkdir -p "$src/.claude"; printf '%s' "$packs_yaml" > "$src/.claude/review-packs.yaml"
git -C "$src" add .claude; git -C "$src" commit -qm "packs on main"
git -C "$src" checkout -qb side; echo side > "$src/s.txt"; git -C "$src" add s.txt; git -C "$src" commit -qm side
git -C "$src" checkout -qb pr5; echo five > "$src/a.txt"; git -C "$src" commit -qam pr5
git -C "$src" checkout -qb pr6 main; echo six > "$src/a.txt"; git -C "$src" commit -qam pr6
git -C "$remote" fetch -q "$src" "+main:main" "+side:side" "+pr5:refs/pull/5/head" "+pr6:refs/pull/6/head"
FAKE_BASE_5=side bash "$EV" --pr acme/widget#5 --repo-dir "$clone" --out "$tmp/side" 2>/dev/null
! jq -e '.matched[] | select(.name=="repo-pack")' "$tmp/side/evidence/packs.json" >/dev/null \
    || { echo "a PR on a non-default base must not get repo packs: $(cat "$tmp/side/evidence/packs.json")"; exit 1; }
grep -q 'targets side, not the default branch main' "$tmp/side/evidence/repo-review-packs.skipped" \
    || { echo "the run must say why the repo packs were not used"; exit 1; }
[ ! -e "$tmp/side/evidence/probes/repo-pack/who.out" ] || { echo "the base branch's pack probe must not run"; exit 1; }
bash "$EV" --pr acme/widget#6 --repo-dir "$clone" --out "$tmp/main6" 2>/dev/null
jq -e '.matched[] | select(.name=="repo-pack")' "$tmp/main6/evidence/packs.json" >/dev/null \
    || { echo "a PR on the default branch keeps its repo packs: $(cat "$tmp/main6/evidence/packs.json")"; exit 1; }
[ ! -e "$tmp/main6/evidence/repo-review-packs.skipped" ] || { echo "nothing skipped on the default branch"; exit 1; }
bash "$EV" --cleanup "$tmp/side" 2>/dev/null; bash "$EV" --cleanup "$tmp/main6" 2>/dev/null
