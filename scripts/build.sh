#!/usr/bin/env bash
# build.sh — lint frontmatter and regenerate README.md tables from filesystem.
#
# Subcommands:
#   lint     Validate frontmatter of every agent + skill against Anthropic +
#            Gemini specs (no unknown fields, valid color/model values, etc).
#   readme   Regenerate the auto-managed sections of README.md from filesystem:
#            the agent and skill tables, and the sentence that counts them.
#   all      lint + readme (default)
#
# Exit non-zero on lint failure. Used by pre-commit.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
AGENTS_DIR="$REPO_ROOT/agents"
SKILLS_DIR="$REPO_ROOT/skills"
README="$REPO_ROOT/README.md"

yq --version 2>/dev/null | grep -q mikefarah \
    || { echo "build.sh needs yq (mikefarah/yq v4) to read front matter" >&2; exit 1; }

# --- Spec ---------------------------------------------------------------
# Anthropic Claude Code subagent frontmatter spec:
#   https://code.claude.com/docs/en/sub-agents#supported-frontmatter-fields
AGENT_ALLOWED_FIELDS="name description tools disallowedTools model effort color prompt permissionMode mcpServers hooks maxTurns skills initialPrompt memory background isolation"
AGENT_REQUIRED_FIELDS="name description"
AGENT_VALID_COLORS="red blue green yellow purple orange pink cyan magenta"   # magenta seen in repo, tolerate
AGENT_VALID_MODELS_PREFIX="sonnet opus haiku inherit claude-"

# Anthropic Claude Code skill frontmatter spec:
#   https://code.claude.com/docs/en/skills#frontmatter-reference
# Gemini CLI: rejects fields outside the spec — we lint to the strict union.
SKILL_ALLOWED_FIELDS="name description when_to_use argument-hint arguments disable-model-invocation user-invocable allowed-tools disallowed-tools model effort context agent hooks paths shell"
SKILL_REQUIRED_FIELDS="description"   # name optional (directory name used if missing)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

extract_frontmatter() {
    awk '/^---$/{if(++c==2) exit; next} c==1' "$1"
}

# Front matter is read through yq (mikefarah v4). A document yq cannot parse
# reads as having no fields; lint_one reports it as invalid YAML.
field_value() {
    # field_value <file> <key>  -> value as a single line (newlines → spaces).
    # Block scalars (`>` folded, `|` literal) arrive unfolded from yq and are
    # flattened here; a list is joined with ", ".
    local file="$1" key="$2"
    extract_frontmatter "$file" \
        | K="$key" yq '.[strenv(K)] | select(. != null) | with(select(tag == "!!seq"); . = join(", "))' - 2>/dev/null \
        | tr -s '[:space:]' ' ' | sed 's/^ //; s/ $//' || true
}

field_keys() {
    extract_frontmatter "$1" | yq 'keys | .[]' - 2>/dev/null || true
}

# ---------------------------------------------------------------------------
# Lint
# ---------------------------------------------------------------------------

lint_one() {
    local file="$1" kind="$2"
    local allowed required name errors=0
    case "$kind" in
        agent) allowed="$AGENT_ALLOWED_FIELDS"; required="$AGENT_REQUIRED_FIELDS" ;;
        skill) allowed="$SKILL_ALLOWED_FIELDS"; required="$SKILL_REQUIRED_FIELDS" ;;
    esac
    name="$(basename "$file")"

    local fm
    fm="$(extract_frontmatter "$file")"
    if [ -z "$fm" ]; then
        echo "  ❌ $file: no frontmatter"
        return 1
    fi

    # YAML syntax
    if ! printf '%s\n' "$fm" | yq '.' - >/dev/null 2>&1; then
        echo "  ❌ $file: invalid YAML"
        return 1
    fi

    # Required fields
    for f in $required; do
        if ! field_keys "$file" | grep -qx "$f"; then
            echo "  ❌ $file: missing required field '$f'"
            errors=$((errors+1))
        fi
    done

    # Unknown fields (Gemini rejects these)
    while IFS= read -r key; do
        local ok=0
        for a in $allowed; do
            [ "$key" = "$a" ] && { ok=1; break; }
        done
        if [ $ok -eq 0 ]; then
            echo "  ❌ $file: unknown frontmatter field '$key' (not in $kind spec)"
            errors=$((errors+1))
        fi
    done < <(field_keys "$file")

    # Agent-specific value checks
    if [ "$kind" = "agent" ]; then
        local color model
        color="$(field_value "$file" color)"
        model="$(field_value "$file" model)"
        if [ -n "$color" ]; then
            local ok=0
            for c in $AGENT_VALID_COLORS; do [ "$color" = "$c" ] && { ok=1; break; }; done
            if [ $ok -eq 0 ]; then
                echo "  ❌ $file: invalid color '$color' (allowed: $AGENT_VALID_COLORS)"
                errors=$((errors+1))
            fi
        fi
        if [ -n "$model" ]; then
            local ok=0
            for p in $AGENT_VALID_MODELS_PREFIX; do
                case "$model" in "$p"*) ok=1; break ;; esac
            done
            if [ $ok -eq 0 ]; then
                echo "  ❌ $file: invalid model '$model'"
                errors=$((errors+1))
            fi
        fi
    fi

    # Agent MCP-dependency check: if the body invokes a known MCP server's
    # tools (rsry_*, mache_*, or the fully-qualified mcp__server__tool form)
    # but never documents the dependency, frontmatter drifts silently from
    # what the agent actually needs at runtime. Require a "MCP dependency:"
    # line as the documented, greppable declaration (see CLAUDE.md "Creating
    # new agents"). Scoped to known MCP server prefixes, not generic
    # snake_case calls, so worked-example code (e.g. a retired backend's
    # client.record_x() calls) doesn't false-positive.
    if [ "$kind" = "agent" ]; then
        if grep -qE '\b(rsry|mache)_[a-z_]+\(|mcp__[a-zA-Z0-9_]+__[a-zA-Z0-9_]+' "$file" \
            && ! grep -q 'MCP dependency:' "$file"; then
            echo "  ❌ $file: calls a known MCP server's tool but has no 'MCP dependency:' line"
            errors=$((errors+1))
        fi
    fi

    [ $errors -eq 0 ] || return 1
    return 0
}

lint_all() {
    local total=0 failed=0
    echo "Linting agents..."
    for f in "$AGENTS_DIR"/*.md; do
        [ -f "$f" ] || continue
        [ "$(basename "$f")" = "TODO.md" ] && continue
        total=$((total+1))
        if ! lint_one "$f" agent; then
            failed=$((failed+1))
        fi
    done
    echo "Linting skills..."
    for f in "$SKILLS_DIR"/*/SKILL.md; do
        [ -f "$f" ] || continue
        total=$((total+1))
        if ! lint_one "$f" skill; then
            failed=$((failed+1))
        fi
    done
    if [ $failed -gt 0 ]; then
        echo ""
        echo "❌ $failed/$total file(s) failed lint"
        return 1
    fi
    echo "✅ All $total file(s) passed lint"
}

# ---------------------------------------------------------------------------
# README generation
# ---------------------------------------------------------------------------

# Extract the first sentence of a description (best-effort, strips quotes
# and stops at first " <example>" or ". " boundary).
first_sentence() {
    local v="$1"
    v="${v#\"}"; v="${v%\"}"
    v="${v%%<example>*}"
    v="${v%%Examples:*}"
    v="${v%% Examples:*}"
    # Cut at first ". " (sentence boundary)
    case "$v" in
        *". "*) v="${v%%. *}." ;;
    esac
    # Squash whitespace
    v="$(printf '%s' "$v" | tr -s '[:space:]' ' ')"
    printf '%s' "${v# }"
}

gen_agents_table() {
    echo "| Agent | Model | Color | Purpose |"
    echo "|-------|-------|-------|---------|"
    for f in "$AGENTS_DIR"/*.md; do
        [ -f "$f" ] || continue
        [ "$(basename "$f")" = "TODO.md" ] && continue
        local name model color desc
        name="$(field_value "$f" name)"
        [ -z "$name" ] && continue
        model="$(field_value "$f" model)"
        color="$(field_value "$f" color)"
        desc="$(field_value "$f" description)"
        local purpose
        purpose="$(first_sentence "$desc")"
        # Escape pipes
        purpose="${purpose//|/\\|}"
        printf "| [\`%s\`](agents/%s) | %s | %s | %s |\n" \
            "$name" "$(basename "$f")" "${model:-inherit}" "${color:-—}" "$purpose"
    done
}

gen_skills_table() {
    echo "| Skill | Tool grant | Purpose |"
    echo "|-------|------------|---------|"
    for f in "$SKILLS_DIR"/*/SKILL.md; do
        [ -f "$f" ] || continue
        local name tools desc dir
        dir="$(basename "$(dirname "$f")")"
        name="$(field_value "$f" name)"
        [ -z "$name" ] && name="$dir"
        tools="$(field_value "$f" allowed-tools)"
        desc="$(field_value "$f" description)"
        local purpose tool_scope
        purpose="$(first_sentence "$desc")"
        purpose="${purpose//|/\\|}"
        # allowed-tools GRANTS unprompted use of the listed tools for the
        # invoking turn — it does not restrict anything (every tool stays
        # callable). "scoped"/"inherits all" read as the opposite of that.
        if [ -z "$tools" ]; then
            tool_scope="prompts"
        else
            tool_scope="pre-approved"
        fi
        printf "| [\`%s\`](skills/%s/SKILL.md) | %s | %s |\n" \
            "$name" "$dir" "$tool_scope" "$purpose"
    done
}

# Replace the content between BEGIN/END markers in README.md.
# Pass the new content via a file (awk -v can't take newlines).
replace_section() {
    local marker="$1" content_file="$2" tmp
    tmp="$(mktemp)"
    awk -v marker="$marker" -v content_file="$content_file" '
        BEGIN {
            while ((getline line < content_file) > 0) {
                content = (content == "" ? line : content "\n" line)
            }
            close(content_file)
        }
        $0 ~ "^<!-- BEGIN: " marker " -->$" { print; print content; in_section=1; next }
        $0 ~ "^<!-- END: " marker " -->$"   { in_section=0; print; next }
        !in_section { print }
    ' "$README" > "$tmp"
    mv "$tmp" "$README"
}

# How many entries the two tables hold, as the sentence the README opens its
# "Start here" section with. It was written by hand, and stayed at 65 while the
# tables grew to 71: nothing compared the two. Counted from the rows just
# generated, so it cannot disagree with the tables it describes.
gen_counts() {
    local agents="$1" skills="$2"
    printf 'There are %d entries in the tables below: %d agents and %d skills.\n' \
        "$((agents + skills))" "$agents" "$skills"
}

gen_readme() {
    if ! grep -q "<!-- BEGIN: AGENTS -->" "$README"; then
        echo "❌ README.md is missing <!-- BEGIN: AGENTS --> / <!-- END: AGENTS --> markers."
        echo "   Add them where the agent table should live, then re-run."
        return 1
    fi
    local agents_tmp skills_tmp counts_tmp n_agents n_skills
    agents_tmp="$(mktemp)"; skills_tmp="$(mktemp)"; counts_tmp="$(mktemp)"
    gen_agents_table > "$agents_tmp"
    gen_skills_table > "$skills_tmp"
    # A row is a line that opens with a linked name; the two header lines do not.
    n_agents="$(grep -c '^| \[' "$agents_tmp" || true)"
    n_skills="$(grep -c '^| \[' "$skills_tmp" || true)"
    gen_counts "$n_agents" "$n_skills" > "$counts_tmp"
    replace_section AGENTS "$agents_tmp"
    replace_section SKILLS "$skills_tmp"
    # A README without the COUNTS markers is left as it is.
    replace_section COUNTS "$counts_tmp"
    rm -f "$agents_tmp" "$skills_tmp" "$counts_tmp"
    echo "✅ Regenerated AGENTS, SKILLS and COUNTS sections of README.md"
}

# ---------------------------------------------------------------------------
# @include expansion
# ---------------------------------------------------------------------------
#
# Source files can pull shared content from `_shared/<name>.md` like so:
#
#     <!-- @include-begin _shared/foo.md -->
#     [previous content, ignored when expanding]
#     <!-- @include-end _shared/foo.md -->
#
# `build.sh expand` rewrites the content between the markers to match the
# referenced source file. `build.sh check-includes` errors instead (used by CI).
# The directive is a literal HTML comment, so untouched files still render and
# parse correctly — Claude Code and Gemini just see the expanded body.

expand_file() {
    # expand_file <path> <mode>   mode = "write" | "check"
    local file="$1" mode="$2"
    local repo_root="$REPO_ROOT"
    local tmp drift=0 awk_status=0
    tmp="$(mktemp)"
    awk -v root="$repo_root" -v mode="$mode" '
        # Read a fragment, or die. getline returns -1 for a missing or
        # unreadable path and 0 at EOF, and returning "" for the -1 case blanked
        # every consumer of a deleted fragment while the gate stayed green:
        # `expand` wrote the empty version, so each file then matched its own
        # expansion and `check-includes` had nothing to compare against. Silent
        # prose loss across six files, exit 0. Fail on the read instead.
        #
        # `first` tracks whether any line was consumed, so a fragment whose
        # first line is blank keeps that line — the old accumulator treated
        # out == "" as "nothing yet" and swallowed a leading newline
        # permanently, with no drift loop to reveal it.
        function read_file(p,    line, out, first, n) {
            out = ""
            first = 1
            while ((n = (getline line < p)) > 0) {
                out = (first ? line : out "\n" line)
                first = 0
            }
            close(p)
            if (n < 0) {
                printf("  ❌ %s: cannot read included fragment %s\n", FILENAME, p) > "/dev/stderr"
                exit 3
            }
            if (first) {
                printf("  ❌ %s: included fragment %s is empty\n", FILENAME, p) > "/dev/stderr"
                exit 3
            }
            return out
        }
        # The end marker is matched first: inside a block it is the real
        # terminator, and the fence tracker below must not reach it first.
        /^<!-- @include-end .* -->$/ {
            in_block = 0
            print
            next
        }
        # Stale content inside a block is dropped wholesale, fenced code
        # included. This rule MUST precede the fence tracker. With the tracker
        # first, a fragment carrying a ``` block had that block matched by
        # /^```/ and printed outside the skip path, so it was re-emitted after
        # the fresh replacement: `expand` stopped being idempotent and
        # `check-includes` reported drift on a file expanded seconds earlier.
        # Latent until the first fragment with a code block existed. Skipping
        # without toggling in_fence is correct — the replacement is printed,
        # never parsed, so fence state either side of the block is untouched.
        in_block { next }

        # Track fenced code blocks so directives inside examples are ignored.
        /^```/ {
            in_fence = !in_fence
            print
            next
        }
        in_fence { print; next }

        # Directive must be flush-left and the entire line:
        #   <!-- @include-begin <path> -->
        /^<!-- @include-begin .* -->$/ {
            inc = $0
            sub(/^<!-- @include-begin +/, "", inc)
            sub(/ +-->$/, "", inc)
            print
            replacement = read_file(root "/" inc)
            print replacement
            in_block = 1
            next
        }
        { print }
    ' "$file" > "$tmp" || awk_status=$?
    # A failed read must not be mistaken for drift. Without this the missing
    # fragment surfaces as "@include block out of date", which sends the reader
    # to `expand` — the command that caused the blanking.
    if [ "${awk_status:-0}" -ne 0 ]; then
        rm -f "$tmp"
        echo "  ❌ $file: include expansion aborted (see error above); file left unchanged"
        return 1
    fi

    if ! cmp -s "$file" "$tmp"; then
        drift=1
        if [ "$mode" = "write" ]; then
            mv "$tmp" "$file"
            echo "  ↻ expanded includes in $file"
        else
            echo "  ❌ $file: @include block out of date (run 'scripts/build.sh expand')"
            diff -u "$file" "$tmp" | sed 's/^/    /' | head -20
            rm -f "$tmp"
        fi
    else
        rm -f "$tmp"
    fi
    return $drift
}

run_include_pass() {
    local mode="$1" drifted=0
    # prompts/*.md too: a sub-agent sees only its prompt file, so a shared rule
    # it must follow has to be expanded there, not just in the SKILL.md.
    for f in "$AGENTS_DIR"/*.md "$SKILLS_DIR"/*/SKILL.md "$SKILLS_DIR"/*/prompts/*.md; do
        [ -f "$f" ] || continue
        grep -q '<!-- @include-begin ' "$f" 2>/dev/null || continue
        if ! expand_file "$f" "$mode"; then
            drifted=1
        fi
    done
    return $drifted
}

# ---------------------------------------------------------------------------
# README drift check (CI-friendly: does running `readme` produce changes?)
# ---------------------------------------------------------------------------

check_readme_drift() {
    local before after tmp
    before="$(sha1sum "$README" | cut -d' ' -f1)"
    gen_readme >/dev/null
    after="$(sha1sum "$README" | cut -d' ' -f1)"
    if [ "$before" != "$after" ]; then
        echo "❌ README.md is out of sync with frontmatter."
        echo "   Run 'scripts/build.sh readme' and commit the result."
        return 1
    fi
    echo "✅ README.md is in sync with frontmatter"
}

# CLAUDE.md states a one-way licence boundary: the repo is Apache-2.0 except
# hud/, which is AGPL-3.0-only. Apache code may move INTO hud/; hud/ code may
# not move out, or it ships under an Apache-2.0 notice and is mislicensed for
# everyone downstream. The property that makes that checkable is hud/ importing
# nothing above itself — which CLAUDE.md names and then admits nothing enforces.
#
# Resolve each specifier rather than grepping for "../..": hud/service/x.mjs
# importing ../lib.mjs is legal and stays inside hud/, while hud/x.mjs importing
# ../scripts/y.mjs is a violation with fewer dots.
check_hud_boundary() {
    [ -d hud ] || { echo "✅ no hud/ directory — licence boundary check skipped"; return 0; }
    local escapes
    escapes="$(python3 - <<'PY'
import os, re
root = "hud"
pat = re.compile(r'''(?:\bfrom|\bimport|\brequire\()\s*["']([^"']+)["']''')
for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = [d for d in dirnames if d != "node_modules"]
    for fn in filenames:
        if not fn.endswith((".mjs", ".js", ".cjs", ".ts", ".mts", ".tsx")):
            continue
        path = os.path.join(dirpath, fn)
        try:
            src = open(path, encoding="utf-8", errors="ignore").read()
        except OSError:
            continue
        for spec in pat.findall(src):
            if not spec.startswith("."):
                continue  # bare specifier: a Node builtin or a package, not a path out
            target = os.path.normpath(os.path.join(dirpath, spec))
            if target != root and not target.startswith(root + os.sep):
                print(f"{path}: {spec} -> {target}")
PY
)"
    if [ -n "$escapes" ]; then
        echo "❌ hud/ imports something outside hud/ — AGPL-3.0 code must not depend"
        echo "   on the Apache-2.0 tree, and this dissolves the self-containment that"
        echo "   makes a licence violation visible (see CLAUDE.md, Licensing):"
        printf '%s\n' "$escapes" | sed 's/^/     /'
        return 1
    fi
    echo "✅ hud/ is self-contained (licence boundary intact)"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

cmd="${1:-all}"
case "$cmd" in
    lint)           lint_all ;;
    readme)         gen_readme ;;
    expand)         run_include_pass write ;;
    check-includes) run_include_pass check ;;
    check)          # CI entry point: assert everything is in order.
                    lint_all \
                      && run_include_pass check \
                      && check_readme_drift \
                      && check_hud_boundary ;;
    hud-boundary)   check_hud_boundary ;;
    all)            lint_all && run_include_pass write && gen_readme ;;
    *)              echo "Usage: $0 {lint|readme|expand|check-includes|check|hud-boundary|all}"; exit 2 ;;
esac
