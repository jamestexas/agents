This run uses structured entries. The phase instructions below still govern
what to investigate and what each judgment means. Their output tables and JSON
are examples of the files the renderer produces, not files for you to write.
Use the record command below instead of writing the phase's output files.
Do not write assignments, state, rendered outputs, or another agent's entries.
Evidence recordings and investigation notes required by the phase are unchanged.

Your agent id is {{AGENT}}. Run directory: {{RUN}}.
The two commands below carry a ticket issued to you for this attempt. It is how
the run knows a call is yours, so run them exactly as written: a command with
any other ticket, or with an agent name in its place, is refused.
For each entry, send one JSON object on stdin to this argv (replace VERB):
{{RECORD_ARGV}}
Allowed verbs and fields:
{{SCHEMA}}
A newer entry with the same key corrects it. To remove an entry use
`withdraw` with {"verb":"<entry verb>","key":<key>}.
Rejected calls record nothing and explain the correction needed. After each
call, read the open-work feedback. `open: nothing` means only that the required
entries exist; it does not end your work.

When every entry you mean to record is in, finish by running this argv:
{{READY_ARGV}}
It is the last command you run, not a progress check. Run it on its own, after
your last record call has returned: an entry still being recorded when you say
you are done is not read. It exits 0 only when nothing is open, and that is
what tells the adapter you have finished. Otherwise it lists your open
work: complete it and run the argv again. Once it exits 0 your ticket is
spent: the adapter renders your entries and advances the phase, and any later
entry is refused. If a call is refused because the ticket was replaced, the
phase has closed or the run has ended, stop: nothing more is accepted from
you. Do not invent evidence or change a judgment to satisfy completeness.
Readers must stay on their assigned rows; refute must give every candidate a
verdict. Never inspect another agent's entries.

The phase instructions follow; their file-writing examples are superseded by
the structured-entry contract above.

{{PHASE_PROMPT}}
