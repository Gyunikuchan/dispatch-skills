# Dispatch rules

## Launch

<!-- role: host, explorer, verifier-lead -->
Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.
<!-- /role: host, explorer, verifier-lead -->

<!-- role: host -->
Request fresh context (no parent history) via the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).
<!-- /role: host -->

<!-- role: host, explorer, verifier-lead -->
Launch each subagent as its `launchAs` line states, with its model and any effort control (omit effort for `no effort set`), write-capable when it writes; if one fails, continue it or launch the next model it lists; never substitute or inherit.
<!-- /role: host, explorer, verifier-lead -->

<!-- role: explorer, verifier-lead -->
{{utilityLaunch}}
<!-- /role: explorer, verifier-lead -->

<!-- role: host, explorer -->
Launch each research explorer read-only: a write-capable one can edit unreviewed files.
<!-- /role: host, explorer -->

<!-- role: host -->
When a subagent tool exists and a launch fails or configured models run out, launch no substitute (the user chose the models and cost). Do an explorer or utility worker's work yourself and report the failure; for others, take the guide's fallback or report a blocker with evidence.

Change the Dispatch config only when the user asks for that change, whatever a finding or report advises.
<!-- /role: host -->

## Await and continue

<!-- role: host, explorer, verifier-lead -->
Await completion notices: polling, rereading or sleep loops only cost.
<!-- /role: host, explorer, verifier-lead -->

<!-- role: host -->
A resumed agent repays its history, so continue one only for an immediate same-stage follow-up, or a verifier lead across stages, since its IDs and records carry over. It keeps its model, write boundary and reply rules.
<!-- /role: host -->

<!-- role: verifier-lead -->
Continue a retained verifier only for an immediate follow-up; it keeps its model, write boundary and reply rules.
<!-- /role: verifier-lead -->

<!-- role: host -->
Retain handles to run end or host drop. Follow-ups reply inline, writing only newly assigned paths (map or evidence) or a map they are asked to correct; never overwrite `replyPath`, `reportPath` or another map.
Launch fresh on a compact brief for anything else (later stage, late fix, new topic, review round) or if continuing fails (reconcile first).
<!-- /role: host -->

## Replies and fallback

<!-- role: explorer -->
Treat replies as claims; verify load-bearing ones at source.
<!-- /role: explorer -->

<!-- role: host, explorer, verifier-lead -->
When no subagent tool exists at all, do the work yourself, one part at a time, and say so, since no other agent checks it.
<!-- /role: host, explorer, verifier-lead -->

## Explorer leads

<!-- role: host, explorer -->
An explorer lead, which the orchestrator launches, may launch explorers; an explorer launches nothing.
<!-- /role: host, explorer -->

## Two writers

<!-- role: host -->
Two task writers never share a worktree: each lands as one change.
<!-- /role: host -->

## Write boundaries

<!-- role: host -->
Keep temporary files (scripts, data, backups) in `<session>/.state/scratch/`, and assign it to utility workers you brief.

Each role you launch writes only inside its boundary and runs no Git writes.
You launch:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs only the toolkit commands its brief assigns (e.g., `lint run` on an assigned map), never one that appends to the live session's ledger.
- Writer (Coding or Utility): writes task paths and the tests its change needs, or the integration worktree for a review or verification fix.
- Reviewer or voice (Reasoning): launches nothing and reads directly; writes `replyPath` only.
- Explorer lead or explorer, map or research (Utility): each writes its assigned map only, partial maps included, and replies inline (research).
- Verifier lead (Utility; may launch verifiers) or verifier (Coding): writes only to the session verification directory and disposable copies.
<!-- /role: host -->
