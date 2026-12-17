# Dispatch rules

## Launch

<!-- role: host, child-orchestrator -->
Give each subagent, which starts without your context, a self-contained brief (objective, decisions, constraints, current state, next action, required evidence) with paths resolved and owned paths named for the recipient; never repeat workspace rule files.
<!-- /role: host, child-orchestrator -->

<!-- role: explorer, verifier-lead -->
Give each subagent a self-contained brief (objective, decisions, constraints, current state, next action, required evidence) with paths resolved and owned paths named for the recipient; never repeat workspace rule files.
<!-- /role: explorer, verifier-lead -->

<!-- role: host, child-orchestrator -->
Request fresh context (no parent history) via the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.
<!-- /role: host, child-orchestrator -->

<!-- role: host -->
When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).
<!-- /role: host -->

<!-- role: host, child-orchestrator, explorer, verifier-lead -->
Launch each subagent as its `launchAs` line states, taking the tool's model and any effort control from it (omit effort when it says `no effort set`); if one fails, continue it or launch the next model the user configured for cost and capability; never substitute or inherit.
<!-- /role: host, child-orchestrator, explorer, verifier-lead -->

<!-- role: host -->
Only a child orchestrator inherits its tier.
<!-- /role: host -->

<!-- role: child-orchestrator, explorer, verifier-lead -->
{{utilityLaunch}}
<!-- /role: child-orchestrator, explorer, verifier-lead -->

<!-- role: host, child-orchestrator, explorer -->
Launch each agent that writes a file write-capable and each research explorer read-only: a read-only launch cannot write its output, and a write-capable research explorer can edit unreviewed files.
<!-- /role: host, child-orchestrator, explorer -->

<!-- role: host, child-orchestrator -->
If the host cannot apply the launch or configured models run out, report a blocker with retained evidence and launch nothing.
<!-- /role: host, child-orchestrator -->

## Await and continue

<!-- role: host, child-orchestrator, explorer, verifier-lead -->
Await completion notices; never poll status, reread outputs or sleep-loop while work runs.
<!-- /role: host, child-orchestrator, explorer, verifier-lead -->

<!-- role: host, child-orchestrator -->
Retain handles until run end or host drop. Continue a retained agent with a targeted reaction when a follow-up depends on its prior reading, already paid for; it keeps its model, write boundary and reply rules. Follow-ups reply inline without files unless writing newly assigned paths (child increment continuation, new map or evidence paths; an assigned review fix also replies inline); never overwrite an existing `replyPath`, `reportPath` or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling any prior launch) or for a new review round; never replace or duplicate work just for fresh context.
<!-- /role: host, child-orchestrator -->

## Replies and fallback

<!-- role: host, child-orchestrator, explorer, verifier-lead -->
Treat replies as claims and verify load-bearing claims at source.
<!-- /role: host, child-orchestrator, explorer, verifier-lead -->

<!-- role: explorer, verifier-lead -->
{{fallback}}
<!-- /role: explorer, verifier-lead -->

<!-- role: child-orchestrator -->
Return `blocked` when you cannot launch native subagents in your own context; the parent then runs this increment itself.
<!-- /role: child-orchestrator -->

## Explorer leads

<!-- role: host, child-orchestrator, explorer -->
An explorer lead, which the orchestrator or a child orchestrator launches, may launch explorers; an explorer launches nothing.
<!-- /role: host, child-orchestrator, explorer -->

## Two writers

<!-- role: host, child-orchestrator -->
Two writers never share a worktree: each lands as one task's change.
<!-- /role: host, child-orchestrator -->

## Write boundaries

<!-- role: host, child-orchestrator -->
Each role writes only inside its boundary; no role runs Git write commands ([Git boundary](quality-bar.md#shared)). You launch:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs no toolkit except `lint run` on an assigned map.
- Writer (Coding): writes assigned task paths, or the integration worktree for a review or verification fix.
- Reviewer or voice (Reasoning): launches nothing and reads directly; writes `replyPath` only.
- Explorer lead or explorer, map or research (Utility): an explorer lead may launch explorers under its brief rule; each writes its assigned map only, partial maps included, and replies inline (research).
- Verifier lead (Coding): may launch verifiers; writes only under the session verification directory.
<!-- /role: host, child-orchestrator -->
<!-- role: host -->
- Child orchestrator (inherited tier): may launch Utility, Coding and Reasoning roles; writes only what its brief assigns.
<!-- /role: host -->
