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
  structured entry status, touches heartbeat, and returns 0 when ready or 3
  when the call's maximum is spent. Then call next. For evidence and prose
  waits, use the existing await.mjs on `files`. The planner owns total budgets.
- `done`/`stop`: read `handover_file`, when present. A stop before start has
  only a reason and has created no review run.

Questions/readers/refute/triage record entries through #187's CLI. The adapter
checks status, renders complete entries, then calls today's scripts. Mere
markdown existence cannot complete these tasks. Readers that miss twice have
their last partial entries rendered and merged with gaps. Retries remove only
the selected agents' entries and declared outputs. Teach/explain stay prose.
The generated entry wrapper changes only output transport; the underlying
phase instructions remain the skill-owned templates. No live prompt changes.

The generic engine remains unchanged. Its checkpoint and the adapter's start
configuration are appended by state.mjs; state.json folds both as additive
engine/engine_config fields. No second journal, receipt, cancellation step,
lock, migration or hash-chain protocol is introduced. Repeated next waits,
while existing stale takeover re-dispatches missing work. REVIEW_NOW injects
the planner clock for tests; REVIEW_TRACE_FILE optionally records command argv.

Not ready to replace the live skill: conflict resolution currently stops;
dispatched gate repairs and invariant-skill discovery still need their open
contracts settled. Light/zero retain the golden's classification skip, even
though teach references postable.json (Q10). Failed gates are recorded by
finish, not hidden. HUD_REVIEW_MODE, path-only/numeric invocation, queue,
re-review/engage, posting, follow-up, pinned/deep modes and definition layers
are not enabled here. Same-head reuse is supported for completed engine runs.
