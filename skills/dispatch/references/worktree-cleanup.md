# Worktree cleanup

After a successful `report complete`, run `worktree cleanup` and read its result (`help worktree cleanup`), also at exit 2. A failed cleanup does not undo completed work.

Deleted work cannot be recovered, so cleanup keeps whatever it cannot show is merged or preserved. Merged worktrees go with any uncommitted edits and ignored files in them, so first copy out what you still need. Cleanup releases a candidate ref or the integration branch only once no retained path needs it.

Before cleanup, confirm that agents using the paths have stopped. Cleanup stops no process or service and cannot release an external lock; stop no unrelated one yourself.

- **`cleanup-incomplete`:** keep the session and recovery refs, resolve the reported blocker, inspect the path and its Git registration, then retry; each retry checks preservation again, and removal retries are bounded, so clear the blocker first. A missing path does not prove removal: read `kept.recoveryPath`, where a failed removal can leave the directory.
- **Kept paths:** inspect and report each reason. Resolve owned paths before a successful handoff, or record the user's decision to keep them. Never delete or move a kept path or its recovery sibling by hand to pass a check.
- **Partial deletion:** report the recovery that is needed, and do not infer which files cleanup deleted, because no deletion journal or backup exists. Delivery recovery is in `help worktree deliver recovery`.

For host-managed worktrees created outside the toolkit, record ownership, archive them through the host lifecycle after preserving work, and verify removal with host artifacts or Git's worktree list.

Preserve the session, result files and required evidence. Cleanup never implies that failed verification passed.
