# The second round: what review practice says, and where this skill stands

Status: reference and proposals, written at the operator's request. It changes
no script, prompt, golden transcript or `SKILL.md`. It is background for
stage 1b (re-review, prior-only, engage) and for the follow-up path, both of
which [the stage-1 note](stage1-proposals.md) leaves to the next note. Nothing
under "Proposals" is decided.

The round in question: a review was posted, the author fixed some findings,
declined others, and asked for review again. The reviewer owes three things:

1. confirm what was addressed;
2. put what was declined in front of whoever decides;
3. say whether the change, as it now stands, is good to go;

and has to do it without reviewing everything again and without losing sight
of the whole.

That round is well documented. No source describes it as one procedure, but
each piece is stated somewhere in so many words, and the sources agree more
than they differ. Where they differ, it is on four settings that each project
chose for itself: who may accept a decline, when an earlier approval survives
an update, what a comment with no label means, and how much rework calls for
a full review. The full research, with every source, is in
[research/second-round-practice.md](research/second-round-practice.md).

**How to read the quotations.** A quotation with a plain link was checked
against the linked file, or against the copy of it the research saved. One
marked *(search excerpt)* came back from a search tool for a page this
research could not open, and its wording is not confirmed: one such excerpt,
since opened, had been garbled. Several inspection sources were read in
third-party copies, linked as read. The IEEE 1028-2008 clauses were read as a
doctoral thesis reproduces them, with their clause numbers.

## What practice says

### 1. The second round is a verification, by someone other than the author

It is not a second review. It checks two things about each fix: that it
works, and that it broke nothing else.

- Fagan's follow-up step: "Verification by the inspection moderator or the
  entire inspection team to assure that all fixes are effective and that no
  secondary defects have been introduced" *(search excerpt)*, and the reason
  it exists: "approximately one of every six fixes are themselves incorrect,
  or create other defects" *(search excerpt)*.
  [Fagan 1986, scan](https://www.scribd.com/document/519317356/2-Advances-in-Software-Inspections)
- IEEE 1028 names the verifier: "Accept with rework verification. The
  software product is to be accepted after the inspection leader or a
  designated member of the inspection team (other than the author) verifies
  rework."
  [IEEE 1028-2008, clause 6.5.6.5, as reproduced in Kelemen 2013](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/1401/1401.0503v1.pdf)
- Git's reviewing guidelines: "After a series is rerolled in response to your
  or others' review, make sure to re-review the updates. If you are happy with
  the state of the patch series, explicitly indicate your approval".
  [git: ReviewingGuidelines](https://raw.githubusercontent.com/git/git/master/Documentation/ReviewingGuidelines.adoc)
- LLVM puts completeness on whoever approves: an unqualified approval means
  "ensuring that all feedback has been addressed and that all other reviewers
  will almost surely be satisfied with the patch being approved."
  [LLVM: CodeReview](https://raw.githubusercontent.com/llvm/llvm-project/main/llvm/docs/CodeReview.md)

### 2. Whether to verify or to review again is a rule about how much changed

The form of the second round is fixed in advance, not chosen on the day.

- "If more than 5 percent of the material inspected has been reworked, then
  the team must reconvene for a 100 percent reinspection."
  [Schach, stating Fagan's rule](https://github.com/cpske/ISP/blob/08446ecc8cc0b37f48666e72825b05136b0d2809/resources/Code-Reviews-Schach.pdf)
- "If a significant fraction (say, 10 percent) of the work product was
  modified, an additional inspection may be required."
  [Wiegers 1995](https://github.com/cpske/ISP/blob/08446ecc8cc0b37f48666e72825b05136b0d2809/code-review/Improving%20Software%20Quality%20through%20Inspections.pdf)
- When it is reviewed again: "At a minimum, a reinspection shall examine the
  software product areas changed to resolve anomalies identified in the last
  inspection, as well as side effects of those changes."
  [IEEE 1028-2008, clause 6.5.6.5, as reproduced in Kelemen 2013](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/1401/1401.0503v1.pdf)
- "Rebasing is fine and often necessary, but changes in functionality
  typically require re-review."
  [Rust compiler team](https://raw.githubusercontent.com/rust-lang/rust-forge/master/src/compiler/reviews.md)

No source gives evidence for 5 or 10 percent. They are round numbers. The
part that carries over is the shape of the rule: the changed areas and their
side effects, widened to everything when the change is large or adds
behaviour.

### 3. Every finding ends in an explicit, recorded answer from a small set

- "This does not necessarily mean making every change that was suggested, but
  an explicit decision must be made about how each issue or defect will be
  dealt with."
  [Wiegers 1995](https://github.com/cpske/ISP/blob/08446ecc8cc0b37f48666e72825b05136b0d2809/code-review/Improving%20Software%20Quality%20through%20Inspections.pdf)
- "Suggestions can be addressed in one of three ways: adopt it immediately
  ("Done."), defer it to a subsequent change (TODO with a bug #) or push back
  with additional information."
  [Chromium: cl_respect](https://raw.githubusercontent.com/chromium/chromium/main/docs/cl_respect.md)
- "Think of each review comment like a ticket: you are expected to somehow
  "close" it by acting on it, either by implementing the suggestion or
  convincing the reviewer otherwise."
  [Go: contribute](https://raw.githubusercontent.com/golang/website/master/_content/doc/contribute.html)
- "You must respond to those comments; ignoring reviewers is a good way to
  get ignored in return."
  [Linux kernel: submitting-patches](https://raw.githubusercontent.com/torvalds/linux/master/Documentation/process/submitting-patches.rst)
- What was left out is said, not left to be found: "If a new patch does not
  address all outstanding feedback, the author should explicitly state that
  when updating the pull request."
  [LLVM: CodeReview](https://raw.githubusercontent.com/llvm/llvm-project/main/llvm/docs/CodeReview.md)
- "Later" counts only with something to find it by: "the developer should
  file a bug for the cleanup and assign it to themselves so that it doesn't
  get lost."
  [Google: handling pushback](https://raw.githubusercontent.com/google/eng-practices/master/review/reviewer/pushback.md)

So the answers are three: done, deferred to something tracked, or declined
with a reason. Silence is the one answer no source accepts.

The tools mostly do not hold that answer. Of those read, only Azure DevOps
gives a declined comment its own states (`wontFix`, `byDesign`, beside
`fixed`); Gerrit has an "Ack" reply. On GitHub, GitLab and Phabricator a
declined comment has no state of its own, and the reason is in the reply text
or a linked issue.

How often it happens: across studies a substantial minority of review comments
lead to no change. In one study of security defects raised in review, about a
third went unresolved, and the two commonest reasons were "Not worth fixing
the defect now" and "Disagreement between the developer and the reviewer".
[Yu et al. 2023](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/2307/2307.02326v1.pdf)

### 4. A declined finding gets a decision, and rarely the author's own

Declining with a reason is legitimate in every source. What differs is who
has the last word after it, and the policies read fall into three groups. The
person who raised the finding must be satisfied (the inspectors below, and a
-2 in OpenStack). A named third party decides (a code owner in Chromium, the
owning group in Kubernetes, the steering committee in Node.js, the escalation
path at Google). Or the author decides, which one guide says outright: "Final
editorial control rests with the pull request author".
[thoughtbot: code review](https://raw.githubusercontent.com/thoughtbot/guides/main/code-review/README.md)
None of the three lets a contested blocking finding lapse with no decision,
and only the last lets the author close it alone.

- The verifier of rework is to "Confirm that the author has addressed every
  item on the Issue Log. Determine whether the author made appropriate
  decisions as to which defects not to correct and which improvement
  suggestions not to implement. Examine the modified work product to judge
  whether the rework has been performed correctly."
  [Wiegers' peer review process, as reproduced in Kelemen 2013](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/1401/1401.0503v1.pdf)
- Each inspector may "withhold approval until any text in the document that
  prevents them from approving it has either been changed to meet their needs
  or has been explained to the approver's satisfaction."
  [Stellman and Greene](https://github.com/cpske/ISP/blob/08446ecc8cc0b37f48666e72825b05136b0d2809/code-review/Reviews-Stellman-and-Greene.pdf)
- When the two cannot agree: "the most common way to resolve it would be to
  escalate. Often the escalation path is to a broader team discussion, having
  a Technical Lead weigh in, asking for a decision from a maintainer of the
  code, or asking an Eng Manager to help out. Don't let a CL sit around
  because the author and the reviewer can't come to an agreement."
  [Google: the standard of code review](https://raw.githubusercontent.com/google/eng-practices/master/review/reviewer/standard.md)
- The dispute is logged, and settled outside the review pass: "If there is
  disagreement about an anomaly, the potential anomaly shall be logged and
  marked for resolution at the end of the meeting."
  [IEEE 1028-2008, clause 6.5.6.3 e, as reproduced in Kelemen 2013](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/1401/1401.0503v1.pdf)
- Whoever decides, the decision is written where the next reader will find
  it: "make sure to record the results of the discussion as a comment on the
  CL, for future readers."
  [Google: the standard of code review](https://raw.githubusercontent.com/google/eng-practices/master/review/reviewer/standard.md)

### 5. An objection stays; an approval survives a change only by rule

- Gerrit's default for the Code-Review label carries a vote to the next patch
  set only on `changekind:NO_CHANGE OR changekind:TRIVIAL_REBASE OR is:MIN`:
  the lowest vote always survives, and an approval survives only when the
  diff did not change.
  [Gerrit source](https://raw.githubusercontent.com/GerritCodeReview/gerrit/master/java/com/google/gerrit/server/schema/AllProjectsInput.java)
- GitLab, on its paid tiers, removes an approval by default when changes are
  added, and decides "changes" by content: "When you push new changes to a
  merge request, the patch-id is evaluated against the previous patch-id to
  determine if the approvals should be reset."
  [GitLab: approval settings](https://gitlab.com/gitlab-org/gitlab/-/raw/master/doc/user/project/merge_requests/approvals/settings.md)
- On GitHub it is opt-in: "to dismiss a pull request approval review when a
  code-modifying commit is pushed to the branch, select Dismiss stale pull
  request approvals when new commits are pushed."
  [GitHub: branch protection](https://raw.githubusercontent.com/github/docs/main/content/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/managing-a-branch-protection-rule.md)
- Phabricator keeps it: "When a revision author updates an "Accepted"
  revision in Differential, the state remains "Accepted"."
  [Phabricator/Phorge: Differential FAQ](https://raw.githubusercontent.com/phorgeit/phorge/master/src/docs/user/userguide/differential_faq.diviner)
- Node.js voids it as policy, whatever the tool shows: "you need to get
  approval for these new changes again, even if GitHub shows "Approved"
  because the reviewers have hit the buttons before."
  [Node.js: pull requests](https://raw.githubusercontent.com/nodejs/node/main/doc/contributing/pull-requests.md)

So three rules are in use. Any change voids the approval. Or the approval
stands exactly when the reviewed content is unchanged, which is Gerrit's and
GitLab's default and needs no trust in anyone. Or the approval stands and
judgment is relied on. Under all three a blocking verdict and an open comment
persist until a person acts: the rules differ only in what happens to a yes.

### 6. A thread's state is not the code's state

- "When a line of code with an inline comment on it changes, we can not know
  if the change addressed the inline or not. We take the cautious route and
  always assume it did not, and that humans need to verify problems have
  really been addressed."
  [Phabricator/Phorge: inline comments](https://raw.githubusercontent.com/phorgeit/phorge/master/src/docs/user/userguide/differential_inlines.diviner)
- The author can close a thread without the reviewer in Gerrit, GitHub and
  GitLab. Of the tools read, only Reviewable needs the blocker's agreement.
- A changed line is not a fix either. Google took comments its automated
  reviewer had made and no longer made on the same lines of the merged
  version, and checked a sample of 40 by hand: "in 80% of cases, a change
  made by the author directly resolved the issue described by the posted
  comment." In the other fifth the comment had gone for some other reason.
  [Vijayvergiya et al. 2024](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/2405/2405.13565v1.pdf)

### 7. The closing decision is about the product, not about the list

- "The exit decision shall determine if the software product meets the
  inspection exit and quality criteria. As part of this decision, any
  appropriate rework and verification shall be prescribed."
  [IEEE 1028-2008, clause 6.5.6.5, as reproduced in Kelemen 2013](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/1401/1401.0503v1.pdf)
- The last reviewer's job on GitHub: "check that the latest set of changes
  incorporates feedback from other reviews, and does not add new, unreviewed
  content."
  [GitHub: protected branches](https://raw.githubusercontent.com/github/docs/main/content/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches.md)
- A reviewer handed an existing review looks where it points: "Reviewers
  mostly focused on the code locations pointed out in the automatically
  generated review they were provided with", and found no more high-severity
  issues than reviewers working unaided.
  [Tufano et al. 2024](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/2411/2411.11401v1.pdf)
- The difference between two revisions is not always the author's work: "an
  average of 34.21% of rebasing operations tend to tamper with the reviewing
  process", by bringing outside changes into files under review.
  [Paixão and Maia 2019](https://raw.githubusercontent.com/mhepaixao/homepage/master/files/rebasing.pdf)

A second round driven only by the first round's findings has the shape of
that experiment. So the closing judgment has to look outside the flagged
places, at least at everything the revision touched.

### 8. A later round aims to finish

- "Aim to limit the number of iterations in the review process."
  [LLVM: CodeReview](https://raw.githubusercontent.com/llvm/llvm-project/main/llvm/docs/CodeReview.md)
- At Microsoft, "Most of the comments (83%) are made during the first two
  iterations. Comments made after the first two iterations are less likely
  to be useful."
  [Bosu, Greiler and Bird 2015](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/02/bosu2015useful.pdf)
- Each further round costs more: "nearly 80% of reviewers observed that it
  became difficult to ask for more work from submitters after 5 revision
  rounds".
  [Li et al. 2022](https://raw.githubusercontent.com/yuyue/yuyue.github.io/master/res/paper/mulrevision-cscw2022.pdf)

No guide read sets a bar for raising something new in a later round. The
published automated flow below sets one (new lines, and correctness
anywhere), and these measurements point the same way: what the first round
could have raised, it should have.

### Two automated second rounds, as published

GitLab Duo's follow-up review is the nearest thing to a specification of an
automated one
([GitLab: code review flow](https://gitlab.com/gitlab-org/gitlab/-/raw/master/doc/user/duo_agent_platform/flows/foundational_flows/code_review/_index.md)):

- it looks first at whether anything changed: "A push that does not change
  the diff, such as a rebase with no content change, does not start a new
  review";
- it carries forward its own earlier threads, "including every reply and
  whether the thread is resolved";
- it "places comments on lines that were added after the last commit it
  commented on", but for "a correctness problem, such as a bug, security
  vulnerability, or data loss, it places comments anywhere in the diff";
- it "does not repeat points that its earlier threads already make, even if a
  thread is resolved";
- a reply settles a point: "GitLab Duo accepts the explanation and does not
  raise the point again. Without a reply, GitLab Duo lists the finding as
  outstanding in the review summary, even if the thread is resolved."

GitHub documents the failure to design against: "When re-reviewing a pull
request, [Copilot] may repeat the same comments again, even if they have been
dismissed with the "Resolve conversation" button or downvoted".
[GitHub: Copilot code review](https://raw.githubusercontent.com/github/docs/main/content/copilot/how-tos/use-copilot-agents/use-code-review.md)

Why a machine reviewer's declined findings want a person: a 2026 preprint
sorted 470 unresolved discussions on coding agents' review comments.
"Excluding Accepted Feedback, the most common reason for non-adoption is
Intentional Design Decision, predominantly from core developers (72%,
81/112)", followed by suggestions that were simply incorrect. Those are the
two cases a reviewer cannot rule on against itself.
[Cynthia et al. 2026](https://storage.googleapis.com/arxiv-dataset/arxiv/arxiv/pdf/2607/2607.21997v1.pdf)

### What research does not cover

No empirical study was found of how reviewers confirm that requested changes
were made, of how the difference between revisions is used, or of whether
approvals get worse in later rounds. Later rounds are normally short ("over
80% of all changes involve at most one iteration of resolving comments" at
Google,
[Sadowski et al. 2018](https://storage.googleapis.com/gweb-research2023-media/pubtools/4476.pdf)),
and one study of heavily revised pull requests names "checking the
completeness of new revisions" as a practice
([Li et al. 2022](https://raw.githubusercontent.com/yuyue/yuyue.github.io/master/res/paper/mulrevision-cscw2022.pdf)).
The procedure below rests on stated policy and on the inspection literature,
not on measured outcomes.

## Where the skill stands

The skill has three second rounds, of three widths.

| Round | When | Reads | Ends in |
|---|---|---|---|
| Follow-up (`--followup`) | nobody pushed; people replied | the conversation only | a comment, or a recommendation of a full review; it never approves |
| Prior-only | the head moved, the operator's posted blocking review stands at the older head, and someone else approved this head | the earlier blockers against the delta | a hand-over; it posts nothing |
| Re-review | the head moved, any other case | the whole pipeline, with the earlier findings as rows and the question budget going first to hunks changed since | a review |

Against the eight statements:

| Practice | The skill today | Held by |
|---|---|---|
| 1. Verify each fix, and that it broke nothing | Every earlier finding is a ledger row, settled from the delta and the cited file at this head. "A fix commit is new code, so it gets its own questions." A fix that adds a defect is a new finding. | The row: code (`questions-manifest.mjs`, `check.mjs` gate 5c). How it is settled: prose (`prompts/reader.md`). |
| 2. A rule for narrow or wide | `prior-context.mjs plan` picks prior-only or full. It asks who approved and whether the delta can be trusted (rewritten history and a truncated delta both mean full). It does not ask how much changed. Mode is chosen again from the files changed since. | Code. |
| 3. One explicit answer per finding | Re-review: **fixed**, **answered**, **open**. Follow-up: **settled**, **partly settled**, **unanswered**. | Re-review: prose, except in prior-only (`check.mjs` gate 5e). Follow-up: code (`followup.mjs check`: one row per point, a settled row links and quotes the reply). |
| 4. A declined finding gets a decision, not the author's own | Prior-only: an answered blocker "means the author disagreed, which is the operator's call, so it is COMMENT". Follow-up: "A resolved thread is not an answer", and threads the author resolved are flagged. Re-review: an open finding keeps its tag ("Stance carries forward"). | Prior-only and follow-up: code. Re-review: prose. |
| 5. Objections stay; an approval survives by rule | The strictest of the three rules. A run covers one head: the same head is reused, a new head is a new run, whatever the push changed. An approval over another reviewer's standing objection has to settle it by name. | Code (`prior-context.mjs reuse`, `objections.mjs`). |
| 6. Thread state is not code state | Stated in those words. The prior list includes threads resolved since the last run, because "a resolve is not a fix". | The list: code. The judgment: prose. |
| 7. Judge the product, and look outside the list | The delta is a `range-diff` after a force-push, so a rebase does not pass for the author's changes. Prior-only puts anything new in the hand-over as "noticed, not reviewed". | The delta: code. "Noticed, not reviewed": prose. |
| 8. A later round aims to finish | The question budget left after the earlier findings goes first to the hunks changed since. Code the earlier run settled, in a file no commit since touched, "is not asked about again unless base drift reaches it". "A fixed finding is never restated as new." Prior-only asks nothing about code the fixes do not touch. | Prose (`SKILL.md`, Re-review). |

So the skill already holds the positions practice holds, and on the fourth it
is stricter than the published automated flow: GitLab Duo accepts an author's
explanation itself, and this skill hands it to the operator, which is the
named-third-party group above and the right one for a reviewer that cannot
rule on its own findings. What differs is where the rules live. For the
follow-up they are gates. For prior-only, one gate. For an ordinary
re-review, once the row exists, they are sentences in a prompt.

## What is missing

1. **The narrow round is chosen by who approved, not by what changed.**
   Prior-only runs only when another person has approved the new head. A
   two-line fix pushed to a PR nobody else has looked at gets the whole
   pipeline. Practice chooses by the size and kind of the rework (2).
2. **A rebase that changed nothing is read as a change that cannot be
   trusted.** After a force-push the delta is a `range-diff`, and both `plan`
   and the list of files to look at fall back to the whole PR whatever that
   `range-diff` says. Practice keeps the earlier judgment when the content is
   the same (5), and the published automated flow starts no review at all.
   Whether the base moved under the change is a separate question, which the
   `base-drift` probe already answers on its own.
3. **Three words where practice has more.** A tracked follow-up, Chromium's
   second way, has no status: today it is **answered**, the same word as a
   refusal. **open** is defined as neither fixed nor answered, so it covers
   both an author who said nothing and a fix that did not work, and practice
   sends those to different places: silence to the top of the list, a failed
   fix back with the evidence. And a fix made somewhere other than the cited
   code is **open** or **answered** by the letter of the definitions, since
   the cited code did not change.
4. **Two vocabularies for one act.** Settling a finding against a reply is
   the same judgment in a re-review and in a follow-up, and it has different
   words and different checks in each.
5. **Nothing lists what the operator owes a decision on.** The declined
   findings are rows in a table among the fixed ones. Practice treats them as
   their own output (4).
6. **The operator's decision is not recorded.** When the operator accepts a
   declined finding and approves by hand, nothing records which finding was
   accepted. The next round sees an approval on GitHub and the same finding,
   still answered. Practice writes the decision and its reason on the change
   (4).
7. **The whole is looked at by chance in the narrow round.** "Noticed, not
   reviewed" depends on a reader happening to notice. Whether the delta holds
   anything no finding asked for is computable from the delta and the cited
   lines.

## Proposals

For the next note, in the order they would be worth doing. Each is a
candidate for an entry and a gate, which is the direction stage 1 already
takes.

- **A settlement entry per earlier finding**, one vocabulary for re-review
  and follow-up, with what settled it. The research report arrives at six
  states, and each needs something to show for it: fixed (the code at this
  head no longer does the thing), fixed elsewhere (the place named, and
  checked there), tried and not effective (what still happens), deferred
  (the tracked item, linked), declined (the author's reason, quoted and
  linked, as the follow-up's gate already requires of a settled row), no
  answer. Complete when every earlier finding has exactly one. The status
  word stops being the first word of a prose cell.
- **"Owed to the operator", computed.** Every finding that was Blocking or
  could block and is declined, deferred or unanswered, the unanswered first.
  Each with the author's words, the reader's own view of the reason (it
  holds, or it does not and why), what was checked, and what accepting it
  would change in the verdict. First in the hand-over.
- **The operator's answer, recorded by the operator only**, as rule waivers
  are today, so a later round reads an accepted finding as settled and a held
  one as standing.
- **What changed, before how much.** When every patch in the new range
  matches one in the old, which the `range-diff` already says, the code is
  the code that was reviewed. What is left is the conversation, which is the
  follow-up's ground and not a re-review's, and whether the base moved under
  the change, which a probe already reports.
- **A width rule on the delta.** Narrow when the delta stays inside the hunks
  that answer earlier findings; wide when it touches other code, adds
  behaviour, cannot be matched to the earlier commits or is cut short.
  Another person's approval stays an input, not the condition. The
  percentages in the literature are not worth copying; "the changed areas and
  their side effects" is, and the structure providers already compute reach
  for a diff.
- **The plan, shown first.** `plan` prints one line today. It could print
  the round before it runs: how many earlier findings, which the delta
  touches, which have replies, which width and why. It reads nothing the
  evidence step has not already gathered, and needs no model.
- **"Outside the list", computed** for the narrow round: hunks in the delta
  that no earlier finding cites are listed by script, and either widen the
  round or go in the hand-over by rule.
- **Counts per state, kept with each run.** Once settlement is an entry, the
  numbers nobody has published cost nothing to keep: how often a claimed fix
  failed the check, how often the operator upheld a finding the author
  declined, how often a later round raised something new. The second is also
  a measure of the reviewer: a finding declined as wrong and accepted as
  such is a false positive with a name on it.

## Other flows differ

The three rounds above answer the same three questions from different inputs,
and a first review answers only the last. They differ in what moved, what may
be read, and what the round may conclude:

| Flow | What moved | May read | May conclude |
|---|---|---|---|
| First review | everything is new | the code | a review |
| Re-review | the head | the code, delta first | a review |
| Prior-only | the head, and someone else approved it | the delta and the cited code | a hand-over |
| Follow-up | the conversation | replies | a comment |

Other skills differ again: the `implement` skill's phases end on filed beads,
a research document, and a green `task ci` with a commit, not on findings.
What they share is the machinery under them: phases, who owns which file,
what completes a phase, retries, and the ticket that names a caller. None of
that knows what a review is. What is review's own is the contract: which
agent hands in which kind of entry, and what makes a round complete. Today
part of that contract is in the adapter's code, which names the four phases
that record entries. If each flow is to be a definition over the same
machinery, the contract belongs in the definition. That is the contract
reorganisation the stage-1 note calls independent of its five steps, and this
is the argument for doing it before stage 1b: 1b would otherwise write each
new flow's differences into that code as conditions.

## Not verified

- Neither Fagan paper was opened. The two quotations from the 1986 paper are
  search excerpts, and the five-percent rule is quoted from a textbook that
  states it. The IEEE 1028-2008 clauses and Wiegers' process steps were read
  as Kelemen's 2013 thesis reproduces them, not in the standard or on
  Wiegers' own site. The textbook, the 1995 article and the Stellman and
  Greene chapter were read in third-party copies. ISO/IEC 20246, which
  replaced IEEE 1028, was not opened.
- `llvm.org`, the Conventional Comments site and Microsoft's Azure DevOps
  documentation could not be opened. LLVM's policy was read from its
  repository. Azure DevOps facts come from its REST specification and
  Microsoft's own provider and client sources, so its screen labels are
  unconfirmed.
- Two papers often cited on this subject, Beller et al. 2014 and McIntosh et
  al., could not be opened and are not relied on here.
- The three groups in (4), the three rules in (5) and the six states under
  "Proposals" are the research report's own grouping of what the sources
  say. No source compares itself with the others.
