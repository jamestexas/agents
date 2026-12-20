# Review sequencing: stage 1 design

Status: first implementation slice after the design merged in PR #184
(`7cf1373`). The deterministic planning core now exists under `engine/`.
It proposes journal events and actions; it does not yet run the review procedure.
Stage 1 is not complete. Work is tracked here and in PRs under the operator's
existing file-tracking waiver; no bead IDs are invented.

## Implemented so far

- `engine/plan.mjs`: a subprocess interface taking definition files and
  a snapshot (clock, journal, file inventory and optional receipt), returning
  proposed journal events and the next action/effect. No writes or execution.
- `engine/definition.mjs`: strict named-unit layering, whole replacement,
  phase/sidecar validation and disjoint output ownership. Template declarations
  are loaded, but template content binding is not implemented yet.
- Dispatch/exec receipts, internal command/cleanup effects, stable action IDs,
  cancellation before retry, missing-job-only retry, dispatch and first-join
  clocks, and terminal results with live handles for the host to clean up.
- 18 subprocess contract tests. First run: **15 failed** before implementation;
  then **15 passed**. Three additional edge regressions first gave **15 passed,
  3 failed**, then **18 passed**: disappeared completed outputs, live sidecar
  handles on stop, and action-specific receipt fields.

The core is deliberately a planner rather than another state writer: the future
host must commit its proposed events through `state.mjs` before performing its
action. This preserves the single-journal boundary without changing production
state code in this slice. See [the core contract](../engine/README.md).
Journal locking/CAS, execution, prompt snapshots/binding, review-specific steps,
conditions/fan-out, the real cassette driver and golden comparisons remain open.
No production review command, prompt, skill or golden sequence changed here.
The initial full-suite run exposed two existing scanners that read every entry
of `scripts/` as a file. The core therefore lives alongside that directory at
`skills/review/engine/`; the existing tests remain unchanged. This is a layout
adjustment to the design, not a new import or license boundary.

## Scope and accepted decisions

Stage 1a covers default, light, fast, zero candidates, resume and failure cases.
Stage 1b is a separate PR for full re-review, prior-only, engage and several PRs.
Posting, follow-up, pinned replay, deep mode and queue discovery stay outside
this first engine. Unsupported requests return a clear `stop` before evidence
or mutation of an existing run. The current skill remains the entry point
until stage 2; adding the engine does not silently switch live reviews to it.

The operator has accepted these rules:

- Script behavior wins over contradictory prose (Q06, Q14). Refutation filtering
  remains in `state.mjs output refute`; engage later reuses the existing gather
  semantics. Correct prose separately when it is touched.
- Conflict resolution and gate repair are dispatched judgments, never engine
  decisions (Q05, Q07). The missing prompts are explicit implementation work.
- Agent budgets start at dispatch, except explain, whose budget starts at its
  first join wait. Each wait call is still at most 540 seconds (Q17).
- Accept `owner/repo#N` or a GitHub PR URL, with optional `--repo-dir PATH`.
  Project-context ties require an explicit project selection. Bare `full`
  means explicit default (auto-light off), bare `fast` means fast, and conflicting
  explicit modes fail (Q01, Q09).
- Preserve the existing phase order. The missing
  `docs/superpowers/specs/2026-10-28-review-chain-design.md` has not been supplied
  and must not be reconstructed as if it were authoritative (Q23).

The reader grouping rule below is **proposed for review**, not accepted yet.
Other choices below are proposals unless labeled accepted. The original Q01–Q24
and extension inventory remain in [stage0.md](stage0.md).

## Three parts, one journal

| Part | Responsibility | Boundary |
| --- | --- | --- |
| `engine/` (new) | Definition loading, ordered command execution, prompt binding, actions, deadlines, retries and replay | No review phases, artifact names, prompt names or gate logic; only Node builtins and generic local modules |
| Skill-owned JSON definition (new) | Named phases/templates, conditions, argv steps, bindings, fan-out, output ownership, budgets and failure branches | Only the shipped file loads in stages 1–3; ordered-file loader replaces a named unit whole without enabling repo/operator layers |
| Review CLI and steps | Argument/destination resolution, review-specific fan-out and contracts, existing state/merge/check/render commands | No imports or copied code from `hud/`; existing scripts remain subprocesses |

The generic definition language needs only literals, file/state/command-stdout
bindings, explicit predicates over their results, ordered steps, fan-out,
sidecar launch/join and terminal branches. It must not evaluate JavaScript or
shell fragments. A missing binding is an error, never an empty string. Template
replacement is single-pass, so braces in operator input do not become directives.
Command output is captured; the CLI prints exactly one action JSON object on
stdout and diagnostics on stderr.

`events.jsonl` remains authoritative and `state.json` remains its fold.
`state.mjs` remains the only writer. Add a narrowly validated event operation for
generic sequencing records and an additive folded `engine` field; do not create
a second authoritative engine state file. The generic engine receives journal
commands through configuration rather than importing the review state module.
Existing consumers keep their phase/head/verdict and other current fields.

Persist definition/template content digests, resolved input bindings, exact
prompts, models, reader assignments, action IDs and attempt numbers before use.
Resume uses the saved material; it never silently rebinds prompts from changed
files or environment. A version mismatch stops with a clear recovery reason.
`REVIEW_NOW` supplies a validated clock for engine events and deadline tests;
normal execution uses real time. Replay never starts a new budget.

## Actions and the dispatch boundary

Keep `start` and `next` as the public verbs. A proposed optional receipt on
`next` distinguishes an action offered from one actually started:

```sh
node skills/review/scripts/review.mjs start owner/repo#1 --repo-dir /trusted/clone
node skills/review/scripts/review.mjs next /resolved/run
node skills/review/scripts/review.mjs next /resolved/run --receipt /receipt.json
```

A receipt identifies the durable action ID and the outside task handle(s).
The adapter must store it after starting the task. Repeated identical receipts
are no-ops; stale or contradictory receipts are errors. Each action carries
`run`, `id` and `attempt` in addition to its action-specific fields.

| Action | Caller responsibility | Engine continuation |
| --- | --- | --- |
| `exec` | Start the supplied argv in the background with the specified log redirection; publish exit marker atomically after exit; record receipt | Wait for exit marker, distinguish command failure from a missing marker |
| `dispatch` | Launch the supplied prompt files/model/effort with stable action IDs; record task handles | Start the attempt budget at the recorded dispatch time, then wait or continue beside a sidecar |
| `wait` | Foreground file wait, at most 540 seconds; call next again | Inspect files first, then deadline; no model/network calls in the test adapter |
| `done` / `stop` | Read the generated handover and end | Repeated next returns the same terminal result |

This receipt extension needs review. Without a receipt, unchanged files cannot
both mean “repeat the same dispatch action” and “the caller dispatched it; now
wait.” More importantly, a crash after an external launch but before its receipt
cannot be solved by an event log alone. The adapter must reconcile by stable
ID/task handle, or report an uncertain launch and stop instead of dispatching a
second worker. Do not claim exactly-once external execution without that adapter
capability. The token-free adapter must test this gap, not hide it.

The proposed retry protocol additionally needs a `cancel` action with task IDs
and a receipt proving the prior attempt is stopped. Only then may the engine
remove that attempt's partial outputs and redispatch. If the real harness cannot
prove cancellation, stop with `retry-cancellation-unavailable`; do not let two
attempts write the same paths. This is a proposed action-vocabulary extension,
not an assumption that today's Agent tool already provides cancellation.

## Invocation and destination contract

Canonicalize PR URLs and qualified references before resolving a destination.
Preserve remaining operator text verbatim and add `--ask-file` text verbatim;
only the questions prompt receives it. An argv invocation preserves argument
contents, but cannot reconstruct whitespace already removed by the caller's
shell. Specify and test the single-raw-string form separately before advertising
it as lossless. Unknown flags and unsupported shapes stop explicitly.

Accepted context-tie behavior does not reorder destination precedence: matching
project CONTEXT first, then an operator-selected project, then the existing
contextless top-level-directory match, then `reviews`. An explicit project may
choose among tied matches; it does not silently override a unique first match.
Use the existing HUD-root/~/hud/scratch rules; never put run artifacts inside the
reviewed repo or this machinery repo. For touched-path context matches, start
must obtain path metadata before choosing the run directory; persist that lookup
and verify its head against gathered evidence. A failed lookup stops destination
resolution rather than guessing a project.

Proposal: `--project NAME` is the explicit tie selector; reject path separators
and the reserved `inbox` name. Bare numeric PRs, local path-only reviews and clone
autodiscovery need their own parser contracts and remain explicit unsupported
cases initially. They must not be mistaken for operator questions.

Q09 proposal for `HUD_REVIEW_MODE`: accept `full`/`default`, `fast` and `light`
only when no explicit mode is given; an explicit disagreement fails rather than
choosing silently. Treat `skip` as stop, not a review mode. Deep stays unsupported
in 1a. This environment precedence is not covered by the accepted bare-token rule
and still needs review.

## Reader grouping proposal (Q04)

Use ledger rows in numeric order, not keywords from the PR title or operator
context. Classify by evidence paths in **Settled by**: `git/`, `probes/`, `pr/`.
For mixed references, use the first referenced evidence path in that cell; other
paths go to a deterministic fallback bucket. Never infer factual answers.

Start one group per populated git/probes/pr bucket. Assign fallback rows to the
smallest group, ties in git/probes/pr order; if all rows are fallback, start git.
Use a cap of `ceil(N/2)`, with a documented one-row exception and no readers for
zero rows. Split oversized groups by exact referenced file path, in path order;
if a file bundle is still too large, split in row order. Move overflow to the
least-populated group with capacity, creating an empty category group when
needed. Keep at most three groups and every row exactly once. Stable IDs remain
`reader-git`, `reader-probes`, `reader-pr`; IDs label initial buckets, not a claim
that a balanced group contains only one evidence type. Persist the final map.

The six-row stage-0 fixture must remain the exact 2/2/2 partition it specifies.
Add independent fixtures for one/two/odd row counts, one oversized file, mixed
sources, fallback-only rows and tied capacities before implementing this rule.
The ceil cap changes the literal “no more than half” rule for odd counts; that
exception is part of this proposal, not a silent interpretation.

Invariant-skill discovery remains open: installed descriptions are not currently
a reproducible command input. The CLI needs an explicit saved skill catalog and
a reviewed matching rule, or a dispatched grouping judgment for those additions.
Do not silently omit invariant instructions while claiming default equivalence.

## Completion, retries and resume

| Phase | Completion observation | Budget / exhaustion |
| --- | --- | --- |
| Evidence | `evidence.exit`; then read exit value and manifest | No whole-phase deadline; a nonzero exit fails |
| Questions | `work/ledger.md`; validate empty Decision and nonempty Settled by | 1800 seconds; one retry, then fail |
| Readers | Every assigned decision file | 2700 seconds; retry only missing IDs once, then merge and retain gate-visible gaps |
| Refute | `work/refutations.md` | 1800 seconds; one retry, then fail |
| Triage | `work/triage.md` and `work/findings.json` | 1800 seconds; one retry, then fail |
| Teach | Proposed script-authoritative `PHASE_OUTPUTS.teach`: summary | 1800 seconds; one retry, then fail; missing companion artifacts remain gate failures |
| Explain | This run's explain output, joined after finish | 1800 seconds from first join wait; no retry at final join; clean up if missing |

Q03: using summary alone matches current `resumePlan` and the wait table but
changes the normal golden's summary+post wait. Review that golden edit before
implementation. Existence is today's completion rule; it does not prove a
multi-file writer has exited. Do not delete a claimed worker's files until its
cancellation/exit is known. Q16 requires an ownership manifest covering decision
and claim files, refutations/raw metadata, triage dimensions/shape, all teach
outputs (including settlements when present), and reader/refute observation
recordings. A generic wildcard delete of `work/` is not acceptable.

Resume first delegates ownership/staleness/head eligibility to current state
commands. Script behavior settles Q20; do not tighten eligibility based only on
prose. Preserve fresh restart, pending restart, and fast restart semantics.
Engine-created runs resume from recorded steps, assignments, receipts and exact
prompts. For legacy runs without that material, propose a clear stop explaining
what is missing, not fabricated dispatch IDs. Legacy resume compatibility and
its golden coverage must be resolved before calling stage 1a complete (Q18–19).
Use normal merge → output settle → early signal order after a recovered settle;
do not preserve two different recovery algorithms indefinitely.

## Judgment and bug boundaries

Conflict prompts receive the conflicting rows and their cited evidence, with no
explain output. Their result must be durable and reapplied by a defined merge
contract, not a transient ledger edit. Gate-repair prompts receive the failing
checks and the run artifacts; they may not change verdicts/findings or invent
operator waivers. Proposal for Q07: initial check plus one repair/check is “two
attempts”; re-render after repair before finish. Finish still records remaining
failures. Fast's intentional non-postable result is not a reason to fabricate
teaching files or turn it into a full review.

| Follow-up | Required failing black-box case | Separate change |
| --- | --- | --- |
| Q05 | Resolve a conflicting row, then run Phase 4's re-merge; assert resolution and selected candidates persist | Durable resolution contract and merge support, with its own bug-fix commit |
| Q11 | Plan a re-review before evidence init with an operator's prior review | Make viewer available before planning; stage 1b prerequisite |
| Q22 | Start a new run with an old note-adjacent explain file; assert it cannot satisfy the join | Generation-aware explain output/reset; preserve valid same-run resume |
| Q10 | Light/zero teach inputs include classification required by its prompt | Decide whether to add postable on these paths; any sequence change is explicit |
| Q22 cleanup | A malformed Areas table makes focus-map fail before removing the worktree | Guaranteed terminal cleanup after the sidecar has stopped |
| B01/B02 | Waived rules recorded as failure; checks prints ok after failure | Known gate defects stay separate from engine orchestration |

Each defect starts with a failing regression identified as a known defect, then
its fix lands in a separate commit. Q05/Q22 cannot be waved away as sequencing
refactors. Prompt defects B03/B04/Q24 and structural provider ordering Q21 remain
tracked; no new network access, probe concurrency or gate/verdict changes here.

## Crash recovery and test contract

Record step intent before executing argv and completion only afterward. Resume
may replay a command only when its declared replay contract is proven. `state`
operations deduplicate their own events, but a composite command is not thereby
transactional. Specific audit targets are archive/new-run creation, refutation
raw preservation, finish/index writes, focus-map plus cleanup, and HUD log append.
An append must use a stable run/step key and atomic replacement under a writer
lock, rather than rely on “probably ran once.” Keep writer locks short-lived;
never hold one while waiting for an agent. Lock contention must not emit `done`.
A partial journal tail or uncertain command completion needs an explicit recovery
policy, not silently discarded history or guessed success.

`test/harness/drive.mjs` will invoke the CLI as a subprocess, accept actions,
queue synthetic workers, publish cassette outputs when waits are exercised, and
advance an injected clock for timeout cases. It will not import engine internals
or call a model/GitHub. Temporary HOME/HUD_ROOT and fake gh remain mandatory.
The subprocess boundary and JSON/files/exit assertions are the future binary
port's test boundary; no test relies on an in-process JavaScript interface.

Stage-0 transcripts mix commands, runtime actions and prose-only operations.
Before implementation, author their executable expectations independently:
resolve approved operations into explicit steps and version the receipt/cancel
fields. Preserve source references and a mapping from each old step ID. Do not
produce new expected transcripts by running the engine. Compare external action
traces exactly after only documented path/time normalization, and assert the
ordered mechanical command trace separately. Extra polling waits need a separate
idempotency test, not a loose comparator that hides missing phases.

Minimum validation matrix before stage 1a is complete:

- Every in-scope golden shape drives to its specified terminal result, including
  expected failing gates for fast and missing readers; check final state,
  rendered note and check output, not only action names.
- Double-call next before/after each action and receipt: same action, no extra
  events or workers. Kill around each phase boundary and every intent/effect/
  completion boundary; resumed output agrees with the uninterrupted run.
- Late worker after timeout, ambiguous launch, repeated/stale receipts, moved
  head, stale explain, partial output, malformed output, changed templates,
  missing saved bindings and concurrent next calls.
- Prompt bytes and input isolation, environment model overrides, original event
  fold/consumer fields, and an engine-directory separation check against review
  vocabulary. A second small synthetic definition demonstrates generic behavior.
- Existing `bash skills/review/test/run.sh` passes untouched; new tests use no
  sleeps. Run `bash scripts/build.sh check`; expand includes if prompts/includes
  change. Report red-before-green evidence in each implementation PR.

## Delivery order and open decisions

The design PR was documentation only; this first implementation PR adds the
planning core described above. Grouping, invariant discovery, production adapter
capabilities and executable golden changes still require closure. Next land narrowly
scoped known-defect regressions/fixes and the generic engine/driver plus review
1a definition. Those can be smaller independently mergeable PRs; do not report
stage 1a finished until the full matrix passes. Stage 1b follows separately.
Stage 2 needs a further go-ahead and a real smoke test by the operator.

Still requiring explicit design closure: adapter reconciliation/cancellation;
reader grouping and invariant catalog; HUD_REVIEW_MODE precedence; legacy resume
migration; teach completion (Q03); resolution/repair output contracts and attempt
count (Q05/Q07); light/zero classification (Q10). Q08 handover/log proposal is a
generated file containing the existing single-run handover fields, plus one
idempotent HUD log entry when a HUD resolves; scratch runs report their paths
and keep the handover without writing a fake HUD log. Q02 reuse precedes elsewhere
as the current “before anything else” rule says. Q12–Q14 and Q15 scheduling belong
to stage 1b; compare per-run traces plus the evidence-launch partial order there.
The full extension inventory remains normative for future layer work; no layer
or license changes are included here.
