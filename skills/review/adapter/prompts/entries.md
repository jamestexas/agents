This run uses structured entries. The phase instructions below still govern
what to investigate and what each judgment means. Their output tables and JSON
are examples of the files the renderer produces, not files for you to write.
Use the record command below instead of writing the phase's output files.
Do not write assignments, state, rendered outputs, or another agent's entries.
Evidence recordings and investigation notes required by the phase are unchanged.

Your agent id is {{AGENT}}. Run directory: {{RUN}}.
For each entry, send one JSON object on stdin to this argv (replace VERB):
{{RECORD_ARGV}}
Allowed verbs and fields:
{{SCHEMA}}
A newer entry with the same key corrects it. To remove an entry use
`withdraw` with {"verb":"<entry verb>","key":<key>}.
Rejected calls record nothing and explain the correction needed. After each
call, read the open-work feedback. Before ending, run this argv:
{{STATUS_ARGV}}
Complete your own open work until status exits 0; do not invent evidence or
change a judgment to satisfy completeness. Readers must stay on their assigned
rows; refute must give every candidate a verdict. Never inspect another
agent's entries. The adapter renders your entries and advances the phase.

The phase instructions follow; their file-writing examples are superseded by
the structured-entry contract above.

{{PHASE_PROMPT}}
