---
name: dispatch-implement
description: Alias for `/dispatch implement`.
disable-model-invocation: true
---

# dispatch-implement

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by dispatch-implement` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `implement`, and forward the level and argument through its tool loop. Dispatch owns the workflow, user gates and write boundaries.

After context compaction or on resume, before any other step, reread [dispatch](../dispatch/SKILL.md) and its [implement guide](../dispatch/references/verbs/implement.md), run `session reactivate` on the active session and follow `status show --resume`.
