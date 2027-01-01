# Review adapter (experimental)

`node skills/review/scripts/review.mjs start <N | owner/repo#N> [--repo-dir PATH]`
prints the first action. `next <run>` performs the mechanical work up to the
next external action. The existing SKILL.md entry point is unchanged.

Supported: a PR as a bare number, a qualified reference or a GitHub PR URL,
`full`/`--default`, `fast`/`--fast`, `--light`, `--project NAME`, and
operator text/`--ask-file`.
No flag retains mode.mjs auto-light. Conflicting mode flags stop. Project
CONTEXT matches take precedence; multiple matches require an explicit project.
The default clone is cwd. Unsupported flags and multi-PR invocations stop
before starting a run. Older runs remain on the old procedure.

A bare number is a PR of the clone's own repository: the one its `upstream`
remote names, else `origin`'s. That is how `review-evidence.sh --pr N` has
always read one. Both now ask `scripts/pr-repo.sh`, which holds the evidence
script's own two commands for it, so a number cannot mean one repository to
the driver and another to the evidence. The clone is `--repo-dir`, else cwd.
`start` stops before a run starts when git gives neither remote for the
clone, and when the remote's URL is not cut to an owner and a repository in
the characters GitHub's names use. The host is not looked at. The number
comes before any other word, flags aside, and is the only number in the
arguments: `start 12 why does it retry` reviews PR 12. A second number stops
before a run starts, because `start 12 and 13` and `start 12 why 3 retries`
cannot be told apart, and the reason says to name the PR in full. With a PR
named in full the arguments are read as they were: a number is a word of the
operator's.

The driver asks `gh` for the PR's files and its head in `start`, and for the
viewer once the evidence is in, and goes on without an answer to any of the
three. A `gh` that is not on the path is a `gh` with no answer: no project is
chosen by the paths the PR touches, `start` reuses no finished review, and
the run records no viewer.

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
line. That line closes the log: what the agent handed in before it is what is
read, by status, by the wait and by the render, however often and whenever. A
task completes on that done line, under the agent's current ticket, together
with a passing status; the adapter then renders the entries and calls today's
scripts. Status alone is not completion: the required entries can all exist
while the agent is still recording, and the rest would be dropped. The done
line stands in for the output file an agent used to write once, at the end.
Neither a done line under another ticket nor markdown existence can complete
these tasks.

What those agents may record is review's entry contract, `contract.mjs`: four
roles, the verbs and fields of each, the check for one entry, what a role
still owes, and the files its entries render to. `definition.json` names the
contract (`contract`) and marks each phase that records with the role its
agents record as (`records`). A marked phase gets the hand-in log, and its
prompts get the record block, whose line about verbs and fields is the
contract's own. `withdraw` is the recorder's verb and `status` is its
command's word, so no contract lists either.

The recorder is `scripts/record.mjs`, `render-entries.mjs`, `hand-in.mjs` and
`tickets.mjs`, with `ready.mjs` and `wait.mjs` here and `io.mjs`, the helpers
those two share with the adapter. Their code names no role, verb or phase of
review's and none of its output files, and they import nothing else of this
skill, so another pipeline can use them as they are. A run is held to this
skill's contract unless it names another skill, and a review names none.
The recorder obeys a run that names one, so `next` stops on a review run that
has `work/contract.json`, says so, and dispatches nothing until the file is
removed.

Another pipeline's driver calls `nameContract(run, '<skill>')`
(`scripts/hand-in.mjs`) before its first dispatch and then uses the same
commands. The call writes the skill's name to `work/contract.json`, which is
the driver's file as the ticket store is. The recorder looks for that skill
beside this one and takes the contract which that skill's own
`adapter/definition.json` names, a file in that skill's `adapter/`. Beside
this one means next to the directory this skill's own files are in.
`scripts/install.sh` links each skill into `~/.claude/skills/` on its own, so
those neighbours are the checkout's other skills and not whatever else is
linked there: a skill of this repository is found whether or not it is
linked, and a skill that only sits beside the links is not. The file holds a
name and never a path: a run directory can arrive from another machine with
the HUD tree, so nothing in one says which file to load. A driver that issues
tickets also keeps a `state.json` that says which phase is running and
whether the run has ended, as this adapter's does (`scripts/tickets.mjs`).
`scripts/hand-in.mjs` says what a contract module exports.

A call is refused, and told why, in four cases: it passes a name, or a ticket
the run never issued; a retry or a takeover has issued its agent a newer
ticket; its phase has closed or the run has ended; or it is a recording call
and its agent has already said it is done. The done call run again, and
`record.mjs status`, are still answered once the agent is done, and change
nothing. Only lines under the current ticket are read, so what a replaced
attempt still writes after the retry cleared its log is not read and cannot
close the phase (Q16, for entries). A write that was cut short is nobody's
line, and the calls after it are unaffected. This guards against slips, not
intent: a sub-agent can read every file in the run.

A ticket is checked when a call starts, and nothing is held between that check
and the write. So a recording call looks again once its line is in the log,
and answers for where the line landed. Each line carries an id of its own, so
a call finds its own line and no other. A line after the agent's done line is
not read, and neither is one under a ticket that a retry replaced while the
entry was arriving: that call is rejected and says so, and its line stays in
the log where nothing reads it. A call that answers `recorded` or `withdrew`
wrote a line that is part of what its attempt hands in. The done call answers
for the log as it closed: `complete` means the phase will take those entries.

What stays open:

- A call that lands between the done call's check and its done line is in the
  closed log. If it leaves the entries failing status, the done call says the
  attempt cannot finish, nothing more is accepted from it, and the phase waits
  out its budget before the retry. That takes an agent that ran its done call
  beside another call, most likely a withdrawal.
- An agent that says it is done as its budget runs out may be replaced anyway:
  the driver acts on what it read a moment before.
- A call written as its phase closes without its agent (a reader that missed
  twice) is refused, though the adapter may already have read its line.
- A prompt file is rewritten for each attempt, at the same path. An attempt
  that reads its prompt file again after it was replaced reads its successor's
  ticket, and would write as its successor. Handing an agent the prompt's
  text, not its path, avoids that.
- Files an agent writes directly are not covered, which is all of explain's
  and teach's output: those phases still close on a file existing.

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
finish, not hidden. HUD_REVIEW_MODE, path-only invocation, queue,
re-review/engage, posting, follow-up, pinned/deep modes and definition layers
are not enabled here. Same-head reuse is supported for completed engine runs.
A failed or abandoned engine run is not restarted here either: `start` stops
and names it, and the old procedure starts the next review.
