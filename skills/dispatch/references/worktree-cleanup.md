# Worktree cleanup

After a successful `report complete`, run `worktree cleanup` and read its result, also at exit 2 (`help worktree cleanup` for a kept path or that exit). A failed cleanup does not undo completed work.

Deleted work cannot be recovered, so cleanup keeps whatever it cannot show is merged or preserved. Merged worktrees go with any uncommitted edits and ignored files in them, so first copy out what you still need. Cleanup releases a candidate ref or the integration branch only once no retained path needs it. It always keeps the refs `refs/dispatch/<id>/dropped/<n>` (a dropped follow-up) and `squashed/<n>` (the commits that a squash replaced).

Before cleanup, confirm that agents using the paths have stopped. Cleanup stops no process or service and cannot release an external lock; stop no unrelated one yourself.

- **`cleanup-incomplete`:** keep the session and recovery refs, resolve the reported blocker, inspect the path and its Git registration, then retry; each retry checks preservation again, and removal retries are bounded. A missing path does not prove removal: read `kept.recoveryPath`, where a failed removal can leave the directory.
- **Kept paths:** inspect and report each reason. Resolve owned paths before handoff, or record the user's decision to keep them. Never delete or move a kept path or its recovery sibling by hand to pass a check.
- **Partial deletion:** report the needed recovery, and do not infer which files cleanup deleted, because no journal or backup exists.

For host-managed worktrees, record ownership, archive them through the host lifecycle after preserving work, and verify removal with host artifacts or Git's worktree list.

Preserve the session, result files and required evidence. Cleanup never implies that failed verification passed.
