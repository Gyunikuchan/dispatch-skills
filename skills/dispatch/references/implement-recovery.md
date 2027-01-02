# Implement interruption recovery

On-demand re-entry guide for `implement` or `implement-finish` after interruption or compaction.

## Re-entry

Follow [resume rules](../SKILL.md#invocation), read session-relative evidence named in the result and retained worktree changes, and run the returned `action` at the matching stage. Fold words still held in a `quote:<n>` note into the spec when the [revision protocol](spec-stage.md#revision-protocol) allows.

## Single-word actions

- `plan`, `approval`: resume grounding and approval in [implement build](verbs/implement.md).
- `writer`: reconcile the active handle for `writer-open`; keep running writers from landing.
- `adjudicate`: inspect `evidence` and resolve under [adjudication](review-rules.md#adjudicate) and [fix routing](review-rules.md#fix) (plan review in build; code review in finish).
- `re-check`: resume verification sign-off in [implement finish](verbs/implement-finish.md).
- `brief verifier`: verification sign-off once a code review round exists, else the full-check step (with code review 1 alongside). Reconcile any retained verifier lead handle first.

## States requiring host reconciliation

`status show --resume` cannot observe live subagent handles or uncommitted conflict intent:

- `integration-conflict`: inspect both tasks' intent, resolve within both changes (undeclared tests included), run the returned `action`, then rerun `worktree land` with the original task list and `--no-check`.
- `writer-open` with `untouched: true` (clean checkout, no report): check host handles first since an active writer looks identical. Rerun `worktree create` without `--relaunch` and launch only when no handle is alive; with an active or unknown handle, launch nothing.
- `review-pending`: confirm no verifier lead is running before editing the checkout.
- `inspection-pending`, `manual-complete-pending`: resume final inspection in [implement finish](verbs/implement-finish.md); repairs invalidate prior inspection rulings.
- `native-pending`: match live handles and saved replies before consuming or marking failed.
- `complete`: finish [worktree cleanup](worktree-cleanup.md) and stop. Rerun `report complete` only after a squash, chained before cleanup. Route new changes or walkthrough finalisation to [follow-up](follow-up.md).

## Resuming reviews and handles

- **Reviews and native slots:** read `round` for saved level and pins. Pass pins as one `--pins` value (omit if null) and any `resumeRef` via `--resume-ref`.
- **Relaunches:** verify live handles against recorded launches before replacing; relaunching marks the earlier writer stopped, and `hostRules`' two-writer limit still holds.
