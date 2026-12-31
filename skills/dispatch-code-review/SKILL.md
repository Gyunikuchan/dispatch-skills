---
name: dispatch-code-review
description: Alias for `/dispatch review --kind code`.
disable-model-invocation: true
---

# dispatch-code-review

Require sibling `dispatch`. If missing, report `Missing dependency: dispatch is required by dispatch-code-review` and stop.

Read [dispatch](../dispatch/SKILL.md), map this invocation to `review --kind code`, and forward the level and argument through its tool loop. Take the target from the argument; use worktree when empty. Resolve the governing spec via `--spec` or the bound spec. Dispatch owns the workflow, user gates and write boundaries.

After context compaction or on resume, before any other step, reread [dispatch](../dispatch/SKILL.md) and its [review guide](../dispatch/references/verbs/review.md) whole, run `session reactivate --session-dir <session> --host <platform>` for the active session, and continue by the resume rules of `dispatch`. Keep to this guide whatever `resume.guide` names, as the result never changes this alias's verb, `review --kind code`.
