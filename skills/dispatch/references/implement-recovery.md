# Implement interruption recovery

On-demand guide for re-entry into `implement` or `implement-finish` after interruption or compaction.

## Re-entry

1. Run `session reactivate --session-dir <session> --host <platform>`, then `status show --resume` before taking any build or finish step.
2. Read the documents named in `governing` as the [resume rules](../SKILL.md#invocation) set, and any session-relative evidence named in that output, then read the changes in each retained worktree, then execute its `action` at the matching workflow stage.

## Single-word actions

- `plan`, `approval`: resume grounding and approval in [implement build](verbs/implement.md).
- `writer`: reconcile the active host handle for `writer-open`; never land a writer that is still running.
- `adjudicate`: inspect `evidence` and resolve findings under [adjudication](review-rules.md#adjudicate) and [fix routing](review-rules.md#fix) (plan review during build; code review during finish).
- `re-check`: resume verification sign-off in [implement finish](verbs/implement-finish.md).
- `brief verifier`: belongs to verification sign-off once a code review round exists; otherwise belongs to the full-check step, which launches code review 1 alongside it. Reconcile any retained verifier lead handle first.

## States requiring host reconciliation

`status show --resume` cannot observe live host subagent handles or uncommitted conflict intent:

- `integration-conflict`: inspect both tasks' intents, resolve within both tasks' changes, their undeclared tests included, run the returned `action`, then rerun `worktree land` with the original task list and `--no-check`.
- `writer-open` with `untouched: true` (clean checkout at base, no report): an active writer looks identical, so check host handles first. Only when no handle is alive for that launch, rerun `worktree create` without `--relaunch` (no prior writer needs stopping) and launch on the returned brief; with an active or unknown handle, launch nothing.
- `review-pending`: check whether a verifier lead is still running before making any checkout edit.
- `inspection-pending`, `manual-complete-pending`: resume final inspection in [implement finish](verbs/implement-finish.md); note that any repair invalidates prior inspection rulings.
- `native-pending`: match each live handle or saved reply before consuming or reporting it failed.
- `complete`: finish any remaining [worktree cleanup](worktree-cleanup.md) and stop. Rerun `report complete` only after a squash, chained before that cleanup. Route a new change request, or one to finalise the walkthrough, through [follow-up](follow-up.md).

## Resuming reviews and handles

- **Reviews and native slots:** read `round` for the saved level and pins. Supply pins as one `--pins` value (omit the flag when null) and pass any status `resumeRef` via `--resume-ref`.
- **Relaunches:** verify every live subagent handle against recorded launches before starting a replacement; relaunching marks the earlier writer stopped, and the two-writer rule in `hostRules` still holds.
