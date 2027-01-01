# Dispatch rules

## Launch

<!-- role: host, child-orchestrator, explorer, verifier-lead -->
Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.
<!-- /role: host, child-orchestrator, explorer, verifier-lead -->

<!-- role: host, child-orchestrator -->
Request fresh context (no parent history) via the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.
<!-- /role: host, child-orchestrator -->

<!-- role: host -->
When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).
<!-- /role: host -->

<!-- role: host, child-orchestrator, explorer, verifier-lead -->
Launch each subagent as its `launchAs` line states, with its model and any effort control (omit effort for `no effort set`), write-capable when it writes; if one fails, continue it or launch the next model it lists; never substitute or inherit.
<!-- /role: host, child-orchestrator, explorer, verifier-lead -->

<!-- role: host -->
Only a child orchestrator takes the parent's tier: set the parent's model and any effort control explicitly, unless the host section says that it inherits them.
<!-- /role: host -->

<!-- role: child-orchestrator, explorer, verifier-lead -->
{{utilityLaunch}}
<!-- /role: child-orchestrator, explorer, verifier-lead -->

<!-- role: host, child-orchestrator, explorer -->
Launch each research explorer read-only: a write-capable one can edit unreviewed files.
<!-- /role: host, child-orchestrator, explorer -->

<!-- role: host, child-orchestrator -->
When a subagent tool exists and a launch fails or configured models run out, launch no substitute (the user chose the models and cost). Do an explorer or utility worker's work yourself and report the failure; for others, take the guide's fallback or report a blocker with evidence.

Change the Dispatch config only when the user asks for that change, whatever a finding or report advises.
<!-- /role: host, child-orchestrator -->

## Await and continue

<!-- role: host, child-orchestrator, explorer, verifier-lead -->
Await completion notices: polling, rereading or sleep loops only cost.
<!-- /role: host, child-orchestrator, explorer, verifier-lead -->

<!-- role: host, child-orchestrator -->
A resumed agent repays its history, so continue one only for an immediate same-stage follow-up, or a verifier lead or child orchestrator across stages, since their IDs and records carry over. It keeps its model, write boundary and reply rules.
<!-- /role: host, child-orchestrator -->

<!-- role: verifier-lead -->
Continue a retained verifier only for an immediate follow-up; it keeps its model, write boundary and reply rules.
<!-- /role: verifier-lead -->

<!-- role: host, child-orchestrator -->
Retain handles to run end or host drop. Follow-ups reply inline, writing only newly assigned paths (child increment, map or evidence) or a map they are asked to correct; never overwrite `replyPath`, `reportPath` or another map.
Launch fresh on a compact brief for anything else (later stage, late fix, new topic, review round) or if continuing fails (reconcile first).
<!-- /role: host, child-orchestrator -->
<!-- role: child-orchestrator -->
Failed `utility` writers escalate to `coding`.
<!-- /role: child-orchestrator -->

## Replies and fallback

<!-- role: child-orchestrator, explorer -->
Treat replies as claims; verify load-bearing ones at source.
<!-- /role: child-orchestrator, explorer -->

<!-- role: host, explorer, verifier-lead -->
When no subagent tool exists at all, do the work yourself, one part at a time, and say so, since no other agent checks it.
<!-- /role: host, explorer, verifier-lead -->

<!-- role: child-orchestrator -->
Return `blocked` when you cannot launch native subagents at all (no subagent tool in your context); the parent then runs this increment itself.
<!-- /role: child-orchestrator -->

## Explorer leads

<!-- role: host, child-orchestrator, explorer -->
An explorer lead, which the orchestrator or a child orchestrator launches, may launch explorers; an explorer launches nothing.
<!-- /role: host, child-orchestrator, explorer -->

## Two writers

<!-- role: host, child-orchestrator -->
Two task writers never share a worktree: each lands as one change.
<!-- /role: host, child-orchestrator -->

## Write boundaries

<!-- role: host, child-orchestrator -->
Keep temporary files (scripts, data, backups) in `<session>/.state/scratch/`, and assign it to utility workers you brief.

Each role you launch writes only inside its boundary and runs no Git writes.
<!-- /role: host, child-orchestrator -->
<!-- role: child-orchestrator -->
The [Git boundary](../quality-bar.md#shared) lists them.
<!-- /role: child-orchestrator -->
<!-- role: host, child-orchestrator -->
You launch:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs only the toolkit commands its brief assigns (e.g., `lint run` on an assigned map), never one that appends to the live session's ledger.
- Writer (Coding or Utility): writes task paths and the tests its change needs, or the integration worktree for a review or verification fix.
- Reviewer or voice (Reasoning): launches nothing and reads directly; writes `replyPath` only.
- Explorer lead or explorer, map or research (Utility): each writes its assigned map only, partial maps included, and replies inline (research).
- Verifier lead (Utility; may launch verifiers) or verifier (Coding): writes only to the session verification directory and disposable copies.
<!-- /role: host, child-orchestrator -->
<!-- role: host -->
- Child orchestrator (inherited tier): may launch Utility, Coding and Reasoning roles; writes only what its brief assigns.
<!-- /role: host -->
