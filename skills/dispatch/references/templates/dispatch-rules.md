# Dispatch rules

## Launch

<!-- role: host, child-orchestrator, explorer -->
Give each subagent a self-contained brief: objective, decisions, constraints, current state, next action and required evidence, with paths resolved and owned paths named for the recipient; never repeat workspace rule files.
<!-- /role: host, child-orchestrator, explorer -->

<!-- role: host, child-orchestrator -->
Request fresh context without parent history through the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.
<!-- /role: host, child-orchestrator -->

<!-- role: host -->
When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).

Launch every native subagent except a child orchestrator (inherited) exactly as its `launchAs` line states: if one fails, continue it or launch the next model the user configured for cost and capability; never substitute or inherit.
<!-- /role: host -->

<!-- role: child-orchestrator -->
Launch every native subagent as its `launchAs` line states: if one fails, continue it or launch the next model the user configured for cost and capability; never substitute or inherit. {{utilityLaunch}}
<!-- /role: child-orchestrator -->

<!-- role: explorer -->
{{utilityLaunch}} Launch every subagent exactly this way: if one fails, continue it or launch the next model the user configured for cost and capability; never substitute or inherit.
<!-- /role: explorer -->

<!-- role: host, child-orchestrator -->
If the host cannot apply the launch or configured models run out, report a blocker with retained evidence; do not launch without it.
<!-- /role: host, child-orchestrator -->

## Await and continue

<!-- role: host, child-orchestrator, explorer -->
Await completion notices; never poll status, reread outputs or sleep-loop while work runs.
<!-- /role: host, child-orchestrator, explorer -->

<!-- role: host, child-orchestrator -->
Retain handles until run end or host drop. Continue any retained agent with a concise targeted reaction when a follow-up depends on its prior reading; it keeps its model, write boundary and reply rules. Follow-ups return inline without files unless writing newly assigned paths (such as child increment continuation, newly assigned map or evidence paths, or an assigned review fix, which also replies inline), and never overwrite an existing `replyPath`, `reportPath` or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling any prior launch), or for a new review round. Never replace or duplicate work only for fresh context.
<!-- /role: host, child-orchestrator -->

## Replies and fallback

<!-- role: host, child-orchestrator, explorer -->
Treat replies as claims and verify load-bearing claims at source.
<!-- /role: host, child-orchestrator, explorer -->

<!-- role: host, explorer -->
Only when you have no tool to launch a subagent, do the work yourself and say so in your reply.
<!-- /role: host, explorer -->

<!-- role: child-orchestrator -->
Return `blocked` when you cannot launch native subagents in your own context; the parent then runs this increment itself.
<!-- /role: child-orchestrator -->

## Lead explorers

<!-- role: host, child-orchestrator, explorer -->
An explorer launched by the orchestrator or a child orchestrator is a lead and may nest one level; a nested explorer launches nothing.
<!-- /role: host, child-orchestrator, explorer -->

## Two writers

<!-- role: host, child-orchestrator -->
Two writers never share a worktree.
<!-- /role: host, child-orchestrator -->

## Write boundaries

<!-- role: host, child-orchestrator -->
Each role writes only inside its boundary; no role runs Git write commands ([Git boundary](quality-bar.md#shared)).

- Utility worker (Utility; launched by the orchestrator or a child orchestrator): launches nothing; writes assigned paths only; runs no toolkit except `lint run` on an assigned map.
- Writer (Coding; launched by the orchestrator or a child orchestrator): writes assigned task paths, or the integration worktree for a review fix.
- Reviewer or voice (Reasoning; launched by the orchestrator or a child orchestrator): launches nothing and reads directly; writes `replyPath` only.
- Explorer, map or research (Utility; launched by the orchestrator, a child orchestrator or a lead explorer): may launch a nested explorer under its brief rule; writes its assigned map only, partial maps of nested explorers included, and replies inline (research).
<!-- /role: host, child-orchestrator -->
<!-- role: host -->
- Child orchestrator (inherited tier; launched by the orchestrator): may launch Utility, Coding and Reasoning roles; writes increment session files only.
<!-- /role: host -->
