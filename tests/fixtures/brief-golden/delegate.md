# Delegate

### Objective
Which module owns the fixture state?

### Context
The fixture has one module.

### Evidence
Read the workspace; edit no files and launch no subagents. Cite each claim with `<file>:L<line>` or a command you ran.

### Stop condition
Stop once the objective is answered or evidence is exhausted; say what remains unknown. Platform delegates receive a `[DEADLINE]` line: return your final answer before it, and if a wrap-up prompt arrives (~5m before the run deadline), stop tool calls and answer from work completed so far.

### Output
Plain text: a short answer first, then the supporting claims, one per line.
