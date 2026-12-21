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
  each agent's ready marker and entry status, touches heartbeat, and returns 0
  when all have finished or 3 when the call's maximum is spent. Then call
  next. For evidence and prose waits, use the existing await.mjs on `files`.
  The planner owns total budgets.
- `done`/`stop`: read `handover_file`, when present. A stop before start has
  only a reason and has created no review run.

Questions/readers/refute/triage record entries through #187's CLI. An agent
finishes by running `adapter/ready.mjs <run> --agent <id>` as its last command:
when `record.mjs status` passes, that writes `work/entries-ready/<id>`. A task
completes on that marker together with a passing status; the adapter then
renders the entries and calls today's scripts. Status alone is not completion:
the required entries can all exist while the agent is still recording, and the
rest would be dropped. The marker stands in for the output file an agent used
to write once, at the end. Neither a stray marker nor markdown existence can
complete these tasks. An entry recorded after ready is today's late writer and
is not read. Readers that miss twice have their last partial entries rendered
and merged with gaps. Retries remove only the selected agents' entries, marker
and declared outputs. Teach/explain stay prose.
The generated entry wrapper changes only output transport and names the ready
step; the underlying phase instructions remain the skill-owned templates. No
live prompt changes.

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
