# Implement: build

This part builds an approved plan (from the `plan` verb, a design increment or this run) and ends at the last landing. The [finish guide](implement-finish.md) owes the rest: the full check that covers the unchecked landings, criteria inspection, delivery and cleanup.

## Procedure

Resolve the [governing spec](../spec-stage.md#readers-and-document-layers) and plan, following the plan's `Parent` line through a design when present. For an objective, author the [spec](../spec-authoring.md#resolve-and-author) and [plan](plan.md) first. When authoring a design, follow the [design guide](design.md); for a supplied design, follow the [ordered increment loop](design.md#implement-an-approved-design) before this single-plan procedure. A child orchestrator assigned an increment follows its brief instead of the design route.

1. **Ground and approve**, so that writers build a plan that rests on verified repo facts and that the user accepts.
   - Ground each plan or design that this invocation authors under [phases](../grounding.md#phases).
   - Bind spec, plan and optional design in the ledger: fix `lint run <plan>` errors, `ledger append <file>` the `bind` record it returns and weigh `lintWarnings`.
   - Record the [run level](../spec-stage.md#run-level) of a plan you authored before its first review (each append returns the next record), because the level sets the roster and cap.
   - Run plan review (`review run <plan>`) when no completed round covers the current spec and plan hashes, or when the user asks. So that the waits overlap, start step 2 in the same turn and, unless [approval](../spec-stage.md#approval) puts review first, ask for approval.
   - Resolve plan findings and escalations, while the user decides if asked, then append the approval tuple. When a plan-review slot failed, follow [failed-slot coverage](../review-coverage.md#failed-slot-coverage). When no later round reads a fix batch, run a lite review under [check the fix](../review-rules.md#check-the-fix).
2. **Baseline**, so that a failure that was there before is not blamed on the build.
   - Run `check run`, in the background where the host can. It records the failures: treat them as known, apart from later regressions. If the plan's `Constraints` names a setup command, first run `check run --open` and execute the command in the returned checkout, so that checks test the right dependencies.
   - The first `worktree create` waits for the baseline and the settled review. Its `baseline-pending` refusal (for example after a moved caller or a new plan command) means: rerun `check run`, then retry.
3. **Create worktrees**, for all ready independent tasks in one turn.
   - Run `worktree create <task> --brief` within `doctor run` `writeConcurrency`. Launch a native writer on each result `briefPath` and retain it by task ID and launch number.
   - A dependent writer builds on its prerequisites, so create its worktree only after their affected tests (those that import or exercise their paths) pass in the integration checkout, the worktree that collects landed tasks.
   - Rerun the setup command in the integration worktree before the next check or test there when that worktree was recreated or refreshed, or a landed task changed installed dependencies.
4. **Supervise writers.** A writer's reply, in the form its brief sets, ends its launch; a review fix replies inline.
   - Read `reportPath` when status is not `DONE`, concerns exceed 0, or integration or verification fails. A shortcut-only concern is recorded, not repaired or escalated, because it already names its limit and upgrade trigger.
   - Continue a `coding` writer that fails a check before landing.
   - A `utility` task that fails a check or code review moves to `coding` under [fix routing](../review-rules.md#fix), without continuation. Before you land it, run `worktree create <task> --relaunch --tier coding --brief`, which keeps its edits; once landed, brief a `coding` fix on the integration worktree. `help worktree create` covers a launch in any other state.
5. **Inspect and land**, so that only work you have seen becomes a base for other work.
   - Inspect each delta: the report's concerns, `git diff --stat`, untracked files and the ranges those concerns name. Read the whole delta when a not-yet-launched task lists this one in `Prerequisites` or plan Risk is `high`, because a miss there spreads or costs most.
   - Land ready tasks with disjoint paths in one call (`worktree land T1,T2 --no-check`), because overlapping paths can conflict and the call stops at its first refusal. Every landing takes `--no-check`, as the full check tests the whole integrated tree.
   - Resolve a conflict in the integration worktree, within both tasks' paths and after inspecting both intents, then run `worktree continue` or `worktree abort`.
   - Repair a failed test or check under [fix routing](../review-rules.md#fix) and rerun it.

A verified scope overrun, concern, conflict or red baseline ends in a repair, a plan clarification, a retry, retention for recovery or a material decision put to the user.

Edit living plans and designs in place under the [revision protocol](../spec-stage.md#revision-protocol). Notify only the writers whose paths or criteria change; keep their handles and completed work, and continue independent writers.

Record a writer that you stop for good with `worktree abandon <task> --reason <reason>`. Run `worktree close --reason <reason>` only when the user ends the work, because a closed session cannot continue and a revised plan uses the same checkout. Discarding work follows the [user gate](../decision-frame.md#user-gate-boundaries). Record unresolved conflicts and retained candidates.

Once the last task has landed, read the [finish guide](implement-finish.md) in that turn and continue there, from the criteria inspection.

On interruption or compaction, follow [implement recovery](../implement-recovery.md).
