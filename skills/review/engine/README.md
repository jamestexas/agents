# Deterministic planning core

This is the first stage-1 implementation slice, **not the review CLI**. It does
not run commands or agents, fill prompts, write a journal, inspect a real run,
or change the live skill. Its public interface is a subprocess:

```sh
node plan.mjs definition.json [later-layer.json ...] --snapshot snapshot.json
```

Success is exit 0 and one JSON object on stdout. Invalid definitions, snapshots,
journals or receipts exit 1 with stderr and no stdout; bad CLI usage exits 2.
The result is `{version: 1, append: [...], action: {...}}`. `append` is a proposed
journal transaction. The host must persist it before delivering the action.
A planner crash before that commit has no effects; repeating the same inputs
produces the same proposal. After commit, repeating unchanged inputs proposes no
new events. The host must serialize commits (compare the journal predecessor),
reconcile task IDs, and prevent duplicate execution. This planner alone does not
provide exactly-once execution or filesystem transactions.

## Snapshot

```json
{
  "version": 1,
  "run_id": "unique-invocation-id",
  "now": "2030-01-01T00:00:00.000Z",
  "events": [],
  "files": [],
  "receipt": {
    "id": "previously-offered-action-id",
    "status": "started",
    "handles": {"worker": "external-task-handle"}
  }
}
```

Omit `receipt` until an action has been performed. `files` is the host-observed
inventory of existing paths relative to its artifact root; this input is trusted,
not a replacement for checking the filesystem. All paths are lexical relative
paths without dot/dot-dot components. The host owns root resolution, symlink
checks, artifact type/readability checks, and preventing unsafe mutations.

The clock is injected explicitly, not read from the environment or wall clock.
The future adapter will translate `REVIEW_NOW` into this field. Times are UTC ISO
strings with milliseconds. A receipt may include its actual `at` timestamp,
between the offer event and current snapshot; absent `at` uses snapshot time.
Repeated receipts must be identical, including whether `at` was supplied.

Only `op: engine` events are folded here; unrelated journal records are retained
by the host and ignored. Engine events contain the complete scheduler checkpoint,
a predecessor ID and a content digest. The planner checks the chain, timestamps,
run identity and effective definition digest before proposing changes. Digests
identify records; they are not signatures or a tamper-proof boundary. The host
remains the sole journal writer. Checkpoints are intentionally simple in this
first version; no second engine state file is authoritative.

## Definition

```json
{
  "version": 1,
  "templates": [],
  "phases": [
    {
      "name": "draft",
      "kind": "task",
      "agents": [{
        "id": "worker",
        "prompt_file": "prompts/worker.md",
        "model": null,
        "effort": null,
        "files": ["output/draft.txt"],
        "owned": ["output/draft.txt", "output/notes.txt"]
      }],
      "budget_s": 1800,
      "retries": 1,
      "timeout": "stop"
    }
  ]
}
```

Later files replace same-named phases/templates **whole**, retaining insertion
order. Duplicate names within a file fail. Templates currently carry only
`name`/`path`; content loading and substitution are not implemented. The effective
definition digest pins these declarations, not the bytes of prompt files. Prompt
content snapshots must be added by the host before live use. No repo/operator
layer is enabled in the review procedure by exposing this generic loader.

Phase kinds:

| Kind | Fields / behavior |
| --- | --- |
| `task` | Named agents with prompt path, nullable model/effort, completion files and complete output ownership. Offers one batch dispatch. |
| `exec` | Literal `argv`, completion `files`, `owned`; one external process identified by the handle key `process`. Background launch. |
| `command` | Literal `argv`, `replay: safe|never`, optional `accept_exit` (default `[0]`). An internal host command, not a public model action. |
| `join` | `task` names exactly one preceding sidecar, joined once. |

Tasks/exec require `budget_s` (positive or null), `retries` (0 or 1) and
`timeout` (`stop` or `continue`). `sidecar: true` advances after its launch
receipt; it must have a later join. The default clock is dispatch receipt time;
`clock: join` starts the budget at the first join wait with missing output.
A successful sidecar is not joined early. Ready files take precedence over an
expired budget. Waits are capped at 540 seconds and the remaining budget.

Completion files must be owned. Output ownership must be disjoint across jobs
and phases, including ancestor/descendant paths, and cannot overlap a prompt.
These initial constraints intentionally exclude shared-output phases until the
review adapter gives their commands an explicit replay/ownership contract.
A new task refuses existing owned output; resuming a task uses its saved state.

## Receipts, retry and host effects

| Offered action | Receipt | Result |
| --- | --- | --- |
| `dispatch` / `exec` | `started`, handles for exactly the offered jobs | Record start, wait for files or advance past a sidecar |
| `command` | `completed`, integer `exit_code` | Advance on accepted code, otherwise stop |
| `cancel` | `cancelled` | Offer cleanup for missing jobs only |
| `cancel` | `unavailable` | Stop without deleting files or starting another worker |
| `cleanup` | `completed`, and owned paths absent in snapshot | Retry missing jobs if a retry remains, otherwise stop/continue per definition |
| launch / command | `uncertain` | Stop for external reconciliation; never blindly launch again |

`cleanup` and `command` are internal planner effects for the future host to
execute without asking a model. `cancel` is an external action. On timeout the
planner cancels only missing jobs, preserving completed jobs and their files.
The host must prove their cancellation, then remove only the offered owned
paths. No cleanup occurs in the planner. A previously completed job losing its
output during another job's retry stops the run rather than claiming success.

A `stop` includes `active` with known live task handles so the host can cancel
remaining workers before cleanup/hand-over. It does not claim those workers
were stopped. An uncertain launch may have no recorded handle; reconcile its
stable offered ID from the journal. `done` requires all sidecars to have joined.
The future host must add the generated handover and full terminal cleanup; these
core terminal actions are not the final `review.mjs` protocol yet.

For exec, the host publishes completion files only after the command exits.
This core tests file existence, not exit-marker contents; a subsequent command
must validate marker values before proceeding. It never treats a probe result
or a shell expression as executable definition code. All argv entries remain
literal strings, including spaces, dollar signs and semicolons.

## Validation and remaining integration

`node --test skills/review/test/engine.test.mjs` uses the CLI as a subprocess,
with a temporary HOME/HUD_ROOT and empty PATH. It covers replay before/after
journal commit, receipts, deadlines, sidecars, partial retries, ownership,
layering, invalid input and symlink invocation. No test imports implementation
internals, launches a model, accesses GitHub or sleeps.

This is not yet `test/harness/drive.mjs`: snapshot file inventories and receipts
are synthetic inputs. Real command execution, journal CAS/locking, snapshot
collection, prompt snapshots/binding, dynamic fan-out, conditions, recovery of
interrupted commands and the review definition remain to be connected and tested
against the stage-0 golden sequences. No golden sequence has been regenerated or
relaxed to accommodate this core.
