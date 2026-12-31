---
name: dispatch-implement
description: Alias for `/dispatch implement`.
disable-model-invocation: true
---

# dispatch-implement

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by dispatch-implement` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `implement`, and forward the level and argument through its tool loop. Dispatch owns the workflow, user gates and write boundaries.

After context compaction or on resume, before any other step, reread [dispatch](../dispatch/SKILL.md) whole, run `session reactivate --session-dir <session> --host <platform>` for the active session, and read whole the guide that `resume.guide` names, else the [implement guide](../dispatch/references/verbs/implement.md). Then continue by the resume rules of `dispatch`; the result never changes this alias's verb, `implement`.
