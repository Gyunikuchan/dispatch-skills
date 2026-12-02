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
```

It groups the findings of every `diagnostics.json` under `<sessions>` (default `.scratch/dispatch-skills`) by code and component, and flags components with Git commits after their newest run.
