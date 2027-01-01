# Review sequencing: stage 1

Status: planning core and an experimental review adapter/golden driver are
implemented. Stage 1 is not complete and SKILL.md still uses the old procedure. Stage 0 (#183), the original design
(#184), and the first core (#185) are merged. The operator's amendment below
supersedes the stronger recovery design in #184/#185. Work remains tracked in
repository files under the existing waiver for unavailable rsry.

## Recovery bar: match today's procedure

- `next` records a dispatch when it emits it. The next call waits; it does not
  dispatch that attempt again. There is no launch receipt in stage 1a.
- If the caller dies before launching, the existing owner/stale-takeover path
  re-dispatches missing output, with a fresh phase budget. The planner does not
  decide ownership or staleness and adds no locks.
- A budget expiry retries once, clearing that attempt's partial output as today.
  Readers retry only missing readers, then merge with gaps after a second miss.
  No cancellation proof is required, and missing cancellation cannot stop a run.
- Resume at phase boundaries. Runs started before the engine continue under the
  old prose; do not invent their saved assignments or migrate their state.
- Budgets start at dispatch emission, except explain, whose clock still begins
  at its first join wait. Per-call waits stay at most 540 seconds.
- The 1a acceptance matrix is every in-scope golden driven end to end, repeated
  next without duplicate dispatch, and recovery after a kill at each phase
  boundary. Stronger guarantees wait for an observed failure that needs them.

This intentionally accepts today's late-writer and launch-before-crash risks.
It does not promise exactly-once execution, recovery at every internal write,
immutable prompt snapshots, or transactional effects.

## Implemented core

`engine/plan.mjs` is a Node-stdlib subprocess interface. It reads a definition
and a snapshot (clock, existing events, observed files, optional internal command
result and existing takeover identity). It returns proposed phase state,
mechanical preparation and the next action. It does not execute a review or
write its journal. The experimental adapter uses `state.mjs` as the only event/state writer.

`engine/definition.mjs` loads named units in ordered files; a later unit replaces
its namesake whole. Only the skill-owned definition will load in stages 1–3.
The engine has no review vocabulary. Command argv stay literal; existing review
scripts will do the review-specific work.

The core now records a task as running in the same proposal that emits dispatch
or exec. A repeated call with that proposal persisted returns wait or advances
when files exist. A retry includes a `prepare.remove` list for the adapter to
apply before emitting the new attempt. That is mechanical work inside next,
not another model-facing action. Internal command results likewise come from
the adapter, not from the orchestrator.

The adapter supplies the stable identity of an existing stale-takeover event as
`resume_id`. A new identity restarts missing active work once; a repeated identity
does not re-dispatch. A missing sidecar restarts before the open foreground phase.
Ready phase output closes normally. See [the core contract](../engine/README.md).

The core lives beside `scripts/`, because existing script scanners assume that
folder contains files only. Those scanners remain unchanged.

## Removed from 1a

The receipt and cancel paths, cancellation-gated cleanup, task-handle tracking,
hash-chained checkpoints, definition pinning and command replay policy are removed
from the core. The unmerged host/journal/lock/supervisor implementation and its
stronger tests were discarded; none entered the live pipeline. The old planner
checkpoint format is left untouched for the old procedure rather than migrated.

The separate B01 fix remains: `state.mjs finish` ignores the informational rules
waiver notice while still recording a real rules failure. It has its own
regression and commit; no engine sequencing change is hidden in that fix.

## Accepted review contracts

Script behavior wins over contradictory prose (Q06, Q14); conflict resolution
and gate repair remain dispatched judgments (Q05, Q07). Phase order remains
unchanged; the original review-chain design source is still unavailable (Q23).

The operator accepted qualified PR references or GitHub PR URLs, optional
`--repo-dir`, explicit project selection for tied CONTEXT matches, bare `full`
meaning explicit default, bare `fast` meaning fast, and rejecting conflicting
explicit modes. A bare PR number is accepted too (Q01), when it comes before
any other word and is the only number: a PR of the repository the clone's
`upstream` remote names, else `origin`'s, by the rule `review-evidence.sh`
has for `--pr N`, which the two now take from `scripts/pr-repo.sh`.
HUD_REVIEW_MODE precedence and path-only invocations still need explicit
adapter contracts (Q01, Q09).

The proposed reader grouping rule remains for review: classify by the first
referenced git/probes/pr evidence path in Settled by; preserve file groups where
possible; balance at most three groups with stable IDs. A proposed `ceil(N/2)`
cap handles odd row counts and a one-row exception. Preserve the golden's six-row
2/2/2 partition. Installed invariant-skill matching still needs a defined input;
it must not be silently omitted (Q04).

Teach completion, repair attempt counting/re-rendering, and light/zero postable
classification remain explicit questions (Q03, Q07, Q10). The existing extension
inventory and Q01–Q24 record are in [stage0.md](stage0.md); this amendment overrides
its receipt/cancellation and stronger recovery proposals wherever applicable.

Proposed answers to the questions this section leaves open (Q01, Q03, Q04, Q05,
Q07, Q09, Q10) and to Q16 are in [stage1-proposals.md](stage1-proposals.md),
with two decisions the operator made on 2026-12-26: one flip, and judgment
stays with the orchestrator at the flip. Nothing in this file changes until an
answer lands as its own change.

## Tests and remaining work

The amended subprocess tests were written before changing the core: **14 failed,
1 passed** against #185, then **15 passed** after simplification. A further phase-name regression first
failed, then passed after fixing inherited Object-property lookup (**16 total**). They exercise
emission, double-call waits, timeout/retry, missing readers, sidecar joins,
phase-boundary snapshot restoration, internal commands, layering and validation.
They use synthetic inputs, temporary HOME/HUD_ROOT and an empty PATH; no model,
GitHub, network or sleeps. The core tests restore persisted snapshots between
fresh processes. The separate adapter tests below add the real driver and
caller-kill matrix. The 29 stage-0 goldens remain unchanged and independent.

The experimental adapter below uses those state operations and ownership rules.
Its remaining judgment branches must be settled before stage 1 is complete.
Full re-review, prior-only, engage and several PRs are stage 1b in a separate PR.
Q05/Q11/Q22 fixes must begin with regressions and land separately; the amendment
is not permission to hide behavioral fixes in orchestration.

Posting, follow-up, pinned replay, deep mode, queue discovery, repo/operator
layers, HUD changes and language changes remain outside this first adapter.
Keep the existing skill entry point until stage 2 is explicitly authorized.

## Experimental adapter slice

`adapter/definition.json` declares review phase order, budgets, sidecar, skips,
outputs and mechanical step names, and names the entry contract with the
phases that record under it. `scripts/review.mjs` compiles only that
skill-owned definition for the generic planner. `adapter/step.mjs` executes
review-specific commands. See [the adapter contract](../adapter/README.md).

After #187 merged, the operator approved continuing with structured-entry
completion and the needed prompt changes. Generated prompts wrap the existing
phase text with the record/ready contract; existing live templates and
SKILL.md remain unchanged. Assignments are persisted as version 1 with a
readers map. Questions/readers/refute/triage complete on the agent's own ready
step over a passing status, never on stale markdown and never on status alone:
an agent passes status as soon as its required entries exist, while it is
still recording, and closing then dropped what it recorded next. The done line
`adapter/ready.mjs` adds to the agent's log is the "I am done" that writing an
output file once used to be. The adapter then renders the entries for the
existing merge and gates. Explain and teach remain file outputs. Retry removes
the selected agents' logs and outputs; missing readers' final partial entries
merge with gaps.

Those four agents are named by a ticket in their prompt, not by a name they
pass (`scripts/tickets.mjs`). It is the first answer of
[the stage-1 proposals](stage1-proposals.md) to land, and that note records
where the code differs from its wording. A retry or a takeover issues the
agent a new ticket, and only lines under the current one are read. For entries
that closes the late-writer risk accepted above: a replaced attempt's calls
are refused, and what it had already begun to write is not read. The done line
closes the agent's log, so a finished agent's entries are the same for every
reader, and a call that lands after it is told it was not read. The risk
stands for files written directly (explain, teach), and so does the launch
before a crash.

What those four agents may record is review's entry contract,
`adapter/contract.mjs`. The definition names it (`contract`) and marks each
recording phase with the role its agents record as (`records`). The adapter
reads both, where its code used to name those phases in two lists. The
recorder's code (`scripts/record.mjs`, `render-entries.mjs`, `hand-in.mjs`
and `tickets.mjs`, with the adapter's `ready.mjs`, `wait.mjs` and `io.mjs`)
names no role, verb or phase of review's and none of its output files. A run
of another pipeline is held to its own skill's contract by naming that skill
in `work/contract.json`. A review names none, and `next` stops on a review
run that has that file. This was a reorganisation: in a run a review made, no
command answers differently, and the planner's compiled definition is byte
for byte what it was, because `contract` and `records` stay in the adapter.
[The stage-1 proposals](stage1-proposals.md) record where it differs from
the wording there.

State operations engine-start and engine append through the existing writer.
Their additive fold fields are engine_config and engine. No generic engine
code changed and no receipts, cancel path, locks or stronger recovery promises
were added. The ticket adds none of those either: it is two append-only files
the adapter reads, and the planner does not know it exists. The injected clock
affects planner budgets; legacy state timestamps are normalized in the result
oracle.

One more edit to the existing writer: an engine run's `resume` event carries
`n`, the run's takeover count. The adapter acts on a takeover through that
event's id, and ids hash the event's data, so a second takeover in the same
phase with the same idle minutes and owner was dropped as a replay and
re-dispatched nothing until the budget's retry. The old procedure acts on the
printed plan instead; pre-engine resume events are unchanged.

The driver covers default, light, fast, zero, foreground no-output failures,
explain timeout, a twice-missing reader, moved head, and each standalone resume
golden. It compares external dispatch order/model/prompt paths with the original
sequence files, and mechanical command order on the four normal paths. Expected
waits already satisfied by outputs are omitted from that action projection;
timeout waits are exercised with the injected clock. Default legacy state,
check output and review.md match an independent stage-0 script replay rebuilt
against #187's corrected cassette. This is not an oracle generated by next.
Caller SIGKILL tests cover pending and each foreground phase's dispatch/closing
boundary. Both sides recover as a new caller must, through start and the stale
takeover, with nothing read back from the killed caller. The takeover itself
has to hand over the lost work, and the launches the callers acted on are
compared with the default golden, so a repeated or skipped launch fails. The
kill lands after next returns: this is a lost action, not an interrupted next.
The evidence resume fixture restores the actual journal prefix at that boundary
rather than claiming a kill at an internal instruction.

Remaining before stage 1 completion: dispatched conflict resolution and gate
repair, invariant-skill matching/input, and the unresolved light/zero postable
contract. Reader grouping is a deterministic proposal that preserves the
reviewed six-row 2/2/2 partition, caps groups at ceil(N/min(3,N)), and uses stable
git/probes/pr IDs; full same-file affinity and installed-skill matching remain
open. The current gate-failure path records failure at finish without a repair
dispatch; the reader-miss golden's unresolved repair/check-second operation is
not claimed as implemented. No sequence files have been silently rewritten.
Full re-review, prior-only, engage and several PRs remain stage 1b. Existing
Q05/Q11/Q22 behavior fixes still require their separate regressions/commits.

## SKILL.md is held to its size

SKILL.md still drives live reviews, and the procedure a model follows from it
is the one part of the skill the tests here cannot cover. So the prose may not
grow unseen. `test/skill-ceiling.test.mjs` holds each `## ` section to the word
count recorded in `test/fixtures/skill-ceiling.json`. Words, not lines, so
re-wrapping a paragraph changes nothing.

A section over its ceiling fails the suite. Put the new step in a script the
procedure already calls, or cut elsewhere in the section; raise the ceiling
only when the prose has to be there, and say why in the pull request. A new
section needs a ceiling of its own. A ceiling more than a tenth above its
section fails too, so a cut brings its ceiling down: when the adapter takes
over a shape and that shape's prose is deleted, the numbers follow.
