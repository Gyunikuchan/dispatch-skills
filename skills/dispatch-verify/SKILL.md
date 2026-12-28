---
name: dispatch-verify
description: Alias for `/dispatch verify`.
disable-model-invocation: true
---

# dispatch-verify

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by dispatch-verify` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `verify`, and forward the level and argument through its tool loop. Dispatch owns the workflow, user gates and write boundaries.

After context compaction or on resume, before any other step, reread [dispatch](../dispatch/SKILL.md) and its [verify guide](../dispatch/references/verbs/verify.md), run `session reactivate --session-dir <session> --host <platform>` for the active session, then `status show --resume`. Keep to this guide whatever `guide` the result names: with a blocker, clear the one that `evidence` or the `action` shows and ask again; when the guide has no step for the `action`, finish its own procedure and report what the session still owes.
