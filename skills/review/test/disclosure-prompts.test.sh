#!/usr/bin/env bash
# The audience test for disclosed hazards lives in the prompts, not a gate:
# the questions pass asks who a disclosed hazard reaches, and triage counts
# it as mitigated only when the harm stays with the operator or author. Pin
# both cases so an edit cannot drop either one: (a) a disclosed hazard that
# reaches others, with no rule file, is a finding; (b) one confined to the
# author stays mitigated.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
t="$HERE/../prompts/triage.md"; q="$HERE/../prompts/questions.md"
flat() { tr '\n' ' ' < "$1" | tr -s ' '; }
flat "$t" | grep -q "mitigated only if its harm stays with the operator or author" || { echo "triage: audience rule missing"; exit 1; }
flat "$t" | grep -q "This holds with no rule file in scope"                         || { echo "triage: (a) must not need a rule file"; exit 1; }
flat "$t" | grep -q "reaches whoever runs the rollback, so it is a finding"           || { echo "triage: case (a) example missing"; exit 1; }
flat "$t" | grep -q "stays with the author, so it is mitigated"                       || { echo "triage: case (b) example missing"; exit 1; }
flat "$q" | grep -q "discloses a hazard, write one row asking who its failure reaches" || { echo "questions: disclosed-hazard row missing"; exit 1; }
flat "$q" | grep -q "rules.json"                                                      || { echo "questions: rule-file rows missing"; exit 1; }
