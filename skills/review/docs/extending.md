# Fitting /review to your team

`/review` is generic, and this repository is public. What your team knows
goes in files you own, and the skill reads them. That includes your deploy
workflow, the metrics a change has to hold, internal CLIs, your posting
conventions, and when a loop should pick a PR up. This page lists each
place you can plug in, where the file lives, and what it is trusted with.
You should not need to edit the skill, or read SKILL.md, to set any of
them.

Three places hold configuration:

| Where | Who it is for | Examples |
| --- | --- | --- |
| this repository | everyone | the generic packs, the phases, gates and scripts |
| the reviewed repository | everyone reviewing that repository | `.claude/review-packs.yaml`, `CODEOWNERS`, `AGENTS.md` / `CLAUDE.md` |
| `$HUD_ROOT` (else `~/hud`) | you alone | `review-packs.yaml`, `review-policy.md`, loop definitions |

To share how your team reviews, put the "how we handle X" parts in the
reviewed repository. Keep the "who" parts in your own `$HUD_ROOT`, such as
named people, your own overrides, and your credentials.

## The plug-in points

| To change | Put it in | Read order | Trusted with |
| --- | --- | --- | --- |
| **Evidence probes**: a named question, the paths it applies to, and the commands that answer it | `<repo>/.claude/review-packs.yaml` (team) or `$HUD_ROOT/review-packs.yaml` (you). Start from `../packs.site.example.yaml` | skill `packs.yaml`, then repo, then yours. A later file replaces a pack of the same name whole | Probes run with your credentials. So the repo file is read from your checkout at the base commit, never from the PR, and only for a PR that targets the default branch |
| **Structure providers**: changed symbols, callers and reach | a `structure-<name>` pack in either file above | as for packs | as for packs. The format is checked by `scripts/structure-check.mjs`; see [structure-providers.md](structure-providers.md) |
| **Rules a review must check** | `AGENTS.md` / `CLAUDE.md` in the reviewed repository, at any directory level | each file from the root down to every changed file, at the base commit | read as data at base. A copy the PR edits is shown as a proposal, never applied |
| **Ownership** | `CODEOWNERS` in the reviewed repository | the first of `.github/`, the root, `docs/`, at base | data, read at base |
| **Who "me" is**: whose reviews, requests and threads count as yours | `HUD_OPERATOR=<login>` in your environment, and in a loop's `act.env` | unset means the GitHub token's own login | your environment. Set it when the token is an app's rather than yours. A value that is not a login is refused |
| **Which GitHub token**: minted tokens for reads, discovery and posting instead of `gh`'s stored login | `HUD_GH_TOKEN_COMMAND`, `HUD_GH_DISCOVERY_TOKEN_COMMAND`, `HUD_GH_POST_TOKEN_COMMAND` in the loop job's environment or `act.env` | the post step marks its one POST for the posting token; everything else reads | a failed mint stops the call, never falling back to the stored login. See [hud/docs/LOOPS.md](../../../hud/docs/LOOPS.md) |
| **Model and effort per phase** | `REVIEW_MODEL_<STAGE>`, `REVIEW_EFFORT_<STAGE>`, or `REVIEW_MODELS=inherit` in your environment | `../models.json`, then the environment | your environment. An invalid value is refused |
| **Posting**: prefixes, who may be approved, gates, an optional body renderer | `$HUD_ROOT/review-policy.md` | one file, re-read at stage and send | runs as you. `render` is a command that receives the payload as JSON on stdin and prints the body |
| **Which checks gate a review** | `../data/checks.json`; `FRESHNESS_REVIEW_GATED` overrides the regex | shipped, then the environment | shipped data or your environment |
| **Budgets**: probe timeout and parallelism, stale and head checks | `REVIEW_PROBE_TIMEOUT`, `REVIEW_PACK_JOBS`, `REVIEW_STALE_MINUTES`, `REVIEW_HEAD_CHECK` | a pack's `timeout`, then the environment, then the default | your environment |
| **Worktrees**: where, and how many per repository | `REVIEW_WORKTREE_ROOT`, `REVIEW_WORKTREE_POOL` | the environment, then the default | your environment. Worktrees hold no review data |
| **Project context** for the explanation | the project's `CONTEXT.md` in your HUD | see SKILL.md, *Run directory* | read as evidence, never as a conclusion |
| **When reviews run by themselves**: which PRs, how often, a daily budget | a loop definition, `$HUD_ROOT/loops/<name>.json`; its `act.env` sets the variables above for that loop | one file per loop | your HUD. See [hud/docs/LOOPS.md](../../../hud/docs/LOOPS.md) and, for which jobs run on a machine, [hud/docs/JOBS.md](../../../hud/docs/JOBS.md) |

**Gate the repository's pack file.** Reading it at base keeps a PR from
injecting probes. But anyone who can merge a change to
`.claude/review-packs.yaml` decides what every reviewer's machine runs, with
that reviewer's credentials. Require an owner's review for it, through
`CODEOWNERS` or a branch rule, as you would for CI workflows.

A loop definition and a policy file can each be kept in your team's
repository and copied or linked into `$HUD_ROOT`. The skill reads them only
from `$HUD_ROOT`.

## Not plug-in points yet

These are fixed in this repository today. Changing one is a change here, so
propose it as a generic mechanism rather than as one team's case.

- **Posting policy has no repository layer.** A team cannot ship shared
  posting conventions in its repository. Each reviewer keeps a
  `review-policy.md`.
- **Phase prompts** (`../prompts/`) and the **dimension taxonomy**
  (`../scripts/taxonomy.mjs`) have no override. The gates check against
  their closed sets.
- **Phase order** is the procedure in SKILL.md. The engine
  ([engine.md](engine.md)) holds it as data, but only the experimental
  adapter runs it.

When your team needs something this page cannot express, the fix is a new
plug-in point here that any team could use. Your team's case still lives in
your files. [stage0.md](stage0.md) has the detailed trust and ordering notes
for each point.
