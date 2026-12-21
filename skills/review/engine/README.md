# Phase-boundary planning core

This is the first stage-1 building block, not the live review CLI. It does not
execute commands or agents, fill prompts, inspect real runs or write a journal.

```sh
node plan.mjs definition.json [later-layer.json ...] --snapshot snapshot.json
```

Exit 0 prints one JSON object: `{version: 1, append, prepare, action}`. Bad input
exits 1 with stderr and no stdout; bad CLI usage exits 2. The adapter applies
mechanical preparation, persists the proposed state through the existing writer,
and emits the external action. There is no new lock or launch acknowledgement.

## Snapshot and recovery

```json
{
  "version": 1,
  "run_id": "invocation-id",
  "now": "2030-01-01T00:00:00.000Z",
  "events": [],
  "files": []
}
```

The host observes file paths relative to its artifact root and injects the clock.
Only engine records are folded; other existing events are ignored by this core.
Checkpoints carry phase progress and attempts, not a hash chain or definition
snapshot. The run identity prevents accidentally mixing two invocations.

Dispatch and exec are recorded when emitted. With the record persisted, another
next waits rather than emitting the same attempt again. If the caller died
before launch, existing stale takeover supplies a new `resume_id` to restart
missing work. That value identifies the takeover event, not a dispatch receipt;
repeating it cannot restart the phase again. The planner never infers staleness.
Runs predating the engine stay on the old procedure. The former receipt-based
planner checkpoints are refused without modifying them, not migrated.

An optional `result: {phase, exit_code}` reports a mechanical command's outcome
inside the adapter. It is not an orchestrator action. Commands may be returned
again after a phase-boundary restart, as the existing procedure replays its
scripts; there is no per-command exactly-once policy.

## Definition

```json
{
  "version": 1,
  "templates": [],
  "phases": [{
    "name": "draft",
    "kind": "task",
    "agents": [{
      "id": "worker", "prompt_file": "prompts/worker.md",
      "model": null, "effort": null,
      "files": ["output/draft.txt"],
      "owned": ["output/draft.txt", "output/partial.txt"]
    }],
    "budget_s": 1800, "retries": 1, "timeout": "stop"
  }]
}
```

Later files replace named phases/templates whole, retaining order. Duplicate
names within one file fail. Templates currently declare `name` and relative
`path`; filling their content remains adapter work. No external definition layer
is enabled in live reviews by this generic loader.

| Kind | Behavior |
| --- | --- |
| `task` | Emit a batch of agents with prompt path/model/effort; wait for their files |
| `exec` | Emit literal background argv; wait for its declared files |
| `command` | Return internal argv for the adapter; accept exit 0 by default, or `accept_exit` |
| `join` | Join one earlier sidecar named by `task` |

Task/exec phases declare positive or null `budget_s`, 0 or 1 `retries`, and
`timeout: stop|continue`. A sidecar advances immediately on emission and must
have a later join. Its default clock is emission; `clock: join` starts it at the
first missing-output join wait. Every wait is at most 540 seconds. Ready files
win over an expired budget.

On the first timeout, emit another dispatch for missing jobs only, together with
`prepare: [{remove: [...owned paths...]}]`. The adapter clears those partial files
before emitting the retry, as today's procedure does. This is not a cancellation
request and needs no proof a previous worker stopped. A second miss follows
`timeout`: stop for a required phase, continue with gaps for readers or a sidecar.
The existing late-writer risk is accepted; no stronger guarantee is claimed.

Owned paths are relative and disjoint, contain completion files, and cannot
overlap prompt files. These checks keep partial-output removal scoped. The
adapter still owns actual path resolution and removal. The planner trusts the supplied
completion-path set; an adapter can derive it from files or a status command. For exec, an adapter step
must interpret the exit marker's value; existence alone does not mean success.

## Validation boundary

The subprocess tests cover emission, repeats, phase-boundary restoration, budgets,
retry, joins and definition rules. They import no implementation internals and
use no models, network or sleeps. The experimental adapter and its separate black-box tests add review-specific
steps, cassette driving, golden comparisons and caller phase-boundary kills.
See ../docs/engine.md for the remaining unsupported judgment branches.
