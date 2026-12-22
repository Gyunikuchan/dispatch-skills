# ADR 0008: Task-based plans and bounded parallel writers

- **Status**: Accepted
- **Date**: 2026-10-02
- **Updated**: 2026-12-21
- **Audience**: Maintainers

## Context

People need to understand task outcomes and dependencies. Writers need bounded authority, relevant context and checkable completion. Parallelism helps only when task boundaries justify the cost of orientation, verification and integration.

The orchestrator applying every review fix made it both adjudicator and author, with expensive-model edits for large fixes and no separation between ruling and repair.

## Decision

### 1. Meaningful task boundaries

Group tightly coupled changes under one owner. Separate substantial independent outcomes when interfaces are settled and completion can be checked separately. Express semantic dependencies even when tasks edit different files. One task is valid; parallelism is an opportunity rather than a decomposition quota.

### 2. Isolated writers and verified integration

Give concurrent writers separate task worktrees for attribution and isolation. Writer submissions remain claims: independently inspect changes and evidence and verify interactions. A writer runs on the coding tier unless its plan task declares `- Tier: utility`, which routes a well-specified, self-contained task to the utility tier with the same worktree, write paths and lifecycle, and a failed one escalates to the coding tier ([ADR 0015](0015-subagent-routing-and-dispatch-rules.md#stage-boundary-continuation-and-escalation)); a heading may group `[MODIFY]` paths that take one change note, and each path keeps its own ownership.

Setup and landing take one call per step. `worktree create <task> --brief --host <platform>` runs the launch-independent brief gates, creates the worktree and renders the writer brief; a render failure keeps the worktree and open launch, and a rerun renders for them. `worktree land T1,T2` lands disjoint ready tasks in the given order and stops at the first refusal with earlier tasks kept. It runs one check over the union of their automated criteria; `--no-check` defers it to one wave `check run`, and `--no-reuse` forces the check to run every command, since the check serves a clean-tree pass by default. Deferral and reuse never lower the bar: `worktree deliver` and `report complete` still require current evidence for every criterion.

A worktree holds tracked files only, so a repo that resolves packages through ignored installed files can load the parent checkout's copies, and a check can pass against code that is not delivered. The plan records the repo's setup command under `### Constraints`, which every writer brief embeds; each writer runs it in its task worktree and the orchestrator in the integration worktree before the first command that needs it, and again after recreation or a dependency change. Each worktree pays for the setup. Rejected: a `config.jsonc` hook, because configuration sits beside the skill and not in one repo, and package-manager detection, because it ties Dispatch to one toolchain and adds a check to every other repo.

### 3. Recoverable delivery

Preserve unrelated caller work and recovery evidence. Reconcile writer state before retrying, and obtain user consent before discarding work.

### 4. Review fix routing

Plan and design fixes stay with the orchestrator. In implementation integration, the orchestrator keeps only a fix that costs less inline than a launch; every other one gets a fresh compact brief, on the utility tier for a small, mechanical or prose fix and on the coding tier for coupled logic or for a task that landed on utility. Standalone review uses direct orchestrator fixes.

A writer fix runs in the integration worktree, not a new worktree: the brief names the worktree's absolute path as the only write root with the fix's explicit paths, and the writer runs no Git writes and no toolkit. Fix sets run serially with no other agent editing that worktree until the delta commits. The orchestrator checks the delta against the assignment for path containment and non-emptiness, then commits through the existing review-fix path with the same verification and review as any fix. A late fix starts a fresh writer, not the idle task writer; when a fix writer's handle is lost, its replacement launches at the same routed model and effort with the same brief. A cross-ownership fix is scoped from the task owning the defective behaviour. See [fix scope](../../skills/dispatch/references/review-rules.md#fix) and the [implementation reference](../../skills/dispatch/references/verbs/implement.md).

## Consequences and trade-offs

Meaningful tasks and focused briefs reduce unrelated context. Separate worktrees and serial integration add cost but make ownership and interactions inspectable. Conservative dependencies can limit concurrency. No percentage improvement in speed or token use is established by this record.

Writer-routed fixes keep code context with the task owner at the cost of one launch per fix set; small fixes stay cheap with the orchestrator. The [implementation reference](../../skills/dispatch/references/verbs/implement.md) owns sequencing and writer handoffs. The [toolkit contract](../../skills/dispatch/references/toolkit.md) owns worktree operations, evidence, delivery preconditions and recovery.
