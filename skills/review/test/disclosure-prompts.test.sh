#!/usr/bin/env bash
# The audience test for disclosed hazards lives in the prompts, not a gate:
# the questions pass asks who a disclosed hazard reaches, and triage counts
# it as mitigated only when the harm stays with the operator or author. Pin
# both cases so an edit cannot drop either one: (a) a disclosed hazard that
# reaches others, with no rule file, is a finding; (b) one confined to the
# author stays mitigated. Also pin (c): code that already does the same thing
# does not lower a hazard a rule file forbids, in triage or in refute. And
# (d): a rule violation carries who it reaches; one that reaches others stays
# Blocking, one that stays with the author is ranked like any finding.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
t="$HERE/../prompts/triage.md"; q="$HERE/../prompts/questions.md"; r="$HERE/../prompts/refute.md"; rd="$HERE/../prompts/reader.md"
flat() { tr '\n' ' ' < "$1" | tr -s ' '; }
flat "$t" | grep -q "mitigated only if its harm stays with the operator or author" || { echo "triage: audience rule missing"; exit 1; }
flat "$t" | grep -q "This holds with no rule file in scope"                         || { echo "triage: (a) must not need a rule file"; exit 1; }
flat "$t" | grep -q "reaches whoever runs the rollback, so it is a finding"           || { echo "triage: case (a) example missing"; exit 1; }
flat "$t" | grep -q "stays with the author, so it is mitigated"                       || { echo "triage: case (b) example missing"; exit 1; }
flat "$q" | grep -q "discloses a hazard, write one row asking who its failure reaches" || { echo "questions: disclosed-hazard row missing"; exit 1; }
flat "$q" | grep -q "rules.json"                                                      || { echo "questions: rule-file rows missing"; exit 1; }
flat "$t" | grep -q "existing code with the same shape does not mitigate it"           || { echo "triage: (c) precedent must not mitigate a rule-forbidden hazard"; exit 1; }
flat "$t" | grep -q "is not a \"status quo\" drop"                                      || { echo "triage: (c) must override the status quo drop"; exit 1; }
flat "$r" | grep -q "overturns nothing when a rule in \`rules.json\` forbids it"          || { echo "refute: (c) precedent must not overturn a rule-forbidden finding"; exit 1; }
flat "$rd" | grep -q "Follow \*\*violates\*\* with who the violation can reach"          || { echo "reader: (d) a violation must record who it reaches"; exit 1; }
flat "$rd" | grep -q "When unsure, write others"                                        || { echo "reader: (d) unsure must default to others"; exit 1; }
flat "$t" | grep -q "whose harm reaches others (\`violates (reaches: others)\`, or no audience at all) stays Blocking" || { echo "triage: (d) a violation reaching others must stay Blocking"; exit 1; }
flat "$t" | grep -q "\`narrows (to: non-blocking)\` holds"                               || { echo "triage: (d) refute's narrowing must hold for an author-only violation"; exit 1; }
