#!/usr/bin/env bash
# review-evidence.sh — phase 1 of /review. Bash, no model. Produces the
# evidence directory every later phase reads, and nothing else.
#
# Usage:
#   review-evidence.sh --pr <owner/repo#N | N> [--repo-dir DIR] [--core-only] [--since SHA] [--at SHA [--as-of TIME]] --out RUN
#   review-evidence.sh --path REPO_DIR --base REF --head REF --out RUN
#   review-evidence.sh --cleanup RUN
#
# --core-only stops after the target, PR context, checks and git facts: no
# worktree, no owners, no packs. It is the phase-7 recheck, which compares
# head, checks and activity and has no use for a checkout or a second round of
# builds and tests. (It used to check the PR out again, after phase 6's
# cleanup had removed the worktree, and nothing removed it a second time.)
# When GraphQL refuses (a spent GraphQL budget, while REST still has calls
# left), the recheck reads the head and state, the checks and the PR's
# reviews and threads over REST instead (scripts/rest-fallback.mjs): probes
# core/pr-shas-rest, core/pr-checks-rest and core/pr-context-rest beside the
# FAILED GraphQL ones. REST has no thread resolution, so an APPROVE over
# another person's thread still waits for GraphQL (objections.mjs).
#
# --since SHA is the head an earlier review of this PR saw (a re-review; the
# caller gets it from `prior-context.mjs <run> head`). core/since-last-review
# then lists the commits from SHA to the head and the files they changed,
# which is what says whether a prior finding was fixed in code or only
# answered in a thread.
#
# --at SHA pins the review to a head the PR had earlier (an eval's replay):
# the worktree, diff and checks are those of SHA, the merge-base is SHA's with
# the base branch as it is now (the base as of then is not recorded anywhere),
# and pr/context.json keeps only what was said by the cutoff: the earlier of
# when the PR moved past SHA and --as-of TIME, the time of the review being
# replayed (scripts/pinned.mjs). A head the PR never moved past needs
# --as-of, or nothing bounds the replay. target.json records `pinned`,
# `live_head`, `as_of`, `moved_at`, the cutoff and its basis. SHA must be one
# of the PR's commits, a head a force-push replaced, or an ancestor of one;
# anything else stops the run.
#
# --cleanup RUN gives back RUN's worktree (and RUN/recheck's, if any).
#
# Worktrees: a PR run checks out into a slot of its repository's worktree
# pool (scripts/worktree-pool.mjs), `$REVIEW_WORKTREE_ROOT/<owner-repo>.slot-N`,
# at most REVIEW_WORKTREE_POOL (2) per repository. With every slot taken the
# run waits, so that is also how many reviews of one repository run their
# builds and tests at once. --cleanup gives the slot back and keeps the
# checkout for the next review. `worktree-pool.mjs list` says which slots are
# free, held or stale and why; `prune` takes back stale ones.
#
# Layout under RUN/evidence (see SKILL.md): manifest.json target.json
# pr/ git/ owners.json packs.json probes/ replay.txt
#
# Rules: never posts; never writes outside RUN and its own worktree; a probe
# that cannot run is UNAVAILABLE in the manifest, not absent. PR context comes
# from scripts/pr-context.sh (one probe), head/base/merge shas from one
# GraphQL query — never from grepping git log for the PR number.
set -euo pipefail
# Physical location, not the invoked path: the skill is normally installed as
# a symlink (~/.claude/skills/review -> <repo>/skills/review), and a logical
# `cd ..` from there climbs the symlink's parent, not the repo, so
# AGENTS_ROOT/scripts/pr-context.sh would not exist. macOS has no
# `readlink -f`, hence the loop.
SELF="${BASH_SOURCE[0]}"
while [ -L "$SELF" ]; do
    SELF_DIR="$(cd -P "$(dirname "$SELF")" && pwd -P)"
    SELF="$(readlink "$SELF")"
    [[ "$SELF" == /* ]] || SELF="$SELF_DIR/$SELF"
done
HERE="$(cd -P "$(dirname "$SELF")" && pwd -P)"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=lib.sh
source "$HERE/lib.sh"
SKILL_DIR="$(cd -P "$HERE/.." && pwd -P)"
AGENTS_ROOT="$(cd -P "$SKILL_DIR/../.." && pwd -P)"
PR_CONTEXT="$AGENTS_ROOT/scripts/pr-context.sh"

usage() {
    awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
    exit "${1:-0}"
}

# is_worktree_of <repo> <dir>: <dir> is registered as one of <repo>'s worktrees
is_worktree_of() {
    local want; want="$(cd -P "$2" && pwd -P)"
    git -C "$1" worktree list --porcelain | while read -r k p; do
        [ "$k" = worktree ] && [ -d "$p" ] && [ "$(cd -P "$p" && pwd -P)" = "$want" ] && { echo yes; break; }
    done | grep -q yes
}

status_of()   { jq -r --arg n "$1" '.probes[]|select(.name==$n)|.status' "$MANIFEST"; }
reason_of()   { jq -r --arg n "$1" '.probes[]|select(.name==$n)|(.reason // "") | sub("\\s+$"; "") | if . == "" then "no reason recorded" else . end' "$MANIFEST"; }
# redact_probe <pack/name> <replacement> <why>: a pinned replay replaces a
# probe's output that carries text from after the pinned head, and the
# manifest records the new hash and why.
redact_probe() {
    local file="$OUTDIR/probes/$1.out" tmp
    cp "$2" "$file"
    tmp="$(mktemp "$MANIFEST.XXXXXX")"
    jq --arg n "$1" --arg sha "$(sha256_stdin < "$file")" --arg why "$3" \
       '(.probes[] | select(.name == $n)) |= (.sha256 = $sha | .redacted = $why)' "$MANIFEST" > "$tmp" && mv "$tmp" "$MANIFEST"
}
require_ran() { [ "$(status_of "$1")" = RAN ] || die "probe $1 is $(status_of "$1"), cannot continue; see $MANIFEST"; }

remove_worktree() {  # <run>: give back or remove the worktree that run used, if it owns one
    local run="$1" ev="$1/evidence" kind wt="" rd=""
    # Only a PR run owns its worktree. In path mode the "worktree" is the
    # user's own repo dir, which must never be removed.
    kind="$(jq -r '.kind // ""' "$ev/target.json" 2>/dev/null || true)"
    [ -f "$ev/git/worktree-path" ] && wt="$(cat "$ev/git/worktree-path")"
    [ -f "$ev/git/repo-dir" ] && rd="$(cat "$ev/git/repo-dir")"
    if [ "$kind" = pr ] && [[ "$wt" =~ \.slot-[0-9]+$ ]]; then
        # a pool slot is given back, not deleted: the next review reuses it
        node "$HERE/worktree-pool.mjs" release --root "$(dirname "$wt")" --run "$(cd "$run" && pwd)"
    elif [ "$kind" = pr ] && [ -n "$wt" ] && [ "$wt" != "$rd" ] && [ -d "$wt" ]; then
        git -C "$rd" worktree remove --force "$wt" || die "could not remove worktree $wt"
        note "removed worktree $wt"
    else
        note "no worktree to remove for $run (kind=${kind:-?}, worktree=${wt:-none})"
    fi
    # refs/review/<N> is left in place: the next run's fetch force-updates it,
    # so keeping it costs nothing, and deleting it only made the ref's
    # existence depend on which run cleaned up last.
}

cleanup() {
    remove_worktree "$1"
    # A run that died after taking a slot but before it wrote worktree-path
    # still holds it; give back whatever slot this run holds.
    local tmp="${TMPDIR:-/tmp}"
    [ -d "$1" ] && node "$HERE/worktree-pool.mjs" release --root "${REVIEW_WORKTREE_ROOT:-${tmp%/}/review-worktrees}" --run "$(cd "$1" && pwd)" 2>/dev/null || true
    # a recheck run from before --core-only stopped checking the PR out
    # recreated the worktree after the main run's cleanup
    [ -d "$1/recheck/evidence" ] && remove_worktree "$1/recheck"
    exit 0
}

DEFAULT_BRANCH="" BASE_BRANCH=""
MODE="" PR="" REPO="" REPO_DIR="" BASE="" BASE_LABEL="" HEAD="" RUN="" CORE_ONLY="" SINCE="" AT="" AS_OF="" LIVE_HEAD="" PIN="" TEXT_HISTORY="" CUTOFF="" BASE_TODAY="" BASE_AT=""
ARGS=("$@")
while [ $# -gt 0 ]; do
    case "$1" in
        --pr)       MODE="pr";   PR="$2"; shift 2 ;;
        --core-only) CORE_ONLY=1; shift ;;
        --since)    SINCE="$2"; shift 2 ;;
        --at)       AT="$2"; shift 2 ;;
        --as-of)    AS_OF="$2"; shift 2 ;;
        --repo-dir) REPO_DIR="$2"; shift 2 ;;
        --path)     MODE="path"; REPO_DIR="$2"; shift 2 ;;
        --base)     BASE="$2"; shift 2 ;;
        --head)     HEAD="$2"; shift 2 ;;
        --out)      RUN="$2"; shift 2 ;;
        --cleanup)  cleanup "$2" ;;
        -h|--help)  usage 0 ;;
        *) die "unknown arg $1" ;;
    esac
done

[ -n "$MODE" ] && [ -n "$RUN" ] || die "need --pr or --path, and --out"
[ -z "$AT" ] || [ "$MODE" = pr ] || die "--at needs --pr (path mode already takes --head)"
[ -z "$AS_OF" ] || [ -n "$AT" ] || die "--as-of needs --at"
# absolute from here on: pack probes cd into the worktree and get these as env
mkdir -p "$RUN"; RUN="$(cd "$RUN" && pwd)"
REPO_DIR="${REPO_DIR:-$PWD}"; REPO_DIR="$(cd "$REPO_DIR" && pwd)" || die "no such directory: $REPO_DIR"

OUTDIR="$RUN/evidence"; MANIFEST="$OUTDIR/manifest.json"
# work/decisions, claims, refute exist before any reader runs: a reader that
# has to mkdir its own output dir is one more thing it can get wrong.
mkdir -p "$OUTDIR/pr" "$OUTDIR/git" "$OUTDIR/probes" "$RUN/work"/{decisions,claims,refute}
manifest_init
printf '%q ' "$(basename "$0")" "${ARGS[@]}" > "$OUTDIR/replay.txt"; echo >> "$OUTDIR/replay.txt"

# ---- resolve the target ---------------------------------------------------
if [ "$MODE" = pr ]; then
    if [[ "$PR" == */*#* ]]; then REPO="${PR%%#*}"; PR="${PR##*#}"; fi
    if [ -z "$REPO" ]; then
        # A bare number is a PR of this clone's repository: its upstream
        # remote, else origin. pr-repo.sh holds that rule, and the driver's
        # `start N` asks it too, so the two agree on what a number means.
        repo_rc=0
        REPO="$(bash "$HERE/pr-repo.sh" "$REPO_DIR" 2>/dev/null)" || repo_rc=$?
        # Exit 1 is its answer that the clone has neither remote. Anything
        # else is the helper itself failing, which is a different fault.
        [ "$repo_rc" -le 1 ] || die "cannot read the remotes of $REPO_DIR: $HERE/pr-repo.sh failed (exit $repo_rc)"
        [ "$repo_rc" -eq 0 ] || die "no origin/upstream remote in $REPO_DIR"
    fi
    # one GraphQL query for the shas
    # shellcheck disable=SC2016  # $o/$r/$n are GraphQL variables, not shell ones
    probe core pr-shas --needs gh -- gh api graphql \
        -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){defaultBranchRef{name} pullRequest(number:$n){number title state isDraft author{login} headRefOid baseRefOid baseRefName headRefName mergedAt mergeCommit{oid} reviewDecision changedFiles}}}' \
        -F o="${REPO%%/*}" -F r="${REPO##*/}" -F n="$PR"
    SHAS="$OUTDIR/probes/core/pr-shas.out"
    # The recheck reads over REST when GraphQL refuses: GitHub budgets the
    # two apart, and a spent GraphQL budget (up to an hour to reset) would
    # otherwise hold a rendered review back with REST calls to spare. Each
    # REST read is its own probe beside the GraphQL one, which stays FAILED
    # in the manifest; rest-fallback.mjs writes the GraphQL read's shape and
    # says what REST cannot carry. Only the recheck: a full review needs
    # pr-context's whole document, which REST does not rebuild, and a pinned
    # replay reads history REST does not have.
    REST_FALLBACK=""; [ -n "$CORE_ONLY" ] && [ -z "$AT" ] && REST_FALLBACK=1
    if [ "$(status_of core/pr-shas)" != RAN ] && [ -n "$REST_FALLBACK" ]; then
        probe core pr-shas-rest --needs gh -- node "$HERE/rest-fallback.mjs" shas "$REPO" "$PR"
        [ "$(status_of core/pr-shas-rest)" = RAN ] && SHAS="$OUTDIR/probes/core/pr-shas-rest.out"
    fi
    if [ "$(status_of core/pr-shas)" = RAN ] || [ "$SHAS" != "$OUTDIR/probes/core/pr-shas.out" ]; then
        HEAD="$(jq -r '.data.repository.pullRequest.headRefOid' "$SHAS")"
        BASE_BRANCH="$(jq -r '.data.repository.pullRequest.baseRefName' "$SHAS")"
        DEFAULT_BRANCH="$(jq -r '.data.repository.defaultBranchRef.name // empty' "$SHAS")"
        # the remote whose URL names this repo; in a fork setup that is usually `upstream`
        REMOTE="$(git -C "$REPO_DIR" remote -v | awk -v r="$REPO" '$3=="(fetch)" {
            u=$2; sub(/\.git$/, "", u); n=length(r)
            if (length(u) > n && substr(u, length(u)-n+1) == r && substr(u, length(u)-n, 1) ~ /[:\/]/) { print $1; exit } }')"
        [ -n "$REMOTE" ] || die "no remote in $REPO_DIR points at $REPO"
        # `+`: a force-pushed PR head is not a fast-forward of the one an
        # earlier run parked under refs/review/<N>, and without it the re-run
        # is refused.
        #
        # The base is fetched into this PR's own ref, refs/review-base/<N>,
        # never into the shared remote-tracking ref (the helper passes
        # --refmap= so git's opportunistic update of <remote>/<branch> is off).
        # Reviews of several PRs run at once against one clone; with a shared
        # base ref they contended for its lock, and a run's later probes read
        # whatever base the last fetch left there rather than the one its
        # merge-base was computed against.
        #
        # Retried only on a busy ref lock: reviews running at once against one
        # clone can still meet on a lock (packed-refs). The helper's path travels by --env, so the recorded
        # command (and the manifest hash) does not depend on the install path.
        # shellcheck disable=SC2016  # $FETCH_RETRY expands inside the probe's bash, by design
        probe core fetch --env "FETCH_RETRY=$HERE/git-fetch-retry.sh" -- bash -c '"$FETCH_RETRY" "$@"' _ \
            "$REPO_DIR" "$REMOTE" "+refs/pull/$PR/head:refs/review/$PR" "+refs/heads/$BASE_BRANCH:refs/review-base/$PR"
        require_ran core/fetch
        BASE="refs/review-base/$PR" BASE_LABEL="$REMOTE/$BASE_BRANCH"
        TMP="${TMPDIR:-/tmp}"; WT_ROOT="${REVIEW_WORKTREE_ROOT:-${TMP%/}/review-worktrees}"; WT=""
        if [ -n "$AT" ]; then
            LIVE_HEAD="$HEAD"
            # The PR's commits and force-pushes decide whether SHA was ever its
            # head; every page of both, shaped into {commits, pushes}.
            probe core pr-history --needs gh -- node "$HERE/pinned.mjs" history --repo "$REPO" --pr "$PR"
            HISTORY=""; [ "$(status_of core/pr-history)" = RAN ] && HISTORY="$OUTDIR/probes/core/pr-history.out"
            # The body's saved versions and the title's renames, to rebuild both
            # as of the pinned head. Versions after it would hand the replay its
            # answer, so the text leaves the evidence directory at once: it is
            # kept in a temp file until the context is built, and the probe's
            # output is replaced by a note (redact_probe).
            # shellcheck disable=SC2016  # GraphQL variables, not shell ones
            probe core pr-text-history --needs gh -- gh api graphql \
                -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){title body userContentEdits(first:100){totalCount nodes{editedAt diff}} renames: timelineItems(first:100,itemTypes:[RENAMED_TITLE_EVENT]){totalCount nodes{... on RenamedTitleEvent{createdAt previousTitle currentTitle}}}}}}' \
                -F o="${REPO%%/*}" -F r="${REPO##*/}" -F n="$PR" \
                --jq '.data.repository.pullRequest | {title, body, body_edits: {total: .userContentEdits.totalCount, items: [.userContentEdits.nodes[] | {at: .editedAt, text: .diff}]}, renames: {total: .renames.totalCount, items: [.renames.nodes[] | {at: .createdAt, previous: .previousTitle, current: .currentTitle}]}}'
            TEXT_HISTORY="$(mktemp "${TMPDIR:-/tmp}/review-pr-text.XXXXXX")"
            if [ "$(status_of core/pr-text-history)" = RAN ]; then
                cp "$OUTDIR/probes/core/pr-text-history.out" "$TEXT_HISTORY"
            else
                : > "$TEXT_HISTORY"
            fi
            echo '{"redacted":"the PR text history rebuilt the body and title as of the pinned head; it is not kept, since versions after that head would leak into the replay"}' > "$TEXT_HISTORY.note"
            redact_probe core/pr-text-history "$TEXT_HISTORY.note" "pinned replay: text versions after the pinned head removed"
            rm -f "$TEXT_HISTORY.note"
            # a head a force-push replaced is in no ref the fetch brought in
            if [[ "$AT" =~ ^[0-9a-f]{40}$ ]] && ! git -C "$REPO_DIR" rev-parse --verify -q "$AT^{commit}" >/dev/null; then
                probe core fetch-pinned -- git -C "$REPO_DIR" fetch -q "$REMOTE" "+$AT:refs/review-at/$PR"
            fi
            probe core pinned-head -- node "$HERE/pinned.mjs" resolve --repo-dir "$REPO_DIR" --at "$AT" \
                --live "refs/review/$PR" --base "$BASE" --remote "$REMOTE" ${HISTORY:+--history "$HISTORY"} ${AS_OF:+--as-of "$AS_OF"}
            [ "$(status_of core/pinned-head)" = RAN ] || die "--at $AT: $(cat "$OUTDIR/probes/core/pinned-head.err" 2>/dev/null)"
            PIN="$OUTDIR/probes/core/pinned-head.out"
            HEAD="$(jq -r .sha "$PIN")"
            # The base branch as it stood at the cutoff. Today's base would
            # hand the replay what merged after it (a sibling change, a rule
            # file edited since) through merge-base, base drift, CODEOWNERS,
            # rule files and repo packs. Unresolved, the base-relative probes
            # that only describe the base are withheld below.
            CUTOFF="$(jq -r '.cutoff // empty' "$PIN")"
            BASE_TODAY="$BASE"
            if [ -n "$CUTOFF" ]; then
                probe core base-at -- node "$HERE/pinned.mjs" base --repo-dir "$REPO_DIR" --ref "$BASE" --cutoff "$CUTOFF"
                if [ "$(status_of core/base-at)" = RAN ]; then
                    BASE_AT="$(jq -r .sha "$OUTDIR/probes/core/base-at.out")"
                    BASE="$BASE_AT" BASE_LABEL="$BASE_LABEL as of $CUTOFF"
                fi
            fi
        fi
        if [ -n "$CORE_ONLY" ]; then
            WT=""
        else
            # Re-runs must work whatever an earlier run left: prune forgets a
            # registered worktree whose directory is gone (`add` would refuse
            # the path), and a directory that is a dead worktree (its .git file
            # points at metadata that no longer exists) is removed. Anything
            # else at that path is not ours and stops the run.
            # A slot of the repository's worktree pool (worktree-pool.mjs): at
            # most REVIEW_WORKTREE_POOL of them, so reviews of one repository
            # wait for each other here rather than each checking out the whole
            # tree and building it at once. A slot held by a run that ended,
            # went idle or whose PR closed is taken back on the way.
            WT="$(node "$HERE/worktree-pool.mjs" acquire --root "$WT_ROOT" --repo "$REPO" --run "$RUN" --pr "$PR")" \
                || die "no review worktree for $REPO; see node $HERE/worktree-pool.mjs list --root $WT_ROOT"
            git -C "$REPO_DIR" worktree prune
            if [ -d "$WT" ] && ! is_worktree_of "$REPO_DIR" "$WT"; then
                if [ -f "$WT/.git" ] || [ -z "$(ls -A "$WT")" ]; then
                    rm -rf "$WT"; note "removed dead worktree dir $WT"
                else
                    die "$WT exists and is not a worktree of $REPO_DIR; refusing to touch it"
                fi
            fi
            if [ ! -d "$WT" ]; then
                probe core worktree -- git -C "$REPO_DIR" worktree add -q --detach "$WT" "$HEAD"
            else
                # a slot another review used: point it at this head, which
                # rewrites only the files that differ, and drop what that
                # review's probes left (ignored build output stays, warm)
                # shellcheck disable=SC2016  # $1 and $2 expand inside the probe's bash
                probe core worktree -- bash -c 'git -C "$1" checkout -q -f --detach "$2" && git -C "$1" clean -q -fd' _ "$WT" "$HEAD"
            fi
        fi
        if [ -z "$CORE_ONLY" ]; then
            require_ran core/worktree
            echo "$WT" > "$OUTDIR/git/worktree-path"
        fi
    else
        why="the GraphQL read failed: $(reason_of core/pr-shas)"
        [ -n "$REST_FALLBACK" ] && why="$why; the REST read failed too: $(reason_of core/pr-shas-rest)"
        die "cannot resolve PR $REPO#$PR ($why); see $MANIFEST"
    fi
    probe core pr-context --needs gh -- "$PR_CONTEXT" --pr "$REPO#$PR" --similar 3
    if [ "$(status_of core/pr-context)" != RAN ] && [ -n "$REST_FALLBACK" ]; then
        # the PR, its reviews and its threads, which is all the recheck reads
        # from the context; thread resolution is `unknown` over REST
        probe core pr-context-rest --needs gh -- node "$HERE/rest-fallback.mjs" context "$REPO" "$PR"
        [ "$(status_of core/pr-context-rest)" = RAN ] && cp "$OUTDIR/probes/core/pr-context-rest.out" "$OUTDIR/pr/context.json"
    fi
    if [ "$(status_of core/pr-context)" = RAN ]; then
        if [ -n "$PIN" ]; then
            # what was said after the PR moved past the pinned head is cut out,
            # and the body and title are the ones it had then (or withheld)
            node "$HERE/pinned.mjs" context "$OUTDIR/probes/core/pr-context.out" "$PIN" ${TEXT_HISTORY:+"$TEXT_HISTORY"} > "$OUTDIR/pr/context.json"
            redact_probe core/pr-context "$OUTDIR/pr/context.json" "pinned replay: today's body, title and live-only sections removed (pr/context.json)"
        else
            cp "$OUTDIR/probes/core/pr-context.out" "$OUTDIR/pr/context.json"
        fi
    fi
    # Other reviewers' standing objections (a latest changes-requested, an
    # unresolved thread they started), from the context just written: its
    # reviews and review threads come from the same paged GraphQL reads, and a
    # pinned replay's context is already cut at the pinned head. Without a
    # context the probe exits 127 and is UNAVAILABLE. post.mjs refuses an
    # APPROVE that does not settle each one (scripts/objections.mjs).
    # shellcheck disable=SC2016  # expands inside the probe's bash, by design
    probe core objections --env "OBJECTIONS=$HERE/objections.mjs" --env "CONTEXT=$OUTDIR/pr/context.json" -- bash -c \
        '[ -f "$CONTEXT" ] || { echo "no pr/context.json (core/pr-context did not run)" >&2; exit 127; }; node "$OBJECTIONS" evidence "$CONTEXT" "$1"' _ "$HEAD"
    if [ "$(status_of core/objections)" = RAN ]; then
        cp "$OUTDIR/probes/core/objections.out" "$OUTDIR/pr/objections.json"
    fi
    if [ -n "$PIN" ]; then
        # pr-shas carries today's title and state; give it the pinned title,
        # or none, and drop the state (review decision, open/merged, draft),
        # which can reflect reviews from after the cutoff
        if [ "$(status_of core/pr-shas)" = RAN ]; then
            title="$(node "$HERE/pinned.mjs" title "$PIN" "${TEXT_HISTORY:-/dev/null}" 2>/dev/null || true)"
            jq --arg t "${title:-(title unavailable at the pinned head)}" \
               '.data.repository.pullRequest |= (.title = $t | .reviewDecision = null | .state = null | .isDraft = null | .mergedAt = null | .mergeCommit = null | .changedFiles = null)' \
               "$OUTDIR/probes/core/pr-shas.out" > "$OUTDIR/probes/core/pr-shas.pinned"
            redact_probe core/pr-shas "$OUTDIR/probes/core/pr-shas.pinned" "pinned replay: title as of the pinned head; today's state removed"
            rm -f "$OUTDIR/probes/core/pr-shas.pinned"
        fi
        [ -z "$TEXT_HISTORY" ] || rm -f "$TEXT_HISTORY"
    fi
    if [ -n "$PIN" ]; then
        # `gh pr checks` reads the live head; a pinned run reads the check
        # runs of its own head, in the same shape. Commit statuses (the older
        # API) are not included. With a cutoff, only runs started by it count
        # (a re-run after it is a result the replayed review never saw), the
        # latest per name, and one that finished after it reads PENDING.
        if [ -n "$CUTOFF" ]; then
            [[ "$CUTOFF" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$ ]] || die "unexpected cutoff format: $CUTOFF"
            probe core pr-checks  --needs gh -- gh api --paginate "repos/$REPO/commits/$HEAD/check-runs?per_page=100&filter=all" \
                --jq "[.check_runs[] | select((.started_at // \"\") != \"\" and .started_at <= \"$CUTOFF\")] | group_by(.name) | map(max_by(.started_at)) | map({name, state: (if (.completed_at // \"\") == \"\" or .completed_at > \"$CUTOFF\" then \"PENDING\" else ((.conclusion // .status) | ascii_upcase | if . == \"IN_PROGRESS\" or . == \"QUEUED\" then \"PENDING\" else . end) end), link: .html_url, workflow: \"\"})"
        else
            probe core pr-checks  --needs gh -- gh api --paginate "repos/$REPO/commits/$HEAD/check-runs?per_page=100" \
                --jq '[.check_runs[] | {name, state: ((.conclusion // .status) | ascii_upcase | if . == "IN_PROGRESS" or . == "QUEUED" then "PENDING" else . end), link: .html_url, workflow: ""}]'
        fi
    else
        probe core pr-checks  --needs gh -- gh pr checks "$PR" --repo "$REPO" --json name,state,link,workflow
        # `gh pr checks` reads GraphQL too; freshness.mjs reads this probe
        # when that one did not run
        if [ "$(status_of core/pr-checks)" != RAN ] && [ -n "$REST_FALLBACK" ]; then
            probe core pr-checks-rest --needs gh -- node "$HERE/rest-fallback.mjs" checks "$REPO" "$HEAD"
        fi
    fi
    # Each check run's own summary, one JSON object per line. Some CI reports
    # many checks inside one run's summary (a table of sub-checks, the failed
    # instance, the error), which pr-checks never shows: without this a
    # sub-check that passed reads as "no result at this head".
    if [ -n "$CUTOFF" ]; then
        # a summary written after the cutoff is a result the replayed review never saw
        probe core check-summaries --needs gh -- gh api --paginate "repos/$REPO/commits/$HEAD/check-runs?per_page=100&filter=all" \
            --jq ".check_runs[] | select((.output.summary // \"\") != \"\" and (.completed_at // \"\") != \"\" and .completed_at <= \"$CUTOFF\") | {name, status, conclusion, summary: (.output.summary[0:20000])}"
    else
        probe core check-summaries --needs gh -- gh api --paginate "repos/$REPO/commits/$HEAD/check-runs?per_page=100" \
            --jq '.check_runs[] | select((.output.summary // "") != "") | {name, status, conclusion, summary: (.output.summary[0:20000])}'
    fi
else
    [ -n "$BASE" ] && [ -n "$HEAD" ] || die "--path needs --base and --head"
    BASE_LABEL="$BASE"
    REPO="$(basename "$REPO_DIR")"; PR=""
    WT="$REPO_DIR"
    echo "$WT" > "$OUTDIR/git/worktree-path"
    # no PR in path mode; recorded as UNAVAILABLE with a reason, not skipped.
    # The script is still located first, so a broken install surfaces here
    # instead of only on the next PR run. The path travels by --env, not as an
    # argument, so the recorded cmd (and the manifest hash) stays install-free.
    # shellcheck disable=SC2016  # $PR_CONTEXT expands inside the probe's bash, by design
    probe core pr-context --env "PR_CONTEXT=$PR_CONTEXT" -- bash -c \
        '[ -f "$PR_CONTEXT" ] || { echo "pr-context.sh not found at $PR_CONTEXT" >&2; exit 127; }; echo "no PR in path mode" >&2; exit 127'
fi
echo "$REPO_DIR" > "$OUTDIR/git/repo-dir"
# `base` is the name a person reads (upstream/main); `base_ref` is what every
# git command here uses, and `base_sha` where it pointed when the run began.
BASE_SHA="$(git -C "$REPO_DIR" rev-parse --verify -q "$BASE^{commit}" || true)"
jq -n --arg kind "$MODE" --arg repo "$REPO" --arg pr "$PR" --arg base "$BASE_LABEL" --arg base_ref "$BASE" --arg base_sha "$BASE_SHA" \
      --arg head "$HEAD" --arg worktree "$WT" --arg repo_dir "$REPO_DIR" --arg live "$LIVE_HEAD" --arg pin "$PIN" \
      --arg base_today "$BASE_TODAY" --arg base_at "$BASE_AT" \
   '{kind:$kind, repo:$repo, pr:$pr, base:$base, base_ref:$base_ref, base_sha:$base_sha, head:$head, worktree:$worktree, repo_dir:$repo_dir}
    + (if $pin == "" then {} else (input as $p | {pinned:$head, live_head:$live, pinned_how:$p.how, as_of:$p.as_of, moved_at:$p.moved_at, cutoff:$p.cutoff, cutoff_basis:$p.cutoff_basis}
         + (if $base_at != "" then
              {base_as_of:{sha:$base_at, ref_today:$base_today, cutoff:$p.cutoff, method:"git rev-list -1 --first-parent --before=<cutoff> on the base branch"},
               base_note:"merge-base, staleness, base drift, CODEOWNERS, rule files and repo packs read the base as of the cutoff"}
            else
              {base_as_of:null,
               base_note:"the base as of the cutoff could not be resolved: staleness and base drift are withheld; merge-base, CODEOWNERS, rule files and repo packs read the base branch as it is now"}
            end)
         + {withheld:(["core/sibling-prs"] + (if $base_at != "" then [] else ["core/staleness", "core/base-drift"] end)),
            live_only:["site and HUD packs run as they would today and may read live state"]}) end)' \
   ${PIN:+"$PIN"} > "$OUTDIR/target.json"

# ---- git facts ------------------------------------------------------------
probe core merge-base  -- git -C "$REPO_DIR" merge-base "$BASE" "$HEAD"
require_ran core/merge-base
cp "$OUTDIR/probes/core/merge-base.out" "$OUTDIR/git/merge-base"
MB="$(cat "$OUTDIR/git/merge-base")"
probe core diff        -- git -C "$REPO_DIR" diff "$MB" "$HEAD"
cp "$OUTDIR/probes/core/diff.out" "$OUTDIR/git/diff.patch"
probe core files       -- git -C "$REPO_DIR" diff --name-only "$MB" "$HEAD"
cp "$OUTDIR/probes/core/files.out" "$OUTDIR/git/files"
# withheld in a pinned replay whose base could not be pinned to the cutoff:
# against today's base they count and list what merged after it
WITHHOLD_BASE=""; [ -n "$PIN" ] && [ -z "$BASE_AT" ] && WITHHOLD_BASE=1
if [ -n "$WITHHOLD_BASE" ]; then
    probe core staleness -- bash -c 'echo "withheld in a pinned replay: the base as of the cutoff could not be resolved, and today'"'"'s base would count commits merged after it" >&2; exit 127'
else
    probe core staleness   -- git -C "$REPO_DIR" rev-list --count "$MB..$BASE"
fi
cp "$OUTDIR/probes/core/staleness.out" "$OUTDIR/git/behind-base"
probe core commits     -- git -C "$REPO_DIR" log --format='%H %cI %s' "$MB..$HEAD"
if [ -n "$SINCE" ]; then
    # A force-push can leave the earlier head unreachable; it is still in the
    # clone until gc prunes it, and when it is gone the probe says so.
    # shellcheck disable=SC2016  # the variables expand inside the probe's bash, by design
    # When history was rewritten (a rebase onto a newer base, then a force-push),
    # a plain diff of the two heads carries every base commit in between, so the
    # probe compares the two PR ranges with range-diff instead: only the PR's
    # own commits, matched old to new.
    # The range-diff is cut at DELTA_LIMIT lines. Whether it was cut is
    # recorded beside the output, in since-last-review.meta.json
    # ({truncated, limit, lines}), so a reader takes the probe's word for it
    # instead of guessing from the output's length; prior-context.mjs plan
    # reads it. The path travels by --env, so the recorded cmd stays free of
    # the run directory.
    rm -f "$OUTDIR/probes/core/since-last-review.meta.json"
    probe core since-last-review --env "REPO_DIR=$REPO_DIR" --env "SINCE=$SINCE" --env "HEAD=$HEAD" --env "BASE=$BASE" --env "MB=$MB" \
        --env "META=$OUTDIR/probes/core/since-last-review.meta.json" --env "DELTA_LIMIT=3000" -- bash -c '
        meta() { printf "{\"truncated\":%s,\"limit\":%s,\"lines\":%s}\n" "$1" "$DELTA_LIMIT" "$2" > "$META"; }
        git -C "$REPO_DIR" cat-file -e "$SINCE^{commit}" 2>/dev/null || { echo "earlier head $SINCE is not in the clone (force-pushed and pruned?)" >&2; exit 127; }
        if [ "$(git -C "$REPO_DIR" rev-parse "$SINCE^{commit}")" = "$(git -C "$REPO_DIR" rev-parse "$HEAD^{commit}")" ]; then echo "none: the head has not moved since the last review"; meta false null; exit 0; fi
        if git -C "$REPO_DIR" merge-base --is-ancestor "$SINCE" "$HEAD"; then echo "## commits since the last review ($SINCE..$HEAD)"; git -C "$REPO_DIR" log --format="%h %cI %s" "$SINCE..$HEAD"
            echo; echo "## files changed since the last review"; git -C "$REPO_DIR" diff --stat "$SINCE" "$HEAD"
            meta false null
        else
            OLDMB="$(git -C "$REPO_DIR" merge-base "$BASE" "$SINCE")"
            echo "## history rewritten: $SINCE is not an ancestor of $HEAD (force-push); range-diff of the PR commits, old $OLDMB..$SINCE vs new $MB..$HEAD"
            rd="$(mktemp)"; trap "rm -f \"$rd\"" EXIT
            # no meta when range-diff itself failed: nothing says what was cut
            if git -C "$REPO_DIR" range-diff --no-color "$OLDMB..$SINCE" "$MB..$HEAD" > "$rd"; then
                n="$(wc -l < "$rd" | tr -d " ")"
                head -n "$DELTA_LIMIT" "$rd"
                if [ "$n" -gt "$DELTA_LIMIT" ]; then meta true "$n"; else meta false "$n"; fi
            fi
        fi'
fi
# The files packs match and run over. A first review: the whole PR. A
# re-review whose earlier head is an ancestor of this one: only the PR's files
# a commit since then touched (a merge from the base touches base files too,
# which the intersection with git/files drops). Anything else (history
# rewritten, the earlier head gone, nothing since): the whole PR, since no
# delta can be trusted. git/files stays the whole PR for everything else.
cp "$OUTDIR/git/files" "$OUTDIR/git/pack-files"
if [ -n "$SINCE" ] && git -C "$REPO_DIR" cat-file -e "$SINCE^{commit}" 2>/dev/null \
    && [ "$(git -C "$REPO_DIR" rev-parse "$SINCE^{commit}")" != "$(git -C "$REPO_DIR" rev-parse "$HEAD^{commit}")" ] \
    && git -C "$REPO_DIR" merge-base --is-ancestor "$SINCE" "$HEAD"; then
    git -C "$REPO_DIR" diff --name-only "$SINCE" "$HEAD" > "$OUTDIR/git/since-files.tmp"
    # grep exits 1 when nothing matches: an empty delta is a valid answer
    grep -Fx -f "$OUTDIR/git/since-files.tmp" "$OUTDIR/git/files" > "$OUTDIR/git/pack-files" || true
    rm -f "$OUTDIR/git/since-files.tmp"
fi
# Base commits since the merge-base that touch a file this change touches. The
# staleness count says how far the base moved; this says whether it moved under
# the change, which is what a merge-ref CI run or a rebase will meet.
# shellcheck disable=SC2016  # the variables expand inside the probe's bash, by design
if [ -n "$WITHHOLD_BASE" ]; then
    probe core base-drift -- bash -c 'echo "withheld in a pinned replay: the base as of the cutoff could not be resolved, and today'"'"'s base would list commits merged after it" >&2; exit 127'
else
probe core base-drift --env "REPO_DIR=$REPO_DIR" --env "MB=$MB" --env "BASE=$BASE" --env "FILES=$OUTDIR/git/files" -- bash -c \
    'n="$(git -C "$REPO_DIR" rev-list --count "$MB..$BASE")"; out="$(xargs git -C "$REPO_DIR" log --format="%h %cI %s" "$MB..$BASE" -- < "$FILES")"; if [ -n "$out" ]; then echo "$out"; else echo "none: $n base commit(s) since the merge-base, none touch a changed file"; fi'
fi
if [ -n "$CORE_ONLY" ]; then
    jq -S 'del(.probes[].started, .probes[].ended)' "$MANIFEST" | sha256_stdin > "$OUTDIR/manifest.sha256"
    note "core evidence written to $OUTDIR ($(jq '.probes|length' "$MANIFEST") probes; worktree, modules, owners and packs skipped)"
    exit 0
fi

# ---- sibling PRs ----------------------------------------------------------
# The author's other open PRs that touch a file this one touches. Two PRs by
# one author editing the same lines is where a stack or a parallel branch
# goes inconsistent (one assumes the other's state, or both change a value
# two ways), and neither PR's own review sees it. Each overlapping sibling's
# diff, cut to the shared files, is kept so a reader can settle the question
# without a fetch. At most five siblings.
if [ "$MODE" = pr ] && [ -n "$PIN" ]; then
    # Withheld in a pinned replay: the author's open PRs as they are today,
    # some opened after the cutoff, others merged or rewritten since. GitHub
    # keeps no list of what was open at a past time to rebuild it from.
    probe core sibling-prs -- bash -c 'echo "withheld in a pinned replay: the author'"'"'s open pull requests are listed as they are today, not as of the cutoff" >&2; exit 127'
elif [ "$MODE" = pr ]; then
    AUTHOR="$(jq -r '.data.repository.pullRequest.author.login // empty' "$OUTDIR/probes/core/pr-shas.out" 2>/dev/null || true)"
    # shellcheck disable=SC2016  # the variables expand inside the probe's bash, by design
    probe core sibling-prs --needs gh --env "REPO=$REPO" --env "PR=$PR" --env "AUTHOR=$AUTHOR" --env "FILES=$OUTDIR/git/files" -- bash -c '
        [ -n "$AUTHOR" ] || { echo "PR author unknown (core/pr-shas)" >&2; exit 127; }
        list="$(gh pr list --repo "$REPO" --author "$AUTHOR" --state open --limit 50 --json number,title,headRefOid,baseRefName,files)" || exit 1
        mine="$(jq -R -s "split(\"\n\") | map(select(length > 0))" < "$FILES")"
        sib="$(jq --argjson mine "$mine" --argjson pr "$PR" -c "[.[] | select(.number != \$pr)
            | {number, title, head: .headRefOid, base: .baseRefName, shared: ([.files[]?.path] - ([.files[]?.path] - \$mine))}
            | select(.shared | length > 0)] | .[:5]" <<<"$list")"
        n="$(jq length <<<"$sib")"
        if [ "$n" = 0 ]; then echo "none: no other open PR by $AUTHOR touches a file this PR touches"; exit 0; fi
        # The shared paths reach awk through ENVIRON, not -v: BSD awk (macOS)
        # rejects a newline in a -v value, which once made every sibling diff
        # come back empty while the probe still reported RAN. A sibling whose
        # diff cannot be read says why, and the probe fails when none could.
        failed=0
        while read -r s; do
            m="$(jq -r .number <<<"$s")"
            echo "## #$m $(jq -r .title <<<"$s") (head $(jq -r .head <<<"$s" | cut -c1-12), base $(jq -r .base <<<"$s"))"
            echo "shared: $(jq -r ".shared | join(\", \")" <<<"$s")"
            if ! d="$(gh pr diff "$m" --repo "$REPO")"; then
                echo "(diff unavailable: gh pr diff failed)"; failed=$((failed + 1))
            elif ! SHARED="$(jq -r ".shared | join(\"\n\")" <<<"$s")" awk "
                BEGIN { n = split(ENVIRON[\"SHARED\"], f, \"\n\"); for (i = 1; i <= n; i++) want[\"a/\" f[i]] = 1 }
                /^diff --git / { keep = (\$3 in want) }
                keep" <<<"$d"; then
                echo "(diff unavailable: filtering it failed)"; failed=$((failed + 1))
            fi
            echo
        done < <(jq -c ".[]" <<<"$sib")
        [ "$failed" -lt "$n" ] || { echo "no sibling diff could be read" >&2; exit 1; }'
fi

# Nearest go.mod above each changed file, deduped: the unit `go build` works
# in. git/go-packages pairs each module with the package dirs (relative to it)
# holding a changed .go file that still exists, so a test or lint probe can
# scope to what changed instead of the whole module.
gp="$OUTDIR/git/go-packages"; : > "$gp.unsorted"
while read -r f; do
    d="$(dirname "$f")"
    m="$d"
    while [ "$m" != "." ] && [ ! -f "$WT/$m/go.mod" ]; do m="$(dirname "$m")"; done
    # an if, not `&&`: a bare test as the loop's last command would make the
    # pipeline fail under pipefail when the last file is outside any module
    if [ -f "$WT/$m/go.mod" ]; then
        echo "$m"
        if [[ "$f" == *.go ]] && [ -e "$WT/$f" ]; then
            if [ "$d" = "$m" ]; then rel=.; elif [ "$m" = . ]; then rel="./$d"; else rel="./${d#"$m"/}"; fi
            echo "$m $rel" >> "$gp.unsorted"
        fi
    fi
done < "$OUTDIR/git/files" | sort -u > "$OUTDIR/git/modules"
sort -u "$gp.unsorted" > "$gp"; rm -f "$gp.unsorted"
# The modules and packages packs run over: those holding a git/pack-files file.
# On a first review that is every module above; on a re-review, only the ones
# the delta touches, so build and vet skip modules nothing since has changed.
awk 'NR == FNR { f[++n] = $0; next }
     { for (i = 1; i <= n; i++) if ($1 == "." || index(f[i], $1 "/") == 1) { print; next } }' \
    "$OUTDIR/git/pack-files" "$OUTDIR/git/modules" > "$OUTDIR/git/pack-modules"
awk 'NR == FNR { m[$0] = 1; next } ($1 in m)' "$OUTDIR/git/pack-modules" "$gp" > "$OUTDIR/git/pack-go-packages"

# ---- owners ---------------------------------------------------------------
# CODEOWNERS is read at the BASE ref of the reviewer's checkout, never from the
# PR worktree: GitHub resolves reviewers from the base branch, and a PR must
# not be able to rewrite its own ownership evidence.
CO_LOC=""
for c in .github/CODEOWNERS CODEOWNERS docs/CODEOWNERS; do
    if git -C "$REPO_DIR" show "$BASE:$c" > "$OUTDIR/CODEOWNERS" 2>/dev/null; then CO_LOC="$c"; break; fi
done
if [ -n "$CO_LOC" ]; then
    # Not a direct `node codeowners.mjs "$OUTDIR/CODEOWNERS"` call: run inside
    # OUTDIR with relative paths so neither the recorded command nor the output
    # names the run directory, and the manifest hash stays equal across run
    # dirs of the same target. Positional args, not a quoted command string.
    # shellcheck disable=SC2016  # $OUTDIR and $1 expand inside the probe's bash, by design
    probe core owners --env "OUTDIR=$OUTDIR" -- bash -c 'cd "$OUTDIR" && node "$1" CODEOWNERS < git/files' _ "$HERE/codeowners.mjs"
    if [ "$(status_of core/owners)" = RAN ]; then
        jq --arg ref "$BASE_LABEL" --arg sha "$BASE_SHA" --arg loc "$CO_LOC" '. + {ref: $ref, ref_sha: $sha, location: $loc}' "$OUTDIR/probes/core/owners.out" > "$OUTDIR/owners.json"
    fi
else
    rm -f "$OUTDIR/CODEOWNERS"
    # shellcheck disable=SC2016  # $BASE expands inside the probe's bash, by design
    probe core owners --env "BASE=$BASE" -- bash -c 'echo "no CODEOWNERS file at $BASE" >&2; exit 127'
fi

# ---- rule files -----------------------------------------------------------
# The AGENTS.md / CLAUDE.md in every directory from the root down to each
# changed file: the repo's own rules for the code this change touches. Read
# from the trusted clone at BASE, like CODEOWNERS; a PR's edit to a rule file
# is copied beside the base one (rules/head/) and flagged, never in its place.
# Run inside OUTDIR with relative paths so the manifest hash stays equal
# across run dirs of the same target.
# shellcheck disable=SC2016  # $OUTDIR, $REPO_DIR and $1 expand inside the probe's bash, by design
probe core rule-files --env "OUTDIR=$OUTDIR" --env "REPO_DIR=$REPO_DIR" --env "BASE=$BASE" --env "HEAD=$HEAD" -- \
    bash -c 'cd "$OUTDIR" && rm -rf rules && node "$1" "$REPO_DIR" "$BASE" "$HEAD" < git/files' _ "$HERE/rule-files.mjs"
if [ "$(status_of core/rule-files)" = RAN ]; then
    cp "$OUTDIR/probes/core/rule-files.out" "$OUTDIR/rules.json"
fi

# ---- packs ----------------------------------------------------------------
# Three files, later winning per pack name (packs-match.mjs replaces a pack
# whole): the skill's, then the repo's, then the reviewer's own in $HUD_ROOT.
# The personal file comes last because it is the site override: a reviewer
# whose environment a repo pack does not fit (a different remote, a missing
# tool, a probe too heavy for their disk) replaces it there without editing
# the repo.
PACK_FILES=("$SKILL_DIR/packs.yaml")
# Repo-local packs come from the reviewer's trusted checkout at the BASE ref, never
# from the PR worktree: the PR author controls the worktree and probes run with
# the reviewer's credentials. A PR cannot add or change the packs that review it.
#
# Nor can it choose them through its base. The base branch is the author's
# pick: anyone who can push a branch can put packs on it and open a PR
# against it, and those packs would run with the reviewer's credentials. So a
# PR's repo packs are read only when it targets the repo's default branch; a
# PR on any other base, or one whose default branch could not be read, gets
# none, and repo-review-packs.skipped says why. A path-mode run names its own
# --base, so the reviewer chose it.
rm -f "$OUTDIR/repo-review-packs.yaml" "$OUTDIR/repo-review-packs.skipped"
PACKS_REF="$BASE"
if [ -n "$BASE_BRANCH" ] && [ "$BASE_BRANCH" != "$DEFAULT_BRANCH" ]; then
    PACKS_REF=""
    if [ -z "$DEFAULT_BRANCH" ]; then why="the repo's default branch could not be read"; else why="the PR targets $BASE_BRANCH, not the default branch $DEFAULT_BRANCH"; fi
    if git -C "$REPO_DIR" cat-file -e "$BASE:.claude/review-packs.yaml" 2>/dev/null; then
        echo "repo packs not used: $why, and a PR's base is its author's choice" > "$OUTDIR/repo-review-packs.skipped"
        echo "review-evidence: repo packs not used: $why" >&2
    fi
fi
if [ -n "$PACKS_REF" ] && git -C "$REPO_DIR" show "$PACKS_REF:.claude/review-packs.yaml" > "$OUTDIR/repo-review-packs.yaml" 2>/dev/null; then
    PACK_FILES+=("$OUTDIR/repo-review-packs.yaml")
else
    rm -f "$OUTDIR/repo-review-packs.yaml"
fi
HUD="${HUD_ROOT:-$HOME/hud}"
[ -f "$HUD/review-packs.yaml" ] && PACK_FILES+=("$HUD/review-packs.yaml")
node "$HERE/packs-match.mjs" "${PACK_FILES[@]}" < "$OUTDIR/git/pack-files" > "$OUTDIR/packs.json"

# Packs run concurrently, REVIEW_PACK_JOBS at a time (default 4); a pack's
# own probes stay in order, since a later one may read an earlier one's
# output. Each pack writes its manifest rows to its own file, so no two
# writers share the manifest, and the rows are merged in packs.json order
# afterwards: the manifest, and so manifest.sha256, come out exactly as a
# one-at-a-time run would write them. Batches rather than `wait -n`, which
# macOS's bash 3.2 lacks.
run_pack() {  # <index> <pack json>
    local idx="$1" pack="$2" name pt pname cmd
    MANIFEST="$OUTDIR/.packs/$idx.json"; jq -n '{probes: []}' > "$MANIFEST"
    name="$(jq -r .name <<<"$pack")"
    local needs=(); while read -r b; do [ -n "$b" ] && needs+=(--needs "$b"); done < <(jq -r '.needs[]?' <<<"$pack")
    # a pack may raise (or lower) the per-probe time limit: `timeout: <seconds>`
    local ptimeout=(); pt="$(jq -r '.timeout // empty' <<<"$pack")"; [ -n "$pt" ] && ptimeout=(--timeout "$pt")
    # @json keeps a block-scalar command on one line; a pack may carry only a question
    jq -r '(.probes // {}) | to_entries[] | "\(.key)\t\(.value|@json)"' <<<"$pack" | while IFS=$'\t' read -r pname cmd; do
        cmd="$(jq -r . <<<"$cmd")"
        # stdin is the probe list; a command that read it would eat the next probe
        probe "$name" "$pname" "${needs[@]+"${needs[@]}"}" "${ptimeout[@]+"${ptimeout[@]}"}" \
            --env "WORKTREE=$WT" --env "REPO_DIR=$REPO_DIR" --env "OUTDIR=$OUTDIR" \
            --env "FILES=$OUTDIR/git/pack-files" --env "MODULES=$OUTDIR/git/pack-modules" \
            --env "GO_PACKAGES=$OUTDIR/git/pack-go-packages" --env "MERGE_BASE=$MB" \
            --env "BASE=$BASE" --env "HEAD=$HEAD" --env "PR=$PR" --env "REPO=$REPO" \
            --env "SKILL_DIR=$SKILL_DIR" \
            -- bash -c "$cmd" < /dev/null
    done
}
rm -rf "$OUTDIR/.packs"; mkdir -p "$OUTDIR/.packs"
PACK_JOBS="${REVIEW_PACK_JOBS:-4}"
[[ "$PACK_JOBS" =~ ^[1-9][0-9]*$ ]] || die "REVIEW_PACK_JOBS must be a positive integer, got '$PACK_JOBS'"
PACKS=(); while IFS= read -r pack; do PACKS+=("$pack"); done < <(jq -c '.matched[]' "$OUTDIR/packs.json")
i=0
while [ "$i" -lt "${#PACKS[@]}" ]; do
    j=0
    while [ "$j" -lt "$PACK_JOBS" ] && [ "$i" -lt "${#PACKS[@]}" ]; do
        ( run_pack "$i" "${PACKS[$i]}" ) &
        i=$((i + 1)); j=$((j + 1))
    done
    wait
done
rows=(); for ((k = 0; k < ${#PACKS[@]}; k++)); do rows+=("$OUTDIR/.packs/$k.json"); done
if [ "${#rows[@]}" -gt 0 ]; then
    tmp="$(mktemp "$MANIFEST.XXXXXX")"
    jq -s '.[0] + {probes: (.[0].probes + ([.[1:][].probes] | add // []))}' "$MANIFEST" "${rows[@]}" > "$tmp" && mv "$tmp" "$MANIFEST"
fi
rm -rf "$OUTDIR/.packs"

# manifest hash: the replay check compares this across runs, so timestamps
# are left out and keys are sorted
jq -S 'del(.probes[].started, .probes[].ended)' "$MANIFEST" | sha256_stdin > "$OUTDIR/manifest.sha256"
note "evidence written to $OUTDIR ($(jq '.probes|length' "$MANIFEST") probes; $(jq '[.probes[]|select(.status=="UNAVAILABLE")]|length' "$MANIFEST") unavailable)"
