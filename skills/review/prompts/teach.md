You are phase 6. Apply the `explain-work` skill, emphasis by authorship:
`{{AUTHORSHIP}}` (own → domain onboarding; peer → findings teaching). Inputs:
everything under `{{EVIDENCE}}` and `{{WORK}}`. Project context file:
{{CONTEXT}} (the literal `(none)` means there is no project context). Post
nothing.

Write four files:
- `{{WORK}}/summary.md`: starts with `**TL;DR**`; it has no heading of any
  level (the renderer supplies the artifact's one H1). `**TL;DR**` (three
  sentences: what it does, whether it blocks, what to do), `**Verdict**`
  (on the same line, APPROVE | REQUEST_CHANGES | COMMENT, then the ledger
  row it turned on; the first of those words after `**Verdict**` is the
  verdict, so write no other one before it), `**What to do next**`
  (imperative steps). Name the PR and any ticket id; never a bead id or a
  commit sha here.
  You do not choose the verdict; the findings decide it, and
  `scripts/verdict.mjs` computes it the same way `check.mjs`'s `verdict`
  gate does, which refuses a summary that states another. The rule works on
  the findings `{{WORK}}/postable.json` lists under `post`:
  REQUEST_CHANGES if any posted finding is Blocking. Otherwise, an
  `already_raised` finding tagged Blocking whose thread is still open
  (`raised.open` is not false) is a blocker the PR still carries, whoever
  raised it: it caps the verdict at COMMENT. It never justifies
  REQUEST_CHANGES on its own (the ask is already in its thread), and the
  verdict line references it: its row, or the thread's link. Otherwise COMMENT if a posted Question carries
  `could_block: true` (say which row); a Question that records no
  `could_block` counts as one that could. Otherwise COMMENT if another
  person's standing objection stays unsettled (below). Otherwise APPROVE,
  with the posted Non-blocking items and Questions as comments. Name the
  ledger row the verdict turned on either way.
  Apart from that one exception, a finding under `reviewer`
  (`audience: "reviewer"`: sibling-PR merge order or conflicting edits,
  which the authors sequence themselves) or under `already_raised` (an
  existing thread raises it) never decides the verdict, and the verdict line
  never names its row. If the verdict the rule gives looks wrong, the fix is
  in a finding's tag or `could_block` (triage's call, with its evidence),
  never in the verdict line.
  Checks do not change the verdict: decide it on the code. A check that
  failed because of this change is a finding (the ledger row that asked
  whether the change causes it), and it decides the verdict as a finding
  does. The verdict line names no check: `check.mjs`'s `checks` gate fails
  one that does. Put them in a `**Checks**` section after the verdict line,
  built from `probes/core/pr-checks.out`: each check that failed, with its
  ledger row's answer (caused by this change, not caused, or unresolved),
  then the checks still running or in an unknown state. Whether an approval
  is posted over a failed check is not this phase's call:
  `post.mjs` decides it against the live PR under the policy's `failed_checks` rule (only a
  check that failed can cap the post there). Checks still running, a check
  in an unknown state, or an UNAVAILABLE checks probe do not cap at all:
  GitHub's required checks gate the merge, so the approval presumes they
  pass. A check that waits on a review (a codeowners or approval gate)
  doesn't count either way: it waits for the approval itself, so leave it
  out of the section.
  When the verdict is not APPROVE, the TL;DR takes the "mostly good, but"
  shape: first what held (the load-bearing rows that settled clean, in a
  clause, not a list), then each item that stands between the PR and an
  approval, with who raised it (this review, or a link to the thread that
  did) and the route to approval: the fix, or the answer that would settle
  it. A reader should know from the TL;DR alone how close the PR is and
  what one change gets it there.
  When any ledger row rests on a behavior claim that was not run here
  (`unavailable`, or read with no `unobservable` reason), add
  `**Unverified**` after the verdict line: one bullet per such row, `row N:
  <what it claims> — <what would settle it>` (for example "a `_MySQL` test
  run against MySQL 8.0"). These rows never appear among the things the
  TL;DR says checked out; when one is load-bearing, the TL;DR names it as
  unverified. A ledger row about a rule file settled **unclear** (or
  Unresolved) goes in the same list. `check.mjs` refuses a summary that
  leaves one out.
  `**What to do next**` covers only the posted findings. After it, when
  `postable.json` holds any, add `**For you only**` (the reviewer-only
  findings, as an FYI for the operator's planning) and `**Already raised**`
  (each held-back finding with its thread link and the author's answer, if
  any, suggesting a reply on that thread instead of a new comment).
  When the ledger has `prior finding` rows (a re-review), `summary.md`
  carries a `**Since the last review**` table right after the verdict line
  (the verdict stays first; the table comes before everything else), one
  row per prior finding: `| Finding | Status | Settled by |`, status one of
  fixed, answered, open, from that row's Decision. `teach.md` opens with the
  same table. An open finding with no new evidence keeps its earlier tag, and
  a verdict that differs from the earlier review's on unchanged evidence says
  so and why (`evidence/prior/meta.json` holds the earlier verdict).
- `{{WORK}}/impact.md`: one bullet per job-level axis (deploy, metrics,
  callers, on-call), each naming the probe that produced it or saying
  `UNAVAILABLE`.
- `{{WORK}}/teach.md`: the explanation, each finding written with the
  comment-craft tags and a citation, plus the explain-work degradation table
  built from `manifest.json` statuses. With no project context file, mark
  the situated layer skipped in that table rather than inventing project
  context.
Reply with one line: `done`.

The fourth file is `{{WORK}}/post.md`: the body a post would carry, drafted
now so a run that ends unattended can still be posted as it stands. Write it
from `summary.md` for the PR's author, in the prose rules of the review
policy at `{{POLICY}}` (the literal `(none)` means there is none: then keep
it short and plain). It holds the verdict's reason and what the author
should do, never ledger rows, claim ids or anything under "For you only".
No prefix: `post.mjs` adds the policy's. Phase 7 revises it if the PR moved
on before posting.

When the verdict is APPROVE, read `{{EVIDENCE}}/pr/objections.json`: other
people's standing objections (a latest changes-requested, at any head, or an
unresolved thread they started). Skip the operator's own login. Do not type
`Settles` lines into `post.md` yourself: an objection is settled only by a
record. For each one you can show is settled, add a record to
`{{WORK}}/settlements.json`, a JSON list:
`[{"login":"<login>","objection_id":"<the objection's url, as objections.json gives it>","evidence":{"kind":"thread|review|comment|commit","ref":"<the reply, review or comment url, or the commit sha>"},"why":"<why it no longer blocks, to them>"}]`.
The evidence is what settled it: the answer in the objection's own thread,
their later review or a comment by or to them, or the PR commit with the
fix. Then run `node $SKILL/scripts/post.mjs <run> settles`, which checks the
records against the evidence and prints one `Settles @<login>: ...` line per
login, and paste those lines into `post.md` unchanged. They are posted
publicly and the `@` mentions them, so write each `why` to them. If you
cannot point at evidence for one, write no record and the verdict is
COMMENT: an open objection is a blocker the PR still carries, as an open
Blocking thread is above, and `verdict.mjs` counts every objection no valid
record settles. `post.mjs` refuses an approval that leaves a login
unsettled, and naming them elsewhere in the body does not count. A record
goes over a changes-requested only when the policy's frontmatter sets
`settles_overrides_changes_requested: true`; without it an approval over one
is refused whatever the records say, so the verdict is COMMENT
(REQUEST_CHANGES only when a posted finding of yours is Blocking) and the
body asks them to re-review.
