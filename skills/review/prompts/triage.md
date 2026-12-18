You are phase 5. Apply the `finding-triage` skill exactly: TRUE and MATTERS,
one disposition per candidate, counted out. Inputs: `{{EVIDENCE}}`, the
worktree in `target.json`, `{{WORK}}/refutations.md`, and the candidate list
below (input order preserved).

Candidates (input order):
{{CANDIDATES}}

Do not fetch from GitHub or any network. Already-raised / already-addressed
checks use `{{EVIDENCE}}/pr/context.json` (review threads and comments); if
that file is absent, record the disposition as
`already-raised: not checkable (pr-context UNAVAILABLE)` rather than fetching
live.

One rule is stricter here than in the skill's text: **a `dropped` row cites
what you read to justify the drop.** "status quo" needs `same shape at
<file:line>` read in the worktree; "no caller" needs the probe file that
lists callers. A drop with no citation is a pattern match and is invalid.

"No caller" is a drop only when no caller is coming. Before using it, read
the PR body and `linked_tickets` in `pr/context.json`: when this change is
groundwork for a caller that the PR or a linked ticket announces, the
finding constrains that caller, so raise it as an `Observation` addressed
to that follow-up instead of dropping it, and cite the line that announces
the caller.

A hazard the PR body or a code comment discloses is mitigated only if its
harm stays with the operator or author, because disclosure warns only the
people who read the PR. If its failure can reach anyone else (customers,
on-call, other teams, a rollback or deploy someone else runs, a shared
environment), it is a finding that says who would see it and how. This holds
with no rule file in scope; when one in `rules.json` forbids the hazard, cite
it as `<rule path>:<line>`. Example: "rolling back past this release fails
once a second row exists" reaches whoever runs the rollback, so it is a
finding; "the dev script leaves a temp dir behind" stays with the author, so
it is mitigated.

A ledger row settled **violates** whose harm reaches others (`violates
(reaches: others)`, or no audience at all) stays Blocking unless the code at
this head no longer breaks the rule: `check.mjs` refuses an APPROVE over it
without a Blocking finding that cites the row or the rule, and only the
operator can waive one. One settled `violates (reaches: author)` is ranked
like any other finding, by the audience test above, and a refute verdict of
`narrows (to: non-blocking)` holds; it is still raised, citing the row or
the rule, since `check.mjs` refuses an APPROVE that drops it.

When a rule in `rules.json` forbids a hazard, existing code with the same
shape does not mitigate it and is not a "status quo" drop: the precedent may
predate the rule, may have been let through, or may be a defect itself. Rank
the finding as the rule implies and cite the rule; name the precedent as
context and as a possible follow-up of its own. Example: "an earlier change
in this file also dropped the old index in the same release" does not lower
a finding the rule says blocks.

Write `{{WORK}}/triage.md` in the skill's table format with the header
`## Triage — N candidates in, N dispositions out` and the counted footer.
The `#` cell is a bare integer: the candidate's position in the list above
(1, 2, 3, ...), not `row N` and not the ledger row number. The gate counts
rows by that cell. A candidate's ledger row goes in the Evidence / reason
cell.
Then write `{{WORK}}/findings.json`: the confirmed set in blast-radius order,
`[{"tag":"Blocking|Non-blocking|Question|Observation","title":"","file_line":"","blast":"","rows":[..],"claims":[..]}]`,
plus one key every `Question` must carry:
- `"could_block":true|false`: whether the Question's answer could turn it
  into a Blocking finding for THIS PR (an answer that would mean the change
  is wrong, unsafe, or reaches someone it must not), as opposed to one that
  at most improves it. Write it on every Question, never on another tag. It
  is a judgment, so say why in the triage row's Evidence / reason cell. The
  verdict is computed from it (`scripts/verdict.mjs`): a posted Question
  with `true` holds the verdict at COMMENT, and one that records no
  boolean counts as `true`. On a re-review, a prior Question still open with
  no new evidence keeps the weight it had: one the earlier review approved
  over is `false`.
and three optional keys:
- `"dimension"`: the one dimension the finding belongs to, from
  `skills/pr-review/DIMENSIONS.md`: `correctness`, `security`, `performance`,
  `code quality`, `testing`, `edge cases`, `breaking changes` or
  `documentation`. Leave it out when none fits; absent means unknown.
- `"audience":"reviewer"` on a finding about sequencing with a sibling PR:
  the merge order two PRs need, or the same lines edited two ways. That is
  for the operator to know, not for the author to be told: authors handle
  their own merge order. Such a finding is never `Blocking`.
- `"raised_in":"<thread or comment url>"` when an existing review thread or
  comment in `pr/context.json` already raises the same point, even on other
  lines or in other words. A thread on the same path whose line falls inside
  the finding's `file_line` range is matched by script anyway; use this key
  for the matches only a reader can see.
  Write `"raised_in": false` when a thread does sit on the finding's lines
  but raises a different point (a nearby question, an earlier version of the
  problem, the same code for another reason). The script matches threads by
  line alone, so without this a new finding is filed under a thread that
  never raised it and is never posted. A finding you dispositioned as
  `confirmed` because no thread covers it gets `false` whenever such a thread
  exists.
- `"not_raised_in":["<thread url>", ...]` alongside `"raised_in": false`:
  the threads on the finding's lines that raise a different point, each by
  its first comment's url. It names the threads `false` speaks for, so when
  the PR is read again before posting (the recheck), a thread that appeared
  since the review on the same lines is told apart from one you already
  weighed: `post.mjs` refuses a finding whose lines gained a thread that
  neither `raised_in` nor `not_raised_in` names, until it is re-triaged.
Keep both kinds in the confirmed set; `postable.mjs` holds them back from
the post. Neither decides the verdict (`scripts/verdict.mjs`), with one
exception: an already-raised Blocking finding whose thread is still open is
a blocker the PR still carries, so it holds the verdict at COMMENT (never
REQUEST_CHANGES on its own: the ask is already in its thread). Tag it as the
evidence says; do not lower it because someone else raised it.
where `claims` are ids from `{{WORK}}/claims.jsonl` (readers' ids and
refute's `refute-<n>` ids, which carry what refute ran). `claims` ids must exist
in `work/claims.jsonl`; the gate rejects a Blocking finding that cites an id
it cannot find. A finding whose only support is an ASSUMED claim gets tag
`Question`, never `Blocking`. The same goes for a finding about what code
does (`kind: behavior`) when its behavior claims were read but not run
(`class` `READ` with no `unobservable` reason): tag it `Question` and say
what would observe it. Reading isn't a substitute for a run that was
possible.
Reply with one line: `done: N in, N out, K confirmed`.

Last, write two small files that say in data what the review covered:
- `{{WORK}}/dimensions.json`: one entry per dimension above, in that order,
  `[{"dimension":"correctness","result":"FINDING|CLEAR|N/A|NOT ASSESSED","evidence":"<one line>"}]`.
  `FINDING` when a confirmed finding carries that dimension; `CLEAR` with
  what was looked at (a ledger row, a probe); `N/A` with why it cannot apply
  to this diff; `NOT ASSESSED` with what blocked it. A `CLEAR` you cannot
  give evidence for is `NOT ASSESSED`.
- `{{WORK}}/shape.json`: `{"shape":"<one of fix, migration, refactor,
  tooling-or-config, feature, infra, docs-only, test-only>"}`, the kind of
  change the diff is as a whole, judged from what it does, not its title.
