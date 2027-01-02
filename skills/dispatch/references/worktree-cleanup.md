# Worktree cleanup

Deleted work cannot be recovered, so cleanup retains anything unproved as merged or preserved. Merged worktrees are deleted with their uncommitted edits and ignored files—confirm agents on those paths have stopped and copy out needed outputs before chaining `report complete` and cleanup. Candidate refs and the integration branch clear only once no retained path needs them; `refs/dispatch/<id>/dropped/<n>` and `squashed/<n>` are always kept.

Run `worktree cleanup` only after `report complete` succeeds. Exit 2 is partial cleanup, not a failed delivery (`help worktree cleanup`). Cleanup stops no process/service and releases no external lock; stop no unrelated ones yourself.

- **`cleanup-incomplete`:** keep the session and recovery refs, clear the reported blocker, inspect the path and Git registration, then retry (bounded retries re-check preservation). A missing path does not prove removal: check `kept.recoveryPath`.
- **Kept paths:** inspect and report each reason; resolve owned paths before handoff or record the user's decision to keep them. Never delete or move a kept path or recovery sibling manually.
- **Partial deletion:** report needed recovery without guessing what was deleted (no journal or backup exists).

For host-managed worktrees, record ownership, archive through the host lifecycle after preserving work, and verify removal via host artifacts or Git's worktree list.

Preserve the session, result files, and required evidence; cleanup never turns failed verification into a pass.
