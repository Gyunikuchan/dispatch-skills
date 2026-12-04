# Delegation

## Launch

<!-- role: host, child-orchestrator, writer, explorer -->
Give each subagent a self-contained brief: objective, decisions, constraints, current state, next action and required evidence, with paths resolved and owned paths named for the recipient; never repeat workspace rule files.
<!-- /role: host, child-orchestrator, writer, explorer -->

<!-- role: host, child-orchestrator, writer -->
Request fresh context without parent history through the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.
<!-- /role: host, child-orchestrator, writer -->

<!-- role: host -->
When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).

Except a child orchestrator (inherited), launch every native subagent, explorer, utility worker, writer and voice exactly as the result's `launchAs` line states: try configured models in order, never substitute or inherit otherwise.
<!-- /role: host -->

<!-- role: child-orchestrator -->
Launch every native subagent exactly as the result's `launchAs` line states: try configured models in order, never substitute or inherit otherwise. {{utilityLaunch}}
<!-- /role: child-orchestrator -->

<!-- role: writer, explorer -->
{{utilityLaunch}} Launch every subagent exactly this way: try configured models in order, never substitute or inherit otherwise.
<!-- /role: writer, explorer -->

<!-- role: host, child-orchestrator, writer -->
If the host cannot apply the launch, report a blocker with retained evidence; do not launch without it.
<!-- /role: host, child-orchestrator, writer -->

<!-- role: writer -->
Require every launched agent to run no Git write commands and no toolkit. For tedious, simple edits inside your task paths, you may launch utility workers on explicit disjoint paths inside your task paths, with no path shared between two running utility workers; require each to launch nothing (no token limit), inspect its delta, and run task verification yourself.
<!-- /role: writer -->

## Await and continue

<!-- role: host, child-orchestrator, writer, explorer -->
Await completion notices; never poll status, reread outputs or sleep-loop while work runs.
<!-- /role: host, child-orchestrator, writer, explorer -->

<!-- role: host, child-orchestrator, writer -->
Retain handles until run end or host drop. Continue any retained agent with a concise targeted reaction when a follow-up depends on its prior reading; it keeps its model, write boundary and reply rules. Follow-ups return inline without files unless writing newly assigned paths (such as child increment continuation, newly assigned map or evidence paths, or an assigned review fix, which also replies inline), and never overwrite an existing `replyPath`, `reportPath` or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling any prior launch), or for a new review round. Never replace or duplicate work only for fresh context.
<!-- /role: host, child-orchestrator, writer -->

## Replies and fallback

<!-- role: host, child-orchestrator, writer, explorer -->
Treat replies as claims and verify load-bearing claims at source.
<!-- /role: host, child-orchestrator, writer, explorer -->

<!-- role: host, writer, explorer -->
When you have no tool to launch a subagent, do the work yourself and say so in your reply.
<!-- /role: host, writer, explorer -->

<!-- role: child-orchestrator -->
Return `blocked` when you cannot launch native subagents in your own context; the parent then runs this increment itself.
<!-- /role: child-orchestrator -->

## Lead explorers

<!-- role: host, child-orchestrator, writer, explorer -->
An explorer launched by the orchestrator, a child orchestrator or a writer is a lead and may nest one level; a nested explorer launches nothing.
<!-- /role: host, child-orchestrator, writer, explorer -->

<!-- role: writer -->
For heavy reading outside your task paths, you may launch a research explorer that edits no files (token limit {{contextLimit}}, reply size limit {{replyLimit}} UTF-8 bytes); read files you edit yourself.
<!-- /role: writer -->

## Two writers

<!-- role: host, child-orchestrator, writer -->
Two writers never share a worktree. A utility worker under a writer is not a second writer.
<!-- /role: host, child-orchestrator, writer -->

## Write boundaries

<!-- role: host, child-orchestrator, writer -->
Each role launches only the roles listed for it and writes only inside its boundary; no role runs Git write commands ([Git boundary](quality-bar.md#shared)).

- Utility worker (Utility; launched by the orchestrator, a child orchestrator or a writer): launches nothing; writes assigned paths only; runs no toolkit except `lint run` on an assigned map.
<!-- /role: host, child-orchestrator, writer -->
<!-- role: host, child-orchestrator -->
- Writer (Coding; launched by the orchestrator or a child orchestrator): may launch a research explorer or utility worker; writes assigned task paths, or the integration worktree for a review fix.
- Reviewer or voice (Reasoning; launched by the orchestrator or a child orchestrator): launches nothing and reads directly; writes `replyPath` only.
<!-- /role: host, child-orchestrator -->
<!-- role: host, child-orchestrator, writer -->
- Explorer, map or research (Utility; launched by the orchestrator, a child orchestrator, a lead explorer or a writer): may launch a nested explorer under its brief rule; writes its assigned map only, partial maps of nested explorers included, and replies inline (research).
<!-- /role: host, child-orchestrator, writer -->
<!-- role: host -->
- Child orchestrator (inherited tier; launched by the orchestrator): may launch Utility, Coding and Reasoning roles; writes increment session files only.
<!-- /role: host -->
