# Review adapter (experimental)

`node skills/review/scripts/review.mjs start owner/repo#N [--repo-dir PATH]`
prints the first action. `next <run>` performs the mechanical work up to the
next external action. The existing SKILL.md entry point is unchanged.

Supported: a qualified PR or GitHub PR URL, `full`/`--default`,
`fast`/`--fast`, `--light`, `--project NAME`, and operator text/`--ask-file`.
No flag retains mode.mjs auto-light. Conflicting mode flags stop. Project
CONTEXT matches take precedence; multiple matches require an explicit project.
The default clone is cwd. Unsupported flags and multi-PR invocations stop
before starting a run. Older runs remain on the old procedure.

Actions:

- `exec`: execute argv in the background, redirect to `stdout_file`, and
  publish the process exit code to `completion.file` after it exits.
- `dispatch`: launch each agent with its prepared `prompt_file`, passing
  non-null model/effort. All paths are relative to `run` unless absolute.
- `wait`: when `argv` is present, run that bounded foreground wait. It checks
  that each agent has said it is done and that its entries pass status,
  touches heartbeat, and returns 0 when all have finished or 3 when the call's
  maximum is spent. Then call next. For evidence and prose waits, use the
  existing await.mjs on `files`. The planner owns total budgets.
- `done`/`stop`: read `handover_file`, when present. A stop before start has
  only a reason and has created no review run.

Questions/readers/refute/triage record entries through #187's CLI. Each of
their prompts carries a ticket, issued when the prompt is prepared, for that
agent and that attempt (`scripts/tickets.mjs`). The agent's two commands carry
it in place of the agent's name: `record.mjs <verb> <run> --ticket <t>` for
each entry, and `adapter/ready.mjs <run> --ticket <t>` as its last command.
Every line a call adds to the agent's log, `work/entries/<id>.jsonl`, carries
the ticket, and when `record.mjs status` passes the ready call adds the done
line. A task completes on that done line, under the agent's current ticket,
together with a passing status; the adapter then renders the entries and
calls today's scripts. Status alone is not completion: the required entries
can all exist while the agent is still recording, and the rest would be
dropped. The done line stands in for the output file an agent used to write
once, at the end. Neither a done line under another ticket nor markdown
existence can complete these tasks.

A recording call is refused, and told why, when it passes a name in place of
the ticket, when its agent has already said it is done, when a retry or a
takeover has issued that agent a newer ticket, and when the phase has closed
or the run has ended. The done call is refused on the last three grounds; run
again after it succeeded, it changes nothing and gives the same answer. Only
lines under the current ticket are read, so what a replaced attempt still
writes after the retry cleared its log is not read and cannot close the phase
(Q16, for entries). This guards against slips, not intent: a sub-agent can
read every file in the run.

Two cases stay open. A call is checked and then written, with nothing held
between the two, so one that passes its check just before its phase closes can
be written after the adapter has rendered: it is acknowledged and not read.
That takes an agent that ran its done call alongside other calls, or a reader
the phase had just closed without. Written before the adapter renders, such a
call is read like any other, and if it is a withdrawal that leaves the entries
failing status, the phase stays open until its budget is spent. And files an
agent writes directly are not covered, which is all of explain's and teach's
output: those phases still close on a file existing.

Readers that miss twice have their last partial entries rendered and merged
with gaps. Retries remove only the selected agents' logs and declared outputs.
Teach/explain stay prose.
The generated entry wrapper changes only output transport and names the two
commands; the underlying phase instructions remain the skill-owned templates.
No live prompt changes.

The generic engine remains unchanged. Its checkpoint and the adapter's start
configuration are appended by state.mjs; state.json folds both as additive
engine/engine_config fields. No second journal, receipt, cancellation step,
lock, migration or hash-chain protocol is introduced. Repeated next waits,
while existing stale takeover re-dispatches missing work. REVIEW_NOW injects
the planner clock for tests; REVIEW_TRACE_FILE optionally records command argv.

The adapter acts on a takeover through its `resume` event, whose id it hands
to the planner. Event ids hash their data, so state.mjs gives an engine run's
resume event the run's takeover count (`n`): without it a second takeover in
the same phase, with the same idle minutes and owner, was dropped as a replay
and re-dispatched nothing. Pre-engine runs keep their event shape. `start` on
a run that is open and not yet stale is a `next` for its owner and tells any
other session to stand down; neither starts a run or records a takeover.

Not ready to replace the live skill: conflict resolution currently stops, on
the merge's own conflict count rather than on the word appearing in a row;
dispatched gate repairs and invariant-skill discovery still need their open
contracts settled. Light/zero retain the golden's classification skip, even
though teach references postable.json (Q10). Failed gates are recorded by
finish, not hidden. HUD_REVIEW_MODE, path-only/numeric invocation, queue,
re-review/engage, posting, follow-up, pinned/deep modes and definition layers
are not enabled here. Same-head reuse is supported for completed engine runs.
A failed or abandoned engine run is not restarted here either: `start` stops
and names it, and the old procedure starts the next review.
