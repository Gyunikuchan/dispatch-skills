# ADR 0008: Task-based plans and bounded parallel writers

- **Status**: Accepted
- **Date**: 2026-10-02
- **Updated**: 2026-12-29
- **Audience**: Maintainers

## Context

People need to understand task outcomes and dependencies. Writers need bounded authority, relevant context and checkable completion. Parallelism helps only when task boundaries justify the cost of orientation, verification and integration.

The orchestrator applying every review fix made it both adjudicator and author, with expensive-model edits for large fixes and no separation between ruling and repair.

## Decision

### 1. Meaningful task boundaries

Group tightly coupled changes under one owner. Separate substantial independent outcomes when interfaces are settled and completion can be checked separately. Express semantic dependencies even when tasks edit different files. One task is valid; parallelism is an opportunity rather than a decomposition quota.

### 2. Isolated writers and verified integration

- **One worktree per writer.** Concurrent writers get separate task worktrees for attribution and isolation.
- **Submissions are claims.** Inspect changes and evidence independently and verify interactions.
- **Tier per task.** A writer runs on the coding tier unless its plan task declares `- Tier: utility`, for a well-specified, self-contained task. A failed one escalates to the coding tier ([ADR 0015](0015-subagent-routing-and-dispatch-rules.md#stage-boundary-continuation-and-escalation)).
- **Integration-only checks.** A plan ends a check that needs every task with `(integration-only)` ([plan template](../../skills/dispatch/references/templates/plan.md)). The writer brief lists the other checks as the writer's own and names the marked ones as the host's, and `check run` still runs them all. Why: a writer's worktree lacks the other tasks, so such a check fails there for reasons the writer cannot fix. Rejected: naming these checks only in `### Constraints`, because the brief then lists them among the writer's checks and relies on the writer to subtract them.
- **Plans state behaviour; writers choose the tests.** Landing accepts test files that the task did not list, names them in its result, and refuses one that an unordered task lists ([`worktree land`](../../skills/dispatch/references/toolkit.md#worktree-land)). The [plan testing rule](../../skills/dispatch/references/templates/quality-bar.md) asks for behaviour, and for check commands that already run. Why: landing refused each unlisted file, so authors predicted every test that might change. In four plans of one repository, 44 of 104 declared test files were changed by no task (one plan declared 66 and used 32), and a writer had to return `NEEDS_CONTEXT` over an unlisted test that its change broke. Rejected: a prose-only change, because authors would keep listing tests to avoid the refusal; removing check commands, because the baseline, the full check, the delivery gate and credited checks run from them. Risk that remains: a writer can weaken a test outside its task to get a pass, and the sample is small. The orchestrator reads each undeclared test after landing, and code review reads every changed test.
- **One call per step.** [`worktree create --brief`](../../skills/dispatch/references/toolkit.md#worktree-create) sets up a task and [`worktree land`](../../skills/dispatch/references/toolkit.md#worktree-land) lands ready tasks. A land may defer or reuse checks, but that never lowers the bar: `worktree deliver` and `report complete` still require current evidence for every criterion.

A worktree holds tracked files only, so a repo that resolves packages through ignored installed files can load the parent checkout's copies, and a check can pass against code that is not delivered. The plan records the repo's setup command under `### Constraints`, which every writer brief embeds; each writer runs it in its task worktree and the orchestrator in the integration worktree before the first command that needs it, and again after recreation or a dependency change. Each worktree pays for the setup. Rejected: a `config.jsonc` hook, because configuration sits beside the skill and not in one repo, and package-manager detection, because it ties Dispatch to one toolchain and adds a check to every other repo.

### 3. Recoverable delivery

Preserve unrelated caller work and recovery evidence. Reconcile writer state before retrying, and obtain user consent before discarding work.

### 4. Review fix routing

- **Rulings and repair are separate.** The [fix rules](../../skills/dispatch/references/review-rules.md#fix) own the routing: the orchestrator applies plan, design and standalone review fixes, and in implementation hands a fix to a writer when it expects more than about five turns of its own on it, the measure that [routing](0015-subagent-routing-and-dispatch-rules.md#capability-tiers-and-roles) applies to all work. Why: an orchestrator that applies every fix is both adjudicator and author, and pays lead-model rates for large edits.
- **Fixes run in the integration worktree, one set at a time.** A fix writer gets a fresh compact brief and no new worktree, so each delta stays attributable ([writer and utility fixes](../../skills/dispatch/references/review-fixes.md#writer-and-utility-fixes), [implement finish guide](../../skills/dispatch/references/verbs/implement-finish.md)).

## Consequences and trade-offs

Meaningful tasks and focused briefs reduce unrelated context. Separate worktrees and serial integration add cost but make ownership and interactions inspectable. Conservative dependencies can limit concurrency. No percentage improvement in speed or token use is established by this record.

Writer-routed fixes keep code context with the task owner at the cost of one launch per fix set; small fixes stay cheap with the orchestrator. The implementation guides own sequencing and writer handoffs: [build](../../skills/dispatch/references/verbs/implement.md), then [finish](../../skills/dispatch/references/verbs/implement-finish.md). The [toolkit contract](../../skills/dispatch/references/toolkit.md) owns worktree operations, evidence, delivery preconditions and recovery.
