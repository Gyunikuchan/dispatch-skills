---
name: dispatch-code-review
description: Alias for `/dispatch review --kind code`.
disable-model-invocation: true
---

# dispatch-code-review

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by dispatch-code-review` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `review --kind code`, and forward the level and argument through its tool loop. Take the target from the argument; use worktree when empty. Resolve the governing spec via `--spec` or the bound spec. Dispatch owns the workflow, user gates and write boundaries.

After context compaction or on resume, before any other step, reread [dispatch](../dispatch/SKILL.md) and its [review guide](../dispatch/references/verbs/review.md), run `session reactivate --session-dir <session> --host <platform>` for the active session, then `status show --resume`. Keep to this guide whatever `guide` the result names: with a blocker, clear the one that `evidence` or the `action` shows and ask again; when the guide has no step for the `action`, finish its own procedure and report what the session still owes.
