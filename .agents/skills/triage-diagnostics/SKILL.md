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

Without an argument, the objective is: investigate, verify, explain and propose fixes and trade-offs for all findings in the session diagnostics reports and all retro notes of the sessions, weighing token cost, complexity and worth.

Start grounding from the findings table (the first command) and the retro notes (`--view retro`) together, where `<skill-dir>` is the directory containing this `SKILL.md`:

```bash
node <skill-dir>/scripts/triage.ts [--dir <sessions>] [--json]
node <skill-dir>/scripts/triage.ts --view retro [--session <dir>] [--dir <sessions>] [--json]
node <skill-dir>/scripts/triage.ts --section <key> [--session <dir>] [--dir <sessions>] [--json]
node <skill-dir>/scripts/triage.ts --view reconcile [--session <dir>] [--dir <sessions>]
node <skill-dir>/scripts/triage.ts --view runs [--session <dir>] [--dir <sessions>] [--json]
```

The first command groups the findings of every `diagnostics.json` under `<sessions>` (default `.scratch/dispatch-skills`) by code and component (a design report's copy of an increment finding, marked with a run number above 1, is not counted when that increment's report is read), and flags components with Git commits after their newest run.

`--section <key>` prints one section of each session (or of the one `--session` folder) instead: `yield` (yield rows and Total), `drivers`, `timing`, `context` (new context by source), `stage-split` (each stage's host, subagent and delegate cost and its time), `reconcile`, or any other top-level report key; an unknown key exits non-zero and lists the valid keys. `--view reconcile` lists each session's failed reconciliation checks. Use `--section` and `--view reconcile` to slice a report instead of rereading it whole.

`--view runs` prints one row per session, newest first, to compare runs: date, session, runs, verb, level, cost, cost per tier, cache-rebuild cost, elapsed time (capture span), review rounds, accepted issues and coverage (`partial` or `complete`). `—` marks an unmeasured value. A row with more than one run is a design report that includes its increments, so do not add it to their rows.

`--view retro` reads the `.state/retro.json` of each session and groups the notes by component: first the groups ranked by distinct sessions, then each note with its rule, evidence, impact, proposed fix and, when the report gate refused it, the reason. A rule prints only when its heading exists in the current file, never for a refused note. Grounding notes are listed apart, one row per round, by phase and then date. `changed since` is `n/a` when a session of the group stores no run start and span, or when the component is not a shipped file. A session without a readable note list is listed as skipped. A refused note prints its raw text, which can be private.

The groups name a file, not a cause. Judge which notes share a cause, within a group and across groups (notes that cite one rule are the first candidates), and check each note against the current file before you propose a fix, because the file can have changed and a note can be wrong.

The [note rules](../dispatch/references/diagnostics.md) define `changed` and `missed` of the grounding rounds. A phase whose `changed` stays low while `missed` stays low is a candidate for a trial run without that round; the counts alone do not prove that the round is not needed. `—` marks a value that an older note does not give.

Every mode except `--view retro` reads `diagnostics.json` of `schemaVersion` 7 only and lists any other session as skipped with its version. To read an older session, render it again with diagnostics enabled on the machine that holds its host transcripts, then rerun the script. A session whose database an older Dispatch version wrote refuses `legacy-session` and stays skipped:

```bash
node <skill-dir>/../dispatch/scripts/dispatch.ts diagnostics render --session <session-dir>
```
