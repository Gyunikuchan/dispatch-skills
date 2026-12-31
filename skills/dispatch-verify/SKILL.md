---
name: dispatch-verify
description: Alias for `/dispatch verify`.
disable-model-invocation: true
---

# dispatch-verify

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by dispatch-verify` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `verify`, and forward the level and argument through its tool loop. Dispatch owns the workflow, user gates and write boundaries.

After context compaction or on resume, before any other step, reread [dispatch](../dispatch/SKILL.md) and its [verify guide](../dispatch/references/verbs/verify.md) whole, run `session reactivate --session-dir <session> --host <platform>` for the active session, and continue by the resume rules of `dispatch`. Keep to this guide whatever `resume.guide` names, as the result never changes this alias's verb, `verify`.
