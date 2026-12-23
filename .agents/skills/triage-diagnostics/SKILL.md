---
name: triage-diagnostics
description: Alias for `/dispatch plan` that triages the session diagnostics reports.
disable-model-invocation: true
metadata:
  internal: true
---

# triage-diagnostics

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by triage-diagnostics` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `plan`, and forward the argument through its tool loop. Dispatch owns the workflow, user gates and write boundaries.

Without an argument, the objective is: investigate, verify, explain and propose fixes and trade-offs for all findings in the session diagnostics reports, weighing token cost, complexity and worth.

Start grounding from the output of this command, where `<skill-dir>` is the directory containing this `SKILL.md`:

```bash
node <skill-dir>/scripts/triage.ts [--dir <sessions>] [--json]
node <skill-dir>/scripts/triage.ts --section <key> [--session <dir>] [--dir <sessions>] [--json]
node <skill-dir>/scripts/triage.ts --view reconcile [--session <dir>] [--dir <sessions>]
node <skill-dir>/scripts/triage.ts --view runs [--session <dir>] [--dir <sessions>] [--json]
```

It groups the findings of every `diagnostics.json` under `<sessions>` (default `.scratch/dispatch-skills`) by code and component (a design report's copy of an increment finding, marked with a run number above 1, is not counted when that increment's report is read), and flags components with Git commits after their newest run.

`--section <key>` prints one section of each session (or of the one `--session` folder) instead: `yield` (yield rows and Total), `drivers`, `timing`, `reconcile`, or any other top-level report key; an unknown key exits non-zero and lists the valid keys. `--view reconcile` lists each session's failed reconciliation checks. Use `--section` and `--view reconcile` to slice a report instead of rereading it whole.

`--view runs` prints one row per session, newest first, to compare runs: date, session, runs, verb, level, cost, cost per tier, cache-rebuild cost, elapsed time (capture span), review rounds, accepted issues and coverage (`partial` or `complete`). `—` marks an unmeasured value. A row with more than one run is a design report that includes its increments, so do not add it to their rows.

Every mode reads `diagnostics.json` of `schemaVersion` 5 only and lists any other session as skipped with its version. To read an older session, render it again with diagnostics enabled on the machine that holds its host transcripts, then rerun the script:

```bash
node <skill-dir>/../dispatch/scripts/dispatch.ts diagnostics render --session <session-dir>
```
