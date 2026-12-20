# Stage 0 sequence specification

These 29 standalone JSON transcripts record the procedure in `SKILL.md` at
`5036028`. They are proposed golden files for **human review before stage 1**,
not observed engine output. No engine, definition loader, `start`, `next`, or
loop driver is implemented here. Do not regenerate these files from a future
engine: they must remain its independent oracle.

Read `default.json` first, then `light.json`, `fast.json`, and
`zero-candidates.json`. The rest cover re-review, prior-only, engage, two PRs,
resume, and failures. Each file states its synthetic scenario. It is one
representative branch, not a claim that every combination of flags or failures
has been specified. `questions` references the numbered questions in
[`docs/stage0.md`](../../../docs/stage0.md#questions-for-stage-1).

## Format

`schema: review.sequence/0` is a documentation format, not a frozen runtime
protocol. Each `transcript` entry has a stable `id`, a source section, and exactly
one of:

- `command`: the mechanical command's `argv`, plus optional stdout destination
  or expected result. These are existing commands, with no shell interpolation.
- `action`: `exec`, `dispatch`, `wait`, `done`, or `stop` from the task brief.
  `observed_exit` is a synthetic scenario outcome, **not a field emitted by a
  future engine**. Dispatch `template` and `bindings` are spec annotations: the
  real caller would only receive the filled `prompt_file`, model and effort.
  `background`, output redirection and `completion` describe the existing Bash
  evidence wrapper without hiding its exit-marker behavior in a shell string.
- `operation`: a prose-only mechanical step or an unresolved judgment. It is
  deliberately not an invented command. `unresolved` names questions that must
  be answered before that step is implemented.

`{run}`, `{prdir}`, `{clone}`, `{skill}`, `{head}`, `{prior_head}`, `{note}` and
`{operator_input}` stand for normalized values. `{note}` is the selected note
path passed to `finish`, relative to HUD_ROOT when appropriate. Several-PR
traces use `{run1}`/`{run2}` and corresponding note/head/PR-folder bindings;
relative action paths belong to that action's `run`. `file:` bindings mean
verbatim file contents, `stdout:` means captured command output, and `result:`
names a preceding operation. Null effort means omit it at actual dispatch.

The supplied models/efforts assume no environment overrides. Every dispatch
still records its preceding `stage-models.mjs` lookup. Reader row numbers in
these scenarios are fixed inputs; they do not invent a general grouping
algorithm. The transcript records where prompt filling must happen by naming
both the template and its substitutions. It does not introduce new prompts or
change existing ones.

Successful paths assume all four teach files exist and valid refutations have
citations. This makes the chosen path unambiguous without deciding the conflicting
teach completion rules or how to persist a conflict repair. `prior-only.json`
records the **prose-intended branch**; Q11–Q13 explain why the listed commands
cannot yet be treated as an executable conformance test. A question marker must
never be silently converted to a default behavior.

Waits are separate entries so the budget, completion set and outcome are easy
to review. All wait calls have a 540-second call limit. Exit 3 repeats that wait
without ending the turn or resetting the overall budget. Failure scenarios
represent exhaustion of the entire budget (exit 4), not a 540-second timeout.
Questions/refute/triage/teach retry once, then fail; readers retry only missing
IDs once, then merge; explain never retries at the final join. Q17 records the
original first-wait-versus-dispatch clock disagreement. The accepted stage-1
rule charges from dispatch except explain, which retains its first-wait clock.
See the [review decisions](../../../docs/stage0.md#review-decisions-before-merge)
for this and the other settled rules; unresolved implementation details keep
their question IDs.

`work/handover.md` is the task brief's proposed delivery artifact. Today the
orchestrator speaks the hand-over; these files do not claim it already exists.
No stage-0 test writes a production run or posts anything.

## Coverage

| Files | Scenario |
| --- | --- |
| `default.json` | First review, six rows, three readers, three candidates, all phases and join |
| `light.json`, `fast.json`, `zero-candidates.json` | Skip rules, pass-throughs, deliberate fast check failure |
| `full-rereview.json`, `prior-only.json`, `engage.json` | Archive/delta/prior context and thread inputs; unresolved ordering explicit |
| `several-prs.json` | Both evidence jobs start before either wait; separate runs and operator partitioning |
| `resume-pending.json`, `resume-evidence.json` | Pending restarts; evidence resumes at questions |
| `resume-{questions,settle,refute,triage,teach}-{dispatch,closing}.json` | Both missing-output and completed-output branches at every model phase |
| `resume-rendered.json`, `resume-posted.json` | Ended unchanged-head runs reuse rather than resume |
| `head-moved.json` | Phase boundary exits 5, abandon, stop |
| `{questions,refute,triage,teach}-no-output.json` | Two exhausted budgets, fail, hand-over |
| `explain-no-output.json` | Review finishes; join omitted; explicit worktree cleanup |
| `reader-misses-twice.json` | Only missing reader retries; blank rows survive to failing gate and finish |

The multi-PR transcript is one legal interleaving after the simultaneous evidence
launches; it does not impose an otherwise unspecified cross-PR scheduler.
Stage 1 must resolve this distinction before comparing concurrent transcripts.
