# Dispatch rules

## Launch

<!-- role: host, explorer, verifier-lead -->
Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.
<!-- /role: host, explorer, verifier-lead -->

<!-- role: host -->
Request fresh context (no parent history) via the host's control; if unsupported or unverifiable, continue and note it once in the final handoff. Tell utility workers and writers to return early when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

With `(pins)`, pass `--pins "<pins>"` on every `delegate run` and `review run`.
<!-- /role: host -->

<!-- role: host, explorer, verifier-lead -->
Launch each subagent as its `launchAs` line states (model, effort, omit for `no effort set`; write-capable when writing). On failure, continue it or try the next listed model; never substitute or inherit.
<!-- /role: host, explorer, verifier-lead -->

<!-- role: explorer, verifier-lead -->
{{utilityLaunch}}
<!-- /role: explorer, verifier-lead -->

<!-- role: host, explorer -->
Launch research explorers read-only to prevent unreviewed edits.
<!-- /role: host, explorer -->

<!-- role: host -->
If a launch fails or configured models run out, launch no substitute: do explorer/utility work yourself and report it; otherwise take the guide's fallback or report a blocker.

Change Dispatch config only when the user asks.
<!-- /role: host -->

## Await and continue

<!-- role: host, explorer, verifier-lead -->
Await completion notices; never poll or sleep.
<!-- /role: host, explorer, verifier-lead -->

<!-- role: host -->
Continue a retained agent only for an immediate same-stage follow-up, or a verifier lead across stages (preserving IDs/records); it keeps its model, write boundary and reply rules.
<!-- /role: host -->

<!-- role: verifier-lead -->
Continue a retained verifier only for an immediate follow-up; it keeps its model, write boundary and reply rules.
<!-- /role: verifier-lead -->

<!-- role: host -->
Retain handles until run end or host drop. Follow-ups reply inline and write only newly assigned paths or a map they are asked to correct (never overwriting `replyPath`, `reportPath` or another map). Launch fresh for anything else (later stage, late fix, new topic, review round) or after a failed continue (reconcile first).
<!-- /role: host -->

## Replies and fallback

<!-- role: explorer -->
Treat replies as claims; verify load-bearing ones at source.
<!-- /role: explorer -->

<!-- role: host, explorer, verifier-lead -->
Without a subagent tool, do the work yourself sequentially and note it.
<!-- /role: host, explorer, verifier-lead -->

## Explorer leads

<!-- role: host, explorer -->
An explorer lead (orchestrator-launched) may launch explorers; an explorer launches nothing.
<!-- /role: host, explorer -->

## Two writers

<!-- role: host -->
Two task writers never share a worktree: each lands as one change.
<!-- /role: host -->

## Write boundaries

<!-- role: host -->
Store temporary files in `<session>/.state/scratch/` and assign it to utility workers. Each role writes only within its boundary and runs no Git writes:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs only assigned toolkit commands (never ledger-appending ones).
- Writer (Coding or Utility): writes task paths and needed tests, or the integration worktree for review/verification fixes.
- Reviewer or voice (Reasoning): launches nothing, reads directly, writes `replyPath` only.
- Explorer lead or explorer (Utility): writes assigned/partial map only; replies inline (research).
- Verifier lead (Utility; may launch verifiers) or verifier (Coding): writes session verification directory and disposable copies only.
<!-- /role: host -->
