#!/usr/bin/env bash
# Offline: builds a fixture repo with a base branch and a feature branch, runs
# review-evidence.sh in path mode, and checks the layout and statuses. gh is
# masked from PATH so every network probe must come back UNAVAILABLE, never
# silently absent.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"; mkdir -p "$repo"; cd "$repo"
git init -q -b main; git config user.email t@t; git config user.name t
# a global commit.gpgsign would make these fixture commits reach for gitsign/rekor
git config commit.gpgsign false
mkdir -p .github mod/a && printf '*\t@org/all\n/mod/\t@org/mod\n' > .github/CODEOWNERS
printf 'module example.com/a\n\ngo 1.22\n' > mod/a/go.mod
printf 'package a\n\nfunc A() int { return 1 }\n' > mod/a/a.go
echo "# readme" > README.md
echo "mod rule: keep the old index one release" > mod/AGENTS.md
git add -A && git commit -qm base
git checkout -qb feature
printf 'package a\n\nfunc A() int { return 2 }\n' > mod/a/a.go
# zz.md sorts after mod/a/a.go and has no go.mod above it: the modules loop
# must not abort the run when the last changed file is outside a Go module.
echo zz > zz.md; git add zz.md
# the PR rewrites CODEOWNERS to claim everything: owners must still come from base
printf '*\t@attacker\n' > .github/CODEOWNERS
# and relaxes a rule file: the rule must still come from base
echo "mod rule: anything goes" > mod/AGENTS.md
git commit -qam change
git checkout -q main && echo more >> README.md && git commit -qam "main moved"
git checkout -q feature

bin="$tmp/bin"; mkdir -p "$bin"   # a PATH with no gh, no go, no modmap
for t in git jq node yq sha256sum shasum date mktemp head tr cut mkdir cat grep sort uniq xargs dirname basename wc sed awk tee rm mv cp realpath readlink bash sh env sleep; do
    p="$(command -v $t || true)"; [ -n "$p" ] && ln -sf "$p" "$bin/$t"
done

# a site pack file: a YAML block-scalar probe must run as ONE probe, and a
# pack that only asks a question (no probes) must not abort the run
hud="$tmp/hud"; mkdir -p "$hud"
cat > "$hud/review-packs.yaml" <<'YAML'
packs:
  multi:
    question: "does a block-scalar probe run as one command?"
    match: ["**/*.md"]
    probes:
      two: |
        echo one
        echo two
  bare:
    question: "a pack with a question and no probes"
    match: ["**/*.go"]
  slow:
    question: "does a pack-level timeout stop a hung probe without losing the next one?"
    match: ["**/*.md"]
    timeout: 1
    probes:
      hang: 'sleep 30'
      next: 'echo after-hang'
  par1:
    question: "do independent packs run at the same time?"
    match: ["**/*.md"]
    probes:
      wait: 'sleep 2; echo one'
  par2:
    question: "do independent packs run at the same time?"
    match: ["**/*.md"]
    probes:
      wait: 'sleep 2; echo two'
YAML

out="$tmp/run"
HUD_ROOT="$hud" PATH="$bin" bash "$HERE/../scripts/review-evidence.sh" --path "$repo" --base main --head feature --out "$out"

m="$out/evidence/manifest.json"
[ -f "$m" ] || { echo "no manifest"; exit 1; }
st() { jq -r --arg n "$1" '.probes[] | select(.name==$n) | .status' "$m"; }
[ "$(st core/diff)" = RAN ]          || { echo "diff: $(st core/diff)"; exit 1; }
[ "$(st core/merge-base)" = RAN ]    || { echo "merge-base"; exit 1; }
[ "$(st core/staleness)" = RAN ]     || { echo "staleness"; exit 1; }
[ "$(st core/owners)" = RAN ]        || { echo "owners"; exit 1; }
[ "$(st core/rule-files)" = RAN ]    || { echo "rule-files: $(st core/rule-files)"; exit 1; }
jq -e '.rules | any(.path == "mod/AGENTS.md" and .at == "base" and .changed_in_pr and (.applies_to | index("mod/a/a.go")))' "$out/evidence/rules.json" >/dev/null || { echo "rules.json: $(cat "$out/evidence/rules.json")"; exit 1; }
grep -q "one release" "$out/evidence/rules/mod/AGENTS.md" || { echo "rule must come from the base ref"; exit 1; }
grep -q "anything goes" "$out/evidence/rules/head/mod/AGENTS.md" || { echo "the PR's edit must sit beside the base rule"; exit 1; }
[ "$(st core/pr-context)" = UNAVAILABLE ] || { echo "pr-context must be UNAVAILABLE without gh, got $(st core/pr-context)"; exit 1; }
[ "$(st go-graph/build)" = UNAVAILABLE ]  || { echo "go-graph/build must be UNAVAILABLE without go, got $(st go-graph/build)"; exit 1; }
grep -q 'return 2' "$out/evidence/git/diff.patch"                 || { echo "diff content"; exit 1; }
[ "$(cat "$out/evidence/git/behind-base")" = 1 ]                   || { echo "staleness count want 1 got $(cat "$out/evidence/git/behind-base")"; exit 1; }
jq -e '.paths["mod/a/a.go"].owners == ["@org/mod"]' "$out/evidence/owners.json" >/dev/null || { echo "owners must come from the base ref, got $(jq -c '.paths["mod/a/a.go"].owners' "$out/evidence/owners.json")"; exit 1; }
jq -e '.ref == "main"' "$out/evidence/owners.json" >/dev/null || { echo "owners.json must record the ref it was read at"; exit 1; }
jq -e '.matched | map(.name) | index("go-graph")' "$out/evidence/packs.json" >/dev/null || { echo "go-graph pack should match"; exit 1; }
jq -e '.kind == "path" and .base == "main" and .head == "feature"' "$out/evidence/target.json" >/dev/null || { echo "target.json"; exit 1; }
[ "$(cat "$out/evidence/git/modules")" = 'mod/a' ]                 || { echo "modules list want exactly mod/a, got: $(cat "$out/evidence/git/modules")"; exit 1; }
# the changed .go file sits at the module root, so its package dir is "."
[ "$(cat "$out/evidence/git/go-packages")" = 'mod/a .' ]           || { echo "go-packages want 'mod/a .', got: $(cat "$out/evidence/git/go-packages")"; exit 1; }
# main moved one commit, but only README.md, which the feature does not touch
[ "$(st core/base-drift)" = RAN ]    || { echo "base-drift: $(st core/base-drift)"; exit 1; }
grep -q '^none: 1 base commit(s) since the merge-base, none touch a changed file$' "$out/evidence/probes/core/base-drift.out" || { echo "base-drift want none, got: $(cat "$out/evidence/probes/core/base-drift.out")"; exit 1; }
for f in owners.json packs.json manifest.sha256; do [ -f "$out/evidence/$f" ] || { echo "missing $f: run aborted early"; exit 1; }; done
# the reader output dirs exist before any reader is dispatched
for d in decisions claims refute; do [ -d "$out/work/$d" ] || { echo "work/$d must be pre-created"; exit 1; }; done
jq -e '.matched | map(.name) | index("docs-only") | not' "$out/evidence/packs.json" >/dev/null || { echo "docs-only must not match a mixed change"; exit 1; }
[ "$(st multi/two)" = RAN ]          || { echo "multi-line probe: got $(st multi/two)"; exit 1; }
{ grep -q '^one$' "$out/evidence/probes/multi/two.out" && grep -q '^two$' "$out/evidence/probes/multi/two.out"; } || { echo "multi-line probe must run both lines"; exit 1; }
jq -e '[.probes[]|select(.name|startswith("multi/"))]|length == 1' "$m" >/dev/null || { echo "block scalar must be one probe, not one per line"; exit 1; }
jq -e '.matched | map(.name) | index("bare")' "$out/evidence/packs.json" >/dev/null || { echo "bare pack should match"; exit 1; }
[ "$(st slow/hang)" = UNAVAILABLE ] || { echo "slow/hang: a pack timeout must kill the probe, got $(st slow/hang)"; exit 1; }
jq -e '.probes[] | select(.name=="slow/hang") | .reason | startswith("timeout: killed after 1s")' "$m" >/dev/null || { echo "slow/hang: reason must say timeout"; exit 1; }
[ "$(st slow/next)" = RAN ] || { echo "slow/next: the probe after a timeout must still run, got $(st slow/next)"; exit 1; }
# packs run concurrently: two independent 2s probes overlap in time
ts() { jq -r --arg n "$1" --arg k "$2" '.probes[] | select(.name==$n) | .[$k]' "$m"; }
[ "$(st par1/wait)" = RAN ] && [ "$(st par2/wait)" = RAN ] || { echo "par probes: $(st par1/wait) $(st par2/wait)"; exit 1; }
[[ "$(ts par2/wait started)" < "$(ts par1/wait ended)" ]] || { echo "independent packs must run concurrently: par1 ended $(ts par1/wait ended), par2 started $(ts par2/wait started)"; exit 1; }
# ...and still land in the manifest in declaration order (packs.json order, then each pack's probe order), none lost
want_order="$(jq -r '.matched[] | .name as $p | (.probes // {}) | keys_unsorted[] | "\($p)/\(.)"' "$out/evidence/packs.json")"
got_order="$(jq -r '.probes[].name | select(startswith("core/") | not)' "$m")"
[ "$got_order" = "$want_order" ] || { echo "pack probes out of declaration order or lost: want [$want_order] got [$got_order]"; exit 1; }
# the manifest hash must be stable across runs of the same target
out2="$tmp/run2"
HUD_ROOT="$hud" PATH="$bin" bash "$HERE/../scripts/review-evidence.sh" --path "$repo" --base main --head feature --out "$out2" 2>/dev/null
cmp -s "$out/evidence/manifest.sha256" "$out2/evidence/manifest.sha256" || { echo "manifest.sha256 differs across identical runs: $(cat "$out/evidence/manifest.sha256") vs $(cat "$out2/evidence/manifest.sha256")"; exit 1; }
# --core-only: the recheck shape. Core probes and git facts, no owners, no packs.
outc="$tmp/core"
HUD_ROOT="$hud" PATH="$bin" bash "$HERE/../scripts/review-evidence.sh" --path "$repo" --base main --head feature --core-only --out "$outc" 2>/dev/null
mc="$outc/evidence/manifest.json"
jq -e '[.probes[].name] | any(startswith("core/diff")) and (any(startswith("go-graph/")) | not) and (any(. == "core/owners") | not)' "$mc" >/dev/null || { echo "core-only must run core probes and skip owners and packs: $(jq -c '[.probes[].name]' "$mc")"; exit 1; }
[ -f "$outc/evidence/target.json" ] && [ -f "$outc/evidence/manifest.sha256" ] && [ ! -f "$outc/evidence/packs.json" ] || { echo "core-only layout"; exit 1; }
# an UNAVAILABLE probe carries the reason a reader needs, not just the status
reason() { jq -r --arg n "$1" '.probes[] | select(.name==$n) | .reason' "$m"; }
[[ "$(reason core/pr-context)" == *"no PR in path mode"* ]]  || { echo "pr-context reason: got '$(reason core/pr-context)'"; exit 1; }
[[ "$(reason go-graph/build)" == *"missing binary: go"* ]]  || { echo "go-graph/build reason: got '$(reason go-graph/build)'"; exit 1; }
# packs.json records which glob hit which file
jq -e '.matched[] | select(.name=="go-graph") | .by[0] | (.glob|length>0) and (.file|length>0)' "$out/evidence/packs.json" >/dev/null || { echo "go-graph .by[0] must carry glob and file"; exit 1; }
# manifest.sha256 is recomputable from the manifest minus timestamps
want="$(jq -S 'del(.probes[].started, .probes[].ended)' "$m" | { command -v sha256sum >/dev/null && sha256sum || shasum -a 256; } | cut -d' ' -f1)"
[ "$(cat "$out/evidence/manifest.sha256")" = "$want" ] || { echo "manifest.sha256 does not match a recompute"; exit 1; }
# every probe has exactly one status from the allowed set
jq -e '[.probes[].status] | all(. == "RAN" or . == "FAILED" or . == "UNAVAILABLE")' "$m" >/dev/null || { echo "bad status"; exit 1; }
# replay line present
grep -q 'review-evidence.sh --path' "$out/evidence/replay.txt"     || { echo "replay"; exit 1; }

# relative --out and --path . from inside the repo must still record absolute
# paths; a relative WORKTREE would make pack probes RAN with empty output
cd "$repo"
PATH="$bin" bash "$HERE/../scripts/review-evidence.sh" --path . --base main --head feature --out rel/run 2>/dev/null
jq -e '(.repo_dir|startswith("/")) and (.worktree|startswith("/"))' "$repo/rel/run/evidence/target.json" >/dev/null || { echo "relative args must resolve to absolute paths: $(jq -c . "$repo/rel/run/evidence/target.json")"; exit 1; }
[ "$(jq -r '.probes[]|select(.name=="go-graph/build")|.status' "$repo/rel/run/evidence/manifest.json")" = UNAVAILABLE ] || { echo "relative run: go-graph/build must be UNAVAILABLE"; exit 1; }

# The installed skill is a symlink (~/.claude/skills/review -> <repo>/skills/review).
# Run through such a link: the script must still locate <repo>/scripts/pr-context.sh,
# so the path-mode reason is "no PR", never "not found" / "No such file".
skill="$(cd -P "$HERE/.." && pwd -P)"
link="$tmp/installed/skills"; mkdir -p "$link"; ln -s "$skill" "$link/review"
out3="$tmp/run3"
HUD_ROOT="$hud" PATH="$bin" bash "$link/review/scripts/review-evidence.sh" --path "$repo" --base main --head feature --out "$out3" 2>/dev/null
m3="$out3/evidence/manifest.json"
r3="$(jq -r '.probes[] | select(.name=="core/pr-context") | .reason' "$m3")"
[[ "$r3" == *"no PR in path mode"* ]] || { echo "symlinked install: pr-context reason must be 'no PR in path mode', got '$r3'"; exit 1; }
[[ "$r3" != *"not found"* && "$r3" != *"No such file"* ]] || { echo "symlinked install: pr-context.sh was not located: '$r3'"; exit 1; }
grep -q 'review-evidence.sh --path' "$out3/evidence/replay.txt" || { echo "symlinked install: replay line missing"; exit 1; }
c3="$(jq -r '.probes[] | select(.name=="core/pr-context") | .cmd' "$m3")"
[ -n "$c3" ] || { echo "symlinked install: pr-context cmd must be recorded"; exit 1; }
[[ "$c3" != *"$tmp"* ]] || { echo "symlinked install: recorded cmd must not name the install or run dir: '$c3'"; exit 1; }
cmp -s "$out/evidence/manifest.sha256" "$out3/evidence/manifest.sha256" || { echo "manifest.sha256 must not depend on the install path"; exit 1; }

# A re-review scopes the packs to the files the PR changed since the earlier
# head: git/files keeps the whole PR, git/pack-files only the delta, and a
# pack that matches only untouched files is not run again.
since="$(git -C "$repo" rev-parse feature)"
( cd "$repo" && echo zz2 >> zz.md && git commit -qam "docs only" )
out4="$tmp/run4"
HUD_ROOT="$hud" PATH="$bin" bash "$HERE/../scripts/review-evidence.sh" --path "$repo" --base main --head feature --since "$since" --out "$out4" >/dev/null 2>&1
grep -qx 'mod/a/a.go' "$out4/evidence/git/files" || { echo "re-review: git/files must keep the whole PR"; exit 1; }
[ "$(cat "$out4/evidence/git/pack-files")" = 'zz.md' ] || { echo "re-review: git/pack-files want only zz.md, got: $(cat "$out4/evidence/git/pack-files")"; exit 1; }
jq -e '.matched | map(.name) | (index("go-graph") == null and index("bare") == null and index("multi") != null)' "$out4/evidence/packs.json" >/dev/null || { echo "re-review: packs must match the delta only, got $(jq -c '.matched|map(.name)' "$out4/evidence/packs.json")"; exit 1; }
[ ! -s "$out4/evidence/git/pack-modules" ] || { echo "re-review: no module holds the delta, pack-modules must be empty, got: $(cat "$out4/evidence/git/pack-modules")"; exit 1; }
[ "$(cat "$out/evidence/git/pack-modules")" = 'mod/a' ] || { echo "first review: pack-modules want mod/a"; exit 1; }
# a first review (no --since) runs packs over the whole PR
[ "$(cat "$out/evidence/git/pack-files")" = "$(cat "$out/evidence/git/files")" ] || { echo "first review: git/pack-files must equal git/files"; exit 1; }
# history rewritten (not an ancestor): no reliable delta, so the whole PR
( cd "$repo" && git commit -q --amend -m "docs only, amended" )
out5="$tmp/run5"
old="$(git -C "$repo" rev-parse HEAD@{1})"
HUD_ROOT="$hud" PATH="$bin" bash "$HERE/../scripts/review-evidence.sh" --path "$repo" --base main --head feature --since "$old" --out "$out5" >/dev/null 2>&1
[ "$(cat "$out5/evidence/git/pack-files")" = "$(cat "$out5/evidence/git/files")" ] || { echo "rewritten history: git/pack-files must fall back to the whole PR"; exit 1; }
# since-last-review says itself whether it cut its output: the ancestor
# branch is never cut, the range-diff only past its limit.
jq -e '.truncated == false and .limit == 3000' "$out4/evidence/probes/core/since-last-review.meta.json" >/dev/null || { echo "ancestor delta: meta want truncated false, got $(cat "$out4/evidence/probes/core/since-last-review.meta.json" 2>&1)"; exit 1; }
jq -e '.truncated == false and (.lines | type) == "number"' "$out5/evidence/probes/core/since-last-review.meta.json" >/dev/null || { echo "short range-diff: meta want truncated false with a line count, got $(cat "$out5/evidence/probes/core/since-last-review.meta.json" 2>&1)"; exit 1; }
jq -e '.probes[] | select(.name=="core/since-last-review") | .cmd | contains("meta.json") | not' "$out5/evidence/manifest.json" >/dev/null || { echo "the meta path must not reach the recorded cmd"; exit 1; }
# One line in ten changed: close enough that range-diff pairs the two
# commits, far enough that their interdiff runs past the limit.
( cd "$repo" && seq 1 4000 > big.txt && git add big.txt && git commit -qm "big" )
old7="$(git -C "$repo" rev-parse HEAD)"
( cd "$repo" && seq 1 4000 | awk 'NR%10==0{print $0"x";next}1' > big.txt && git commit -q --amend -am "big, amended" )
out7="$tmp/run7"
HUD_ROOT="$hud" PATH="$bin" bash "$HERE/../scripts/review-evidence.sh" --path "$repo" --base main --head feature --since "$old7" --out "$out7" >/dev/null 2>&1
jq -e '.truncated == true and .lines > 3000' "$out7/evidence/probes/core/since-last-review.meta.json" >/dev/null || { echo "long range-diff: meta want truncated true, got $(cat "$out7/evidence/probes/core/since-last-review.meta.json" 2>&1)"; exit 1; }
[ "$(wc -l < "$out7/evidence/probes/core/since-last-review.out" | tr -d ' ')" -le 3001 ] || { echo "long range-diff: output must stay cut at the limit"; exit 1; }
bash "$HERE/../scripts/review-evidence.sh" --cleanup "$out7" 2>/dev/null

# --cleanup on a path-mode run must leave the user's repo alone
bash "$HERE/../scripts/review-evidence.sh" --cleanup "$out" 2>/dev/null
[ -d "$repo/.git" ] && [ -f "$repo/mod/a/a.go" ] || { echo "cleanup in path mode must not touch the repo dir"; exit 1; }

# Load order: skill, then the repo's file at BASE, then $HUD_ROOT's. A pack the
# repo and the reviewer both name is the reviewer's: the personal file is the
# site override. A repo pack nobody overrides still comes from the repo file.
repo6="$tmp/repo6"; mkdir -p "$repo6/.claude"
(
    cd "$repo6"
    git init -q -b main; git config user.email t@t; git config user.name t; git config commit.gpgsign false
    cat > .claude/review-packs.yaml <<'YAML'
packs:
  shared:
    question: "from the repo"
    match: ["**/*.txt"]
    probes:
      who: 'echo repo'
  repo-only:
    question: "only the repo names this one"
    match: ["**/*.txt"]
YAML
    echo a > a.txt; git add -A; git commit -qm base
    git checkout -qb feature; echo b >> a.txt; git commit -qam change
)
hud6="$tmp/hud6"; mkdir -p "$hud6"
cat > "$hud6/review-packs.yaml" <<'YAML'
packs:
  shared:
    question: "from the reviewer"
    match: ["**/*.txt"]
    probes:
      who: 'echo hud'
YAML
out6="$tmp/run6"
HUD_ROOT="$hud6" PATH="$bin" bash "$HERE/../scripts/review-evidence.sh" --path "$repo6" --base main --head feature --out "$out6" >/dev/null 2>&1
jq -e --arg f "$hud6/review-packs.yaml" '.matched[] | select(.name=="shared") | .source == $f and .question == "from the reviewer"' "$out6/evidence/packs.json" >/dev/null \
    || { echo "a same-named pack must come from \$HUD_ROOT, got $(jq -c '.matched[] | select(.name=="shared") | {source, question}' "$out6/evidence/packs.json")"; exit 1; }
jq -e '.matched[] | select(.name=="repo-only") | .source | endswith("repo-review-packs.yaml")' "$out6/evidence/packs.json" >/dev/null \
    || { echo "a pack only the repo names must come from the repo file"; exit 1; }
grep -qx 'hud' "$out6/evidence/probes/shared/who.out" || { echo "the reviewer's probe must be the one that ran, got: $(cat "$out6/evidence/probes/shared/who.out" 2>/dev/null)"; exit 1; }
