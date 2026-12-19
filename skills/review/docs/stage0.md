# Review sequencing: stage 0 record

Stage 0 only, based on `5036028`. The operator authorized file-based tracking
instead of beads because `rsry` is unavailable here. This file records the work,
questions and follow-ups; no bead IDs have been fabricated.

## Delivered

| Work | Result |
| --- | --- |
| CI | `review.yml` runs `bash skills/review/test/run.sh` for review/scripts/shared changes and changes to itself; checkout/setup-node pinned to the same SHAs as HUD CI. `hud.yml` also watches `skills/review/data/checks.json` for PRs and main pushes. |
| Golden specification | 29 standalone transcripts under `test/fixtures/sequences/`, derived from SKILL.md, with sources, commands, actions, budgets and explicit unresolved operations. Read that directory's README before reviewing them. |
| Replay harness | `test/harness/fake-agent.mjs`, `fake-evidence.mjs` and a synthetic default cassette derived from `fixtures/good`. Black-box tests replay existing scripts through check/finish/focus and verify a missing decision makes the gate fail. |
| Extension inventory | Table below, also included in the PR. |
| Tracking | This record and the PR; the user reviews the sequences before stage 1. No merge. |

No production script, prompt, SKILL.md, shared include, agent definition, HUD
file or license changed. There is no sequencing engine or driver. No private
HUD tree was accessed. Existing fixtures remain untouched. The JSON transcripts
are a proposed specification for review, not a claim that today's procedure can
already be driven without an orchestrator.

## Review decisions before merge

The default transcript's gate-repairs annotation is corrected: all gates pass
on that path. The fast-only non-postable annotation remains in `fast.json`.
This is a documentation correction; commands, outcomes and budgets are unchanged.

The operator's review settles these stage-1 rules. They take precedence over the
original questions below; question IDs remain stable so trace references survive.

- **Q06, Q14 — script behavior is the spec when prose disagrees.** Preserve
  `state.mjs output refute` filtering/raw archival and `prior-context.gather()`
  thread selection. Correct the conflicting prose in a later implementation PR.
- **Q05, Q07 — judgment is dispatched.** Conflict resolution and gate repair
  each need their own prompt. Persistence of resolutions, repair attempt counting
  and re-rendering still need explicit contracts in the stage-1 design note.
- **Q17 — charge budgets from dispatch, except explain.** Explain retains its
  existing first-wait clock so the sidecar does not time out earlier than today.
  Per-call waits remain capped at 540 seconds; the whole-phase budgets and retry
  counts in the transcripts do not change.
- **Q01, Q04, Q09, Q23 — carry to the design note.** Invocation/context ties,
  reader grouping and the missing design source remain open. Record `full` →
  `default` as the proposed loop mapping, not a confirmed parser contract; bare
  `fast` and `HUD_REVIEW_MODE` still need explicit treatment. No missing design
  document has been supplied or reconstructed.
- Other resume/retry questions belong in the stage-1 design note and do not
  block this stage-0 merge. This review does not authorize starting stage 1.

Source inspection confirms the mechanisms behind three bug follow-ups (not new
black-box reproductions, and not fixes in this PR):

| Question | Evidence in the current pipeline | Follow-up acceptance condition |
| --- | --- | --- |
| Q05 | `merge-decisions.mjs` rebuilds each Decision cell and candidates from reader files. Phase 4 re-runs it after Phase 3's manual conflict edit. | Add a black-box regression proving a resolved conflict and its candidate selection survive the later merge; define the dispatched resolution's durable output. |
| Q11 | Pending `state.mjs init` records no viewer; `prior-context.mjs planPrior()` falls back to full when `state.viewer` is missing. The documented re-review calls plan before evidence-time init records the viewer. | Add a black-box re-review regression proving planning knows the operator before choosing full versus prior-only. |
| Q22 | `state.mjs` archives note-adjacent explain output but deletes only run members; `await.mjs` tests existence. An old explain file can therefore satisfy a new run's wait. | Add a black-box regression proving an earlier run's explain output cannot satisfy a new run's join, while preserving legitimate resume and explain's first-wait clock. |

Validation for this documentation-only follow-up uses the existing sequence
contract tests; no production or harness implementation changes are involved.

## Test-first evidence

- `node --test skills/review/test/harness.test.mjs`: run before adding the
  harness/cassette, **7 failed, 1 passed** (the invalid-cassette negative case
  also rejects a missing command). After implementation: **8 passed**.
- `node --test skills/review/test/stage0-contract.test.mjs`: run before adding
  sequences/workflow, **5 failed**. After implementation: **5 passed**. A sixth
  test subsequently exposed a multi-PR argv error (**5 passed, 1 failed**);
  corrected golden data: **6 passed**.
- The full suite command is `bash skills/review/test/run.sh`. The first local
  attempts exposed environment prerequisites: `/tmp` is unavailable here, `yq`
  was absent, and `/usr/bin/go` was not the Go compiler. A workspace TMPDIR,
  scratch-installed mikefarah/yq 4.44.3 and Go 1.24.0 resolved those. Go uses a
  scratch GOCACHE, `GOTOOLCHAIN=local`, `GOPROXY=off`, `GOSUMDB=off`. No repository
  test was weakened to accommodate the environment.
- Final `bash skills/review/test/run.sh`: exit 0; **693 Node tests passed**,
  all shell test scripts exited 0 (the existing optional mache check reports
  its unavailable-tool skip). `scripts/build.sh check`: exit 0, 71 definitions
  linted, includes/README in sync, license boundary intact. `git diff --check`:
  clean. CI results are reported separately in the PR/completion report. No
  include expansion was needed: no SKILL.md or `_shared/` file changed.

The new replay test has an allowlisted environment, temporary HOME/HUD_ROOT, and
a fake `gh` that answers only the exact synthetic head query. It invokes every
new CLI as a subprocess and imports no implementation internals. There are no
network/model calls or sleeps in the new tests. The default replay checks the
ledger, triage, blocking, manifest, outputs, refute, taxonomy and verdict gates,
then asserts **every recorded gate is ok**. It records `rendered` with verdict
`REQUEST_CHANGES`, not a posted result. Other shapes are specification files,
not claimed end-to-end engine tests.

## Extension inventory

Paths are repository-relative unless explicitly rooted at HUD_ROOT or a reviewed
repository. A documented/prose extension is distinguished from an implemented
loader; none is being newly enabled here.

| Existing extension point | What it extends | Files / read order and replacement | Trust rule today |
| --- | --- | --- | --- |
| Probe packs | Named questions, match globs, needs, timeout, probe commands | `skills/review/packs.yaml` → reviewed repo `.claude/review-packs.yaml` → `$HUD_ROOT/review-packs.yaml` (else `~/hud`). `review-evidence.sh` supplies the list; `packs-match.mjs` replaces a same-named pack whole, retaining insertion order. `packs.site.example.yaml` is an example, not loaded. | Repo file comes from the trusted clone at BASE, never the PR worktree, and for PRs only when the target is the known default branch. Path mode uses the operator-selected base. Skill/operator files are trusted local configuration. Commands run with reviewer credentials. |
| Structural providers | Changed symbols, callers/callees and cross-module reach (`review-structure/1`) | Ordinary `structure-*` packs in the same three layers; same whole-pack replacement. Shipped provider is `structure-gopls`; outputs under `probes/structure-*/paths.out`; `structure-check.mjs` validates the format. | Inherits pack trust. Provider ordering is disputed: docs promise generic before site, current evidence script runs packs concurrently (Q21). No dependency loader exists. |
| Invariant skills | Domain-specific checks on reader rows / extra deep readers | SKILL.md Phase 3: match available skill descriptions to touched paths; use `owners.json`/`packs.json` for deep matches. Default appends `Invariants: apply the <skill> skill to these rows`; deep adds readers. No file-layer/priority/duplicate algorithm is specified. | Installed skills are the prompt source; repo evidence is matching data. No implemented repo-supplied skill loader or pack-style trust enforcement for discovery is specified (Q04). |
| Deep dimensions / taxonomy | Dimension readers and triage coverage vocabulary | `skills/pr-review/DIMENSIONS.md` lists eight dimensions in order; `skills/review/scripts/taxonomy.mjs` pins accepted dimensions, sweep results and shapes for gates. No layered override. | Shipped definitions; changing prose alone does not extend the gate's closed sets. |
| Per-stage model/effort | Dispatch model and effort | `skills/review/models.json` defaults → `REVIEW_MODELS=inherit` clears both → `REVIEW_MODEL_<STAGE>` / `REVIEW_EFFORT_<STAGE>` override each independently. `stage-models.mjs` resolves; `state.mjs init` records. | Operator environment, not PR content. Invalid values are refused; null means inherit. Orchestrator model remains in `agents/pr-reviewer.md`. |
| Posting policy and render hook | Public prose, posting restrictions, approval gate and optional body rendering | One `$HUD_ROOT/review-policy.md` (else `~/hud/review-policy.md`); `post.mjs parsePolicy`, stage and send re-read it. No repo layer. `render` is a shell command receiving payload JSON on stdin and returning body text; inline comments/event/gates remain script-owned. | Trusted operator file; hook executes as reviewer. Failed rendering falls back to plain body and is recorded; final public body/settlement/person checks still apply. Posting is out of stage 0/1 scope. |
| Prompt templates / shared includes | Phase instructions and reusable prompt rules | `skills/review/prompts/*.md`, with `_shared/*.md` expanded into marked include blocks by `scripts/build.sh`; expansion follows each block's explicit source. No runtime layered prompt lookup. Phase prompts also invoke installed `finding-triage` / `explain-work` skills. | Shipped/installed instructions, not PR text. Proposed repo/operator prompt layers are future work, not an existing feature. |
| Repository rule files | Mandatory rule questions and rule gate evidence | Root-to-changed-file ancestor `AGENTS.md` and `CLAUDE.md`, gathered by `rule-files.mjs` at BASE; manifest sorted by path. Edited/added HEAD copies go separately under `rules/head/`, flagged in `rules.json`. No script-level override of one rule file by another. | BASE copies from trusted clone apply; HEAD copies are proposals, never replacement instructions. Unlike executable packs, these data reads have no default-branch-only condition. |
| CODEOWNERS | Ownership evidence, job-level questions, invariant matching input | First existing at BASE: `.github/CODEOWNERS` → `CODEOWNERS` → `docs/CODEOWNERS`; `codeowners.mjs` produces `owners.json`. | Trusted clone at BASE, never PR worktree. Data rather than executable extension; no pack-style branch condition. |
| Project context and operator questions | Situated explanation and mandatory operator ledger rows | Project `CONTEXT.md` chosen by Run directory precedence; arguments plus `--ask-file` retained verbatim, then `operator.mjs` partitions by PR. Context goes to explain/teach; operator text only to questions. | Local/operator input is not passed directly to readers. Context claims are evidence, not conclusions. Project ties/path parsing remain prose-only (Q01). |
| Rule waivers | Operator exception to rules gate | `<run>/waivers.json`, array of rule path/reason records, read by `check.mjs`. No layering. | Only the operator may waive. Do not synthesize a waiver as a gate repair. Known gate-recording defect is tracked below. |
| Execution/check configuration | Probe budgets/concurrency, service commands, stale/head checks, review-gated-check classification | Pack `timeout` → `REVIEW_PROBE_TIMEOUT` → 300s; `REVIEW_PACK_JOBS` defaults 4. Site pack env (e.g. `REVIEW_LIVE_CMD`, workflow/query vars). `REVIEW_STALE_MINUTES` defaults 20, `REVIEW_HEAD_CHECK=0` opts out. `data/checks.json` supplies check/bot rules; `FRESHNESS_REVIEW_GATED` overrides the review-gated regex. | Operator environment or trusted shipped data. Not repo-provided commands outside the pack trust rule. HUD's reader of checks.json has its own pinned test; this PR adds its workflow trigger only. |

The intended future definition loader should accept an ordered file list and
replace named units whole; only the skill's file should load in stages 1–3.
Nothing here imports or copies HUD code across the license boundary.

## Questions for stage 1

These are the original questions; the review decisions above settle the stated
parts. Remaining scenario annotations expose open details rather than
quietly selecting a new behavior. Where a happy-path trace lists one ordering,
its stated assumptions ensure the dispute is not exercised; it does not settle
the general case.

| ID | Question / conflicting sources |
| --- | --- |
| Q01 | Run directory and arguments: what breaks ties between multiple matching project CONTEXT.md files, how are bare PRs/local clones and free text distinguished, and how does path mode initialize when `state.mjs init --pending` requires `pr=owner/repo#N`? Preserve precedence, but no parser/tie rule is specified. |
| Q02 | Both same-head reuse and elsewhere checks say to run before phase 1; reuse says “before anything else.” Which wins if both match, especially with `--again` versus `--fresh`? No-hit traces illustrate reuse then elsewhere only. |
| Q03 | Teach completion: wait table and `PHASE_OUTPUTS.teach` require summary.md only; Phase 6 waits for summary.md **and post.md**; teach prompt writes four files. Which set closes a normal/resumed phase? |
| Q04 | Reader grouping: how are mixed git/probe/PR rows classified, ties broken, oversized same-file groups split, and IDs assigned? “Up to 3 groups” and “no group more than half” cannot both describe a one-row ledger. Where are invariant skills discovered, and what is matching/duplicate priority? |
| Q05 | Phase 3 resolves `conflict:` by editing the ledger, but Phase 4's `merge-decisions.mjs` rebuilds it from reader files and can restore the conflict. How should a resolution persist, and which candidate survives? This needs a separate judgment prompt later; stage 0 neither invents it nor alters merge. |
| Q06 | Phase 4 says manually drop citation-free `falls` before the re-merge, while `state.mjs output refute` filters and archives raw rows afterward. Should the engine delegate all filtering to that existing output operation, preserving raw rejects? |
| Q07 | Gate repairs are orchestrator work with no prompt. Does “after two attempts” mean two checks total or two repairs? Render precedes check, so should a repaired artifact be re-rendered before finish? Which fields can be repaired without changing a finding/verdict? The failure trace shows two checks as a proposed reading, not a resolved policy. |
| Q08 | Scratch runs and terminal hand-overs: when no HUD resolves, where should the mandated log append go? Which single-run hand-over formatting/limits must become exact generated text? The brief adds handover.md; today only the final message exists. |
| Q09 | As the brief asks: what do the outer loop's bare `full`, bare `fast`, and `HUD_REVIEW_MODE` mean? Mode accepts default/light/deep/fast; full is unknown and no normal review script consumes HUD_REVIEW_MODE. |
| Q10 | Light/zero bypass Phase 5's postable command, but teach explicitly reads postable.json. Should classification be called for these paths before teach? The golden records the skip without silently adding that call. |
| Q11 | Re-review order is pending init → evidence → prior write → plan → evidence init, but `planPrior()` needs `state.viewer`, which pending init does not record. A newly archived run therefore has no viewer when plan runs. Where should viewer be recorded before plan, without a backward evidence init? |
| Q12 | `--fresh`/`--deep` promise a full run, but the listed `plan` call does not take either flag. How should full override prior-only? Resume also compares pending mode to prior mode before evidence-time resolution. |
| Q13 | Prior-only promises only prior/fix-hunk rows, yet questions-manifest adds deep-skip and generic mandatory probes, and questions.md has no prior-only exception to its other questions. How is this scope expressed without changing the prompt or dropping mandatory rows? Does zero-candidate skip still apply when fixed prior claims need refuting? |
| Q14 | Engage's prose uses literal first lines and `state == unresolved`; `prior-context.gather()` uses first **nonblank** lines and also accepts `resolved === false`. Should the new thread builder reuse gather exactly or preserve the narrower prose? |
| Q15 | Several PRs: evidence starts together, but later interleaving is intentionally unspecified. Should golden comparison use per-run projections / partial ordering rather than freeze one scheduler? |
| Q16 | Retry deletes “any partial output,” without a full ownership list. Does that include claims, refutations.raw/json, triage dimensions/shape and write-once observe recordings? How are original workers stopped to prevent late writes racing their retry? |
| Q17 | `await.mjs` starts a budget at the first wait, not dispatch; explain can run through all phases before its first wait. The target design charges from dispatch events. Which clock preserves today's behavior? Keep per-call 540s separate from the whole wait budget. |
| Q18 | Resume says use the same prompt/substitutions, but not all bindings/reader assignments/engage flags are persisted today. What is the source of truth, and should a missing manifest be regenerated? Existing explain.md is reused without proving its generation. |
| Q19 | Settle resume uses candidates.md/output-settle to decide closing, not the decision files the prose waits on; the ledger does not record reader IDs. What proves which reader is missing? Resume prose places early-signal before output-settle; the normal sequence places it after. |
| Q20 | Resume eligibility: prose requires a worktree, code rejects only an existing worktree-path file naming a missing directory. Young same-owner pending init may replay instead of refusing, despite prose saying younger open runs are refused. Which rules must the engine preserve? Fast restarts, pending restarts, and ended runs reuse in the supplied traces. |
| Q21 | Structural-provider docs promise generic-before-site so one can read another's output, but evidence runs packs concurrently (default 4). Should providers be independent or have explicit ordering? This is inventory-only; stage 0 changes neither. |
| Q22 | Explain artifacts: archiving copies but does not remove the prior explain.md beside the note; existence can satisfy a new wait. Also focus-map exits before cleanup when parsing fails. Should stale explain output be cleared/validated, and who cleans up after a failed join? |
| Q23 | “Order is a lever” cites a design spec absent from this checkout; can that source be supplied before changing order? SKILL.md also describes three/four gates while check has 16 named gate types. Keep the actual script results, not a hard-coded three-gate contract. |
| Q24 | Reader/refute external-verification include asks for network despite local restrictions; refute's claim template omits kind and contradicts observe/refute recording paths. These are known prompt defects from the brief. Resolve separately, not by silently rewriting substituted prompts. |

## Follow-ups recorded, not fixed

The brief's known issues are tracked here under stable local IDs. These are
source-reading observations, **not claims of new failing reproductions**. A fix
must first add a black-box regression and land in its own commit/PR. No listed
production file was modified in stage 0.

| ID | File / follow-up |
| --- | --- |
| B01 | `state.mjs parseGates`: informational waiver line can make a passing rules gate sticky-fail. |
| B02 | `check.mjs` checks gate: prints its ok line even after reporting failure. |
| B03 | `prompts/refute.md`: missing claim kind, inconsistent recording paths (Q24). |
| B04 | Reader/refute network restrictions versus shared external-verification include (Q24). |
| B05 | Outer-loop mode vocabulary versus review parser (Q09). |
| B06 | Missing referenced design spec (Q23). |
| B07 | Gate count prose drift (Q23). |
| B08 | HUD unchanged-head completion readers: distinguish reviews before a fresh run from this run's post (`still-waiting.mjs`, snapshot, queue). Do not change HUD here. |
| B09 | HUD UI `gatesNode` shows only four gates. Do not change HUD here. |
| B10 | `elsewhere.mjs` runtime import of `hud/server.mjs`; maintain the license boundary in any follow-up. |
| B11 | `recheck-rendered.mjs` writes check_stale outside the event fold; brief reports no consumer. Audit before changing. |

Additional sequencing follow-ups are Q05, Q11, Q19, Q21 and Q22. Stage 1 must
not absorb their fixes as an unannounced refactor. Conflict resolution and gate
repair need dedicated judgment prompts; follow-up settlement, post-body revision
and settlement records are later dispatched judgments, outside stage 0. Cross-PR
summary may remain with the orchestrator as the brief permits.
