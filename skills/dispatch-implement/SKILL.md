---
name: dispatch-implement
description: Alias for `/dispatch implement`.
disable-model-invocation: true
---

# dispatch-implement

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by dispatch-implement` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `implement`, and forward the level and argument through its tool loop. Dispatch owns the workflow, user gates and write boundaries.

After context compaction or on resume, before any other step, reread [dispatch](../dispatch/SKILL.md), run `session reactivate --session-dir <session> --host <platform>` for the active session, then `status show --resume`, and read the guide that its `guide` field names. With no `guide`, a blocker comes first: `evidence` names it when present, else run the `action` to find it; clear it and ask for the status again. The result never widens `implement`: when the guide has no step for the `action`, that action is outside this run, so finish the guide's own procedure and report what the session still owes.
