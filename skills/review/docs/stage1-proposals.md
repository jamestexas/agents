# Review sequencing: stage 1, proposed answers

Status: accepted. The operator merged this note unchanged (#213). By the rule
it was written under, that accepts its answers and the four recommendations
at its end; the fifth item there is a question, and it is still open. Each
answer still lands as its own change, behind the test named for it. The first
has landed: the ticket, recorded under "The rule behind several answers" with
where the code differs from the wording here. The note itself changes no
script, prompt, golden transcript or `SKILL.md`.

[engine.md](engine.md) lists what stage 1 still needs, and each item waits on a
question recorded in [stage0.md](stage0.md). This note proposes an answer to
each, says what the answer changes, and names the test that comes first. It
also records two decisions the operator made in conversation on 2026-12-26.

## Decisions already made

1. **One flip.** The adapter is finished beside the live skill, and `SKILL.md`
   changes once, at stage 2. No path moves early.
2. **At the flip, judgment stays with the orchestrator.** Stage 0 decided that
   conflict resolution and gate repair each get their own sub-agent and prompt
   (Q05, Q07). That stays the destination. At the flip the orchestrator keeps
   doing them, from the instruction it reads today, so the flip changes who
   sequences a review and not who judges. Each judgment moves to its own
   prompt later, one at a time, with live reviews to watch it. The same holds
   for the three judgments on paths this note does not cover: revising the
   post body, writing settlement records and settling a follow-up.

## The rule behind several answers

**A sub-agent hands in its work through a call that code checks, and code
writes the files.**

#187 built this as `scripts/record.mjs`. Each call carries one entry. Code
checks it against the run (the rows that agent was given, the questions
manifest, the files the run holds, the closed vocabularies), appends it to
that agent's own log, and answers with what is still open. A refused call
records nothing and says why, while the agent that knows the answer is still
running. The markdown and JSON that later phases read are rendered from the
entries. The adapter uses it for questions, readers, refute and triage.

The live skill does not. There each sub-agent writes a file in a format its
prompt describes, a script parses it afterwards, and a slip surfaces at a
gate once the agent has gone. Q05 is the same hazard one step later: the
orchestrator edits a file that a script then rebuilds.

Three gaps remained when this was written. A scratch run of the default
cassette showed the first two, and the ticket below has since closed both for
a driven run:

| Call | Result before the ticket |
| --- | --- |
| `reader-git` records a decision for row 6, which is `reader-pr`'s | refused: `row 6 is not assigned to reader-git` |
| The same process passes `--agent reader-pr` | recorded |
| `reader-git` changes its row 1 after `ready.mjs` exited 0 | recorded |

1. **The name is the caller's word.** `--agent <id>` is whatever the caller
   passes.
2. **Nothing closes.** A call is accepted after the agent said it was done,
   and after a retry replaced it. The engine's README accepts this
   late-writer risk; it is Q16.
3. **Two phases still close on a file existing.** Explain and teach write
   prose directly, and the phase closes when a file appears, finished or not.

Proposed:

- **A ticket for each attempt.** When the driver prepares a prompt it makes a
  random ticket and stores which agent, phase and attempt it stands for. The
  command in the prompt carries the ticket in place of the agent id. `record`
  and `ready` refuse a ticket whose phase is not open, whose agent has said
  it is done, or whose attempt a retry replaced. The driver keeps the ticket
  among the attempt's owned files, so the clean-up before a retry revokes it.
- **One "done" call for every sub-agent.** Explain and teach finish with the
  same `ready` call. For them it checks that the files the phase owes exist
  and are not empty, then writes the marker the phase closes on.
- **A judgment step is a task whose agent is the orchestrator.** The driver
  emits it as its own action: an instruction file, a ticket, and the same
  record and done calls. Moving a judgment to its own sub-agent later changes
  who the task names, and nothing else.

This guards against slips. It is not a security boundary: a sub-agent that can
run commands can still write any file in the run, and readers need to run
commands. It also stays a command. A tool server would spare the agent the
shell quoting and give it typed arguments, and it would be a process and a
dependency that every session must have configured before it starts. One can
be generated from the same contract later.

**Landed: the ticket**, as `scripts/tickets.mjs`, for the four agents that
record entries. It differs from the wording above in these ways.

- *The ticket is not one of the attempt's owned files.* Tickets are lines in
  one append-only file, and the newest line for an agent is its ticket. A
  retry replaces a ticket by issuing the next one. The driver prepares the
  retry's prompt before it clears the old attempt's files, so a ticket kept
  among those files would be removed as soon as it was issued; and a log that
  keeps the replaced ticket can tell a late caller that it was replaced.
- *Saying done is a line in the agent's own log,* under its ticket, and no
  longer a marker file. A marker is one file that two attempts can write, so
  a replaced attempt's late call could overwrite the retry's. Nothing
  overwrites a line.
- *Every line carries its ticket, and only the current ticket's lines are
  read.* Refusing a call covers a caller that is checked after the retry. This
  covers one that was checked just before it and writes just after.
- *The done line closes the log.* Nothing written after it is read, so what a
  finished agent handed in is the same for every reader, whenever it reads. An
  independent review of the first version found why this is needed: the
  driver checked status in one read and rendered from another, and a
  withdrawal that landed between the two closed the phase on entries that no
  longer passed.
- *A recording call looks again after it has written.* Its ticket is checked
  when it starts, and its entry may be a long time arriving, so it answers for
  where its line landed: rejected when that is after the done line, or under
  a ticket replaced meanwhile. Each line carries an id of its own, so the
  call finds its own line and not another that reads the same.
- *The done call is not refused once its agent is done.* Run again, it changes
  nothing and gives the same answer, and so does asking for status. Only
  recording is refused.

One case found on the way: when a required phase misses twice the planner
ends the run and leaves the phase marked as running, so "the phase is open"
is not enough to accept a call. A ticket is also refused once the run has
ended.

What stays open is listed in [the adapter contract](../adapter/README.md).

### The contract is review's; the recorder need not be

The planner (`engine/`) knows nothing about reviews. It has phases, agents,
files and budgets, and later definition files replace named phases whole. The
entry contract is the opposite: `scripts/entries.mjs` holds review's four
roles, eight verbs, their fields, the checks and the renderers in one file of
426 lines. A different pipeline cannot use `record.mjs` without editing it.

Proposed, as a reorganisation with no change in behaviour: `record`, `ready`,
the wait and the renderer take the contract from the skill's definition. A
contract is one module with four exports: the verbs each role may record, the
check for one entry, what a role still owes, and the renderers. Review's
contract moves into its own file unchanged, and the entries tests pass
untouched. Someone else's review layers its own contract the way it layers
phases. `skills/implement` is the natural second user: its gates are
artifacts the model vouches for today (beads filed, research written, a
mutation check recorded, the self-review clean).

The flip does not need this and it does not shorten `SKILL.md`. It needs no
live reviews, so it can land whenever it is wanted.

## Proposed answers

### Q01: a bare PR number

- **Today.** `review-evidence.sh --pr N` takes the repository from the
  clone's `upstream` remote, else `origin`. The adapter stops on a bare
  number.
- **Proposed.** The driver accepts `N` and resolves the repository by that
  same rule, from `--repo-dir` or the current directory, through one helper
  that both callers use. A clone with neither remote stops before a run
  starts.
- **Test first.** A clone with both remotes resolves to `upstream`; with
  neither, `start` stops and creates nothing.

### Q01: a local path, with no pull request

- **Today.** The evidence script supports it (`--path DIR --base REF --head
  REF`) and its tests cover it. Nothing after it does: `state.mjs init
  --pending` exits 2 without `pr=<owner/repo#N>`, the note's folder is named
  for a PR number, and `SKILL.md` gives path mode one sentence.
  `skills/implement` invokes it in its P4, so how such a run is handled is
  the model's own choice each time.
- **Proposed.** The driver takes the same three flags and refuses a bare
  directory with that usage line. A path review is scratch work. It goes to
  the temporary destination and never the HUD tree, it is never posted, and
  its run directory is named for the repository directory and the head
  commit. `state.mjs init --pending` gains a form for a run with no PR.
- **Changes.** `implement` P4 names the flags. The scripts that assume a PR
  are found by the test below, not listed here.
- **Test first.** The default cassette driven in path mode to a checked note.

### Q09: `HUD_REVIEW_MODE`

- **Today.** The HUD loop sets it to the mode it also fills into `{mode}` in
  the act's command: `fast`, `full`, `followup`, `--engage --fresh`, or the
  operator's own `vars.mode`. `SKILL.md` reads it for `followup` only, and
  `followup` from any source (the flag, the bare word, the variable) wins
  over the mode flags. The adapter stops on the flag, ignores the variable,
  and reads the bare word as the operator's question: `start <pr> followup`
  begins a full review.
- **Proposed.** Keep the skill's behaviour. The arguments are the
  instruction. The variable selects the follow-up and is otherwise ignored.
  Until the follow-up is driven, the driver stops on all three forms.
- **Test first.** The bare word and the variable each stop before a run
  starts. With the variable set to `fast` and no mode in the arguments, the
  run resolves its mode as if the variable were unset.

### Q03: when teach is complete

- **Today.** Three statements disagree. The wait table says
  `work/summary.md`. Phase 6 waits for `summary.md` and `post.md`. The prompt
  writes four files. Resume (`resumePlan`) reads the phase as closing once
  `summary.md` exists, and no gate requires the other three, so a teach agent
  that died after writing `summary.md` resumes as finished: the note has no
  impact section and no explanation, and there is no post body. The adapter
  waits for the two files, as the transcripts record.
- **Proposed.** Teach is complete when it has made the done call, which
  checks all four files. Resume uses the same test. `PHASE_OUTPUTS.teach`
  stays `summary.md`: it names the file the output record counts.
- **Changes.** The generated teach and explain prompts gain the done call;
  the live templates stay as they are until the flip. The transcripts' teach
  wait names the marker.
- **Test first.** A run holding only `summary.md` re-dispatches teach.

### Q04: reader groups

- **Today.** The prose asks for up to three groups by the evidence a row
  names, none holding more than half the rows, an oversized group split by
  file. The adapter balances rows across `reader-git`, `reader-probes` and
  `reader-pr`, preferring the kind each row names, with at most
  `ceil(N / min(3, N))` rows each.
- **Proposed.** Accept the adapter's rule. It meets the prose's stated
  purpose, that no reader holds most of the ledger. It is deterministic, and
  it reproduces the reviewed 2/2/2 split. Keeping rows about one file
  together stops being a requirement: it saves reading, and whether it
  changes what readers find is a question for an eval.

### Q04: invariant skills

- **Today.** "An invariant skill whose description names a touched path" gets
  a line appended to one reader's rows. Nothing in this repository marks a
  skill as one. The orchestrator decides from the skills its session lists.
- **Proposed.** At the flip it stays a judgment: a task for the orchestrator,
  given the touched paths and the reader groups, that records which skill
  goes to which reader, or none. The hand-over lists what it recorded. Later,
  a pack names the skills that apply to the paths it matches, and the task
  becomes a lookup. Packs are already layered, trusted and matched by glob.
- **Test first.** The recorded line reaches that reader's prompt and no
  other.

### Q05: a row two readers answered

- **Today.** The orchestrator rewrites the cell in `work/ledger.md`. Phase 4
  runs `merge-decisions.mjs` again, which rebuilds every cell from the reader
  files and restores the conflict. The adapter stops the run on any conflict.
- **Proposed, for default and light mode.** With entries a row has one
  reader, and `record` refuses a decision for a row that is not the caller's.
  A conflict then needs a call under another agent's name, which the ticket
  closes, or a file written around the command. The stop stays, for both.
- **Proposed, where a row has several readers by design** (deep mode's reader
  per dimension). The resolution is an entry, `resolve {row, decision,
  candidate}`, recorded by whoever judges and kept beside both answers. The
  merge applies it on every run, so it survives phase 4, and the row's
  candidate comes from the resolution.
- **Test first.** The regression stage 0 asked for: a resolved conflict and
  its candidate survive the later merge. It lands with the merge change,
  apart from the adapter.

### Q07: repairing a failed gate

- **Today.** "Fix what each line names in the run's own files and run it
  again; never change a verdict or a finding to pass it. After two attempts,
  finish anyway." Render runs before check and not again, so a repaired
  summary can pass the gate while the note keeps the old text.
- **Proposed.**
  - One repair and two checks, as the reader-miss transcript reads it. A gate
    that still fails is recorded by `finish` and shown.
  - Only teach's four prose files may be repaired. The driver copies every
    other file under `work/` aside before the repair and puts back any that
    changed, naming it in the hand-over. That covers
    `work/settlements.json`, which teach also writes and the verdict reads.
    The rule against changing a finding then no longer rests on the
    orchestrator obeying it.
  - Render runs again before the second check when a repair changed a file
    the note embeds.
  - Nothing is offered for a row no reader answered, as the transcript says.
- **Changes.** Narrower than today's prose, which lets the orchestrator
  correct a claim's citation by hand. `record` already refuses a claim that
  cites a run file the run does not hold.
- **Test first.** A summary missing its Unverified section is repaired and
  the note carries the repair. An edit to `findings.json` during a repair is
  gone at the second check. The reader-miss transcript is unchanged.

### Q10: the postable list on light and zero-candidate runs

- **Today.** Phase 5 runs `postable.mjs`, and light and zero-candidate runs
  skip phase 5. The teach prompt builds the verdict line and two sections
  from `work/postable.json`. Within a run no script reads that file: render,
  verdict, check and post each classify the findings in memory.
- **Proposed.** Run `postable.mjs` before teach on every path that has a
  teach phase. No gate changes. Teach gets the file its prompt already names.
- **Changes.** One command added to `light.json` and `zero-candidates.json`,
  called out in the pull request that makes it.
- **Test first.** Both paths write the file before teach is dispatched.

### Q16: a late writer after a retry

The ticket answers it for entries: the replaced attempt's ticket is refused,
so its calls cannot race the retry's. Files an old worker writes directly
(teach, explain) stay exposed until the retry's own done call. The driver
removes the phase's files before the retry, as today.

Landed for entries, with one addition: a call that was checked before the
retry and writes after it is not read either, because its line carries the
replaced ticket.

## What this note does not answer

- **Stage 1b**: full re-review, prior-only, engage and several PRs, with
  their questions (Q11 to Q15). The transcripts exist. The answers are the
  next note. What review practice says about that round, and where the skill
  differs from it, is in [second-round.md](second-round.md).
- **Paths with no transcript**: posting, follow-up, pinned head and deep
  mode, about a third of `SKILL.md` by words. Each needs a reviewed
  transcript before it is driven, as stage 0 wrote for the rest.
- Every other question stands as stage0.md and engine.md record it. The done
  call would also close Q22, a stale `explain.md` satisfying a new run's
  wait; that fix still lands apart, behind its own regression.

## Order

1. This note's answers, each behind its test. The ticket goes first: it
   changes the command in every sub-agent's prompt, and that should go live
   once.
2. Stage 1b.
3. Transcripts, then driving, for posting, follow-up, pinned head and deep.
4. Stage 2, the flip. It needs the operator's authorization, and it is the
   only step that needs live reviews.
5. After the flip: judgments move to their own prompts one at a time, and
   the pack key for invariant skills.

`SKILL.md` does not get shorter until step 4. The contract reorganisation is
independent of all five.

## Found while writing this

Two things in the experimental adapter. Neither is live.

- `start <pr> followup` begins a full review with `followup` as the
  operator's question. It is the word the HUD loop passes for a follow-up.
  Q09's answer covers it.
- With no `gh` on the path, `start` exits with a TypeError where it means to
  go on without knowing the head. It needs its own regression and fix.

## For the operator to decide

1. **Path reviews are scratch work, never in the HUD.** Recommended. The
   alternative files them in the HUD tree under a key that is not a PR
   number, which is a HUD change.
2. **One repair, not two.** Recommended, as the transcript reads.
3. **Repairs limited to teach's files.** Recommended.
4. **Explain and teach get the done call.** Recommended. It adds one
   instruction to two prompts.
5. **Are invariant skills in use today?** If they are, the pack key is worth
   doing before the flip. If not, the judgment task is enough.
