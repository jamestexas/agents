# Token-free file replay

These two commands replay synthetic files. They do not select phases, fill
prompts, run a model, fetch evidence, or interpret the golden sequences.

```sh
node skills/review/test/harness/fake-evidence.mjs <cassette-directory> <run-directory>
node skills/review/test/harness/fake-agent.mjs <agent-id> <cassette-directory> <run-directory>
node --test skills/review/test/harness.test.mjs
```

Use a **temporary run directory**, never a real HUD run. The black-box test
creates a temp HOME/HUD_ROOT and puts a fake `gh` alone on PATH. It passes no
credentials or model environment to subprocesses. All scripts use Node stdlib.
No test sleeps: every `await.mjs` call in the replay sees files already present.
The existing suite's wait tests still exercise its real timer separately.

`cassette.json` has `version: 1`, `agents: {id: {files: [...]}}`, and
`evidence: {exit: 0, files: [...]}`. A file entry has a cassette-relative `source`
and run-relative `target`. The explain agent alone uses `scope: "pr"` and
`target: "explain.md"` to write beside the run. No path substitution occurs in
file contents. Paths must be relative without dot/dot-dot segments; declared
source/destination descendants cannot be symlinks. These are trusted local test
fixtures, not a sandbox for arbitrary third-party cassettes.

An explicit `files: []` simulates an agent that leaves no output. Unknown IDs
are errors, so a typo cannot silently simulate a dead agent. Repeating a call
replaces, never appends, the same files. Files are validated/read before any is
published, and each write uses a temporary sibling followed by rename; this is
per-file atomicity, not a transaction across the whole set. The caller owns
clearing partial files before retry; an empty agent does not delete earlier
outputs.

Success prints one JSON line (`agent`/`written`, or `exit`/`written`). Invalid
input or replay failure exits 1 with stderr; bad CLI usage exits 2. Evidence
writes its `evidence.exit` marker after its files and exits with the cassette's
exit code; a valid failure cassette can therefore report a nonzero script exit.

The default cassette is derived from `fixtures/good`: its finding, three
candidates, triage and teaching artifacts are retained, with three more ledger
rows for an explicit 2/2/2 reader partition. Evidence placeholders are expanded
to synthetic files; the unavailable deployment and deep-skip questions carry
manifest tags; reader/refute claim IDs have the prompt's naming shape; triage
adds the dimension sweep and shape. Each reader's claims are on its own rows
(`reader-probes-1` settles row 4), and refute gives every candidate a verdict, as
`record.mjs status` requires. The call-order claim is a claim about the
synthetic diff text, not a claim that code was executed. No production HUD data
was read or copied. Paths, authors, head and repository are synthetic.

`harness.test.mjs` replays the default cassette through the **existing** state,
manifest, merge, early-signal, postable, render, check and focus-map commands. It
asserts the final verdict, recorded outputs/gates and artifacts, then removes
one reader's decision and proves the ledger gate fails. That fixed test remains the independent legacy baseline. The experimental
`drive.mjs` below exercises the new adapter separately.

## Experimental adapter driver

`node test/harness/drive.mjs <shape> <temporary-directory>` drives the public
review CLI with fake gh and isolated HOME/HUD_ROOT. Structured phases use
`fake-entries.mjs` and the entries fixture. It acts as a real agent must: it
takes its two commands from the prompt the driver prepared for it, the ticket
in them included, records each entry through record.mjs, and runs
`adapter/ready.mjs` last. It builds no command of its own, so a prompt that
stops carrying a working command fails every driven test. Explain/teach use
the file cassette. Shape-specific prose is in cassettes/variants.json.
The driver writes result.json containing actions, final state, check text and
review.md. It never executes the emitted evidence argv against GitHub.

The tests compare external action order, agent IDs/models/effort/prompt paths
with the original sequence files. The four ordinary shapes also compare
mechanical command order. Already-ready waits are omitted from this projection;
missing-output tests advance REVIEW_NOW without sleeping. The default result
oracle was captured from the independent stage-0 script replay, after #187's
shared cassette corrections, not from the adapter. Timestamps and paths are
normalized for comparison.

`--kill <phase>/dispatch` and `--kill <phase>/closing` kill a caller process
with SIGKILL at the phase boundary, once next has handed it an action; the
action dies with it and is never read back. Every next is a fresh subprocess.
Both sides recover as a new caller would: `start` again, through state.mjs's
existing stale takeover (the test sets its stale threshold negative instead of
sleeping). That call must itself return the lost work; a wait would only reach
the same end later through the budget's retry. The launches the callers acted
on are then compared with the default golden, so a kill may neither repeat nor
skip one. The exception is `pending/closing`: a run stale in pending is
abandoned and started again (resume-pending.json), which runs evidence twice.
Standalone resume shapes additionally assert their golden action projection;
the evidence case restores the actual journal prefix before questions opens.
These tests do not claim recovery at every internal instruction, a kill inside
next, or cancellation of old agents.

The generic engine is unchanged. The remaining judgment branches (notably
gate repair) are recorded in docs/engine.md; action projection is not a claim
that each unresolved prose operation in a golden has been implemented.
