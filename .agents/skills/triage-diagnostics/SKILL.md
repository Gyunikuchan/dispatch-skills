---
name: triage-diagnostics
description: Alias for `/dispatch implement` that triages the session diagnostics reports and builds the approved fixes.
disable-model-invocation: true
metadata:
  internal: true
---

# triage-diagnostics

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by triage-diagnostics` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `implement`, and forward the argument through its tool loop. Dispatch owns the workflow, user gates and write boundaries.

Without an argument, the objective is: investigate, verify, explain and propose fixes and trade-offs for all findings in the session diagnostics reports and all retro notes of the sessions, weighing token cost, complexity and worth, then implement the fixes that the user approves.

Pick the source by what you have:

- **One session:** read its `diagnostics.md` first. Query `diagnostics.json` with `--section` only for rows that the digest cut, or for figures to compute with.
- **Several sessions:** run the script below over the JSON files.
- **A report that a user shared:** read their `diagnostics.md`. When the question needs a key it names and `diagnostics.json` was not shared, ask the user for that file instead of guessing. Their sessions, transcripts and repository are not on this machine.

[Diagnostics format](../dispatch/references/diagnostics-format.md) says how the figures are made and which key answers which question. Beside the findings, these point to a cause: `Re-read tokens` and `Cost` per source (context that every later call pays for), main agent context per turn, compactions and single-call tool turns (`contextSources`), a stage above its `Earlier median` (`summary.comparison.stages`), cost per 100 changed lines (`summary.delivered`), the working-time split (`summary.workingTime`) and accepted problems by kind (`reviewHealth.kinds`).

For sessions, start grounding from the findings table (the first command) and the retro notes (`--view retro`) together, where `<skill-dir>` is the directory containing this `SKILL.md`:

```bash
node <skill-dir>/scripts/triage.ts [--dir <sessions>] [--json]
node <skill-dir>/scripts/triage.ts --view retro [--session <dir>] [--dir <sessions>] [--json]
node <skill-dir>/scripts/triage.ts --section <key> [--session <dir>] [--dir <sessions>] [--json]
node <skill-dir>/scripts/triage.ts --view reconcile [--session <dir>] [--dir <sessions>]
node <skill-dir>/scripts/triage.ts --view runs [--session <dir>] [--dir <sessions>] [--json]
```

The first command groups the findings of every `diagnostics.json` under `<sessions>` (default `.scratch/dispatch-skills`) by code and component (a design report's copy of an increment finding, marked with a run number above 1, is not counted when that increment's report is read), and flags components with Git commits after their newest run.

`--section <key>` prints one section of each session (or of the one `--session` folder) instead: `yield` (yield rows and Total), `stage-split` (each stage's host, subagent and delegate cost and its time), or any top-level report key, such as `costDrivers`, `roundTiming`, `contextSources` (main agent context by source) or `reconcile`; an unknown key exits non-zero and lists the valid keys. `--view reconcile` lists each session's failed reconciliation checks. Query the JSON through `--section` and `--view reconcile`; the whole file is large.

`--view runs` prints one row per session, newest first, to compare runs: date, session, runs, verb, level, cost, cost per tier, cache-rebuild cost, elapsed time (capture span, without idle time after a delivery), review rounds, accepted issues and coverage (`partial` or `complete`). `—` marks an unmeasured value. A row with more than one run is a design report that includes its increments, so do not add it to their rows.

`--view retro` reads the `.state/retro.json` of each session and groups the notes by component: first the groups ranked by distinct sessions, then each note with its rule, evidence, impact, proposed fix and, when the report gate refused it, the reason. A rule prints only when its heading exists in the current file, never for a refused note. Grounding notes are listed apart, one row per round, by phase and then date. `changed since` is `n/a` when a session of the group stores neither a run end nor a run start with a span, or when the component is not a shipped file. A session without a readable note list is listed as skipped. A refused note prints its raw text, which can be private.

The groups name a file, not a cause. Judge which notes share a cause, within a group and across groups (notes that cite one rule are the first candidates), and check each note against the current file before you propose a fix, because the file can have changed and a note can be wrong. Read the spec of the latest earlier triage session, when one exists, and reopen a fault that it settled only on newer evidence.

Test each fix before you propose it, because every run pays for a shipped rule. A rule that already covers the fault, or a deletion or rewording that does the same, replaces the fix. A cause that does not recur across the repositories whose sessions you have (`--dir`) needs a harm that outweighs that cost. Name each dropped fix with the reason.

The [note rules](../dispatch/references/diagnostics.md) define `changed` and `missed` of the grounding rounds. A phase whose `changed` stays low while `missed` stays low is a candidate for a trial run without that round; the counts alone do not prove that the round is not needed. `—` marks a value that an older note does not give.

Every mode except `--view retro` reads `diagnostics.json` of `schemaVersion` 7 only and lists any other session as skipped with its version. To read an older session, render it again with diagnostics enabled on the machine that holds its host transcripts, then rerun the script. A session whose database an older Dispatch version wrote refuses `legacy-session` and stays skipped:

```bash
node <skill-dir>/../dispatch/scripts/dispatch.ts diagnostics render --session <session-dir>
```
