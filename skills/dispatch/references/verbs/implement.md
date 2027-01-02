# Implement: build

Builds an approved plan (from `plan`, a design increment or this run) through the last landing. The [finish guide](implement-finish.md) owes full verification, review, delivery and cleanup.

## Procedure

Resolve the [governing spec](../spec-stage.md#readers-and-document-layers) and plan, following `Parent` to any design. For an objective, author the [spec](../spec-authoring.md#resolve-and-author) and [plan](plan.md) first; for a design, use [design](design.md) or [design implement](design-implement.md) (which runs this per increment).

1. **Ground and approve** (`plan`, `approval`, `review run`, `adjudicate`, `brief fix-review-lite`), so writers build an accepted plan on verified facts.
   - Ground each plan/design this invocation authors under [phases](../grounding.md#phases).
   - Fix `lint run <plan>` errors, `ledger append <file>` its returned `bind` record, and weigh `lintWarnings`. Record an authored plan's [run level](../spec-stage.md#run-level) before its first review (sets roster and cap).
   - Run `review run <plan>` when no completed round covers current spec/plan hashes (recorded `non-intent` edits aside) or when requested. Overlap step 2 in the same turn and, unless [approval](../spec-stage.md#approval) puts review first, request approval.
   - Resolve findings while the user decides, then append the approval tuple. On a failed slot, follow [failed-slot coverage](../review-coverage.md#failed-slot-coverage). An accepted MUST plan fix requires another round past the cap (only the user may skip it); else follow [rounds and convergence](../review-rules.md#rounds-and-convergence).
2. **Baseline** (`check run`), so prior failures are not blamed on the build.
   - Run `check run` (background if supported); recorded failures are known. If `Constraints` names a setup command, run `check run --open` and execute setup in that checkout first.
   - First `worktree create` waits for baseline and settled review. On `baseline-pending` (e.g. moved caller or new plan command), rerun `check run` and retry.
3. **Create worktrees** (`worktree create`), batching ready independent tasks in one turn.
   - Run `worktree create <task> --brief` within `doctor run` `writeConcurrency`; launch a native writer per `briefPath` and retain it by task ID and launch number.
   - Create a dependent writer's worktree only after its prerequisites' affected tests pass in the integration checkout.
   - Rerun setup in the integration worktree before its next check when recreated, refreshed, or after dependency changes.
4. **Supervise writers** (`writer`). A writer's reply ends its launch (review fixes reply inline).
   - Read `reportPath` when status is not `DONE`, concerns > 0, or integration/verification fails. Record shortcut-only concerns without repair or escalation (limit and upgrade trigger are named).
   - Continue a `coding` writer that fails a check before landing. A `utility` task failing a check or review escalates to `coding` under [fix routing](../review-rules.md#fix) without continuation: before landing, `worktree create <task> --relaunch --tier coding --brief` (keeps edits); after landing, brief a `coding` fix on integration. `help worktree create` covers other states.
5. **Inspect and land** (`worktree land`, `worktree continue`), so later work builds on inspected code.
   - Inspect each delta: report concerns, `git diff --stat`, untracked files and concerned ranges; read the whole delta when a pending task lists it in `Prerequisites` or plan Risk is `high`, where misses spread or cost most.
   - Land disjoint ready tasks together (`worktree land T1,T2 --no-check`; stops at first refusal). Every landing uses `--no-check`, as the full check tests the integrated tree.
   - Read every `undeclaredTests` diff for weakened/deleted assertions.
   - Resolve conflicts in integration within what both tasks changed (undeclared tests included), after inspecting both intents, then run `worktree continue` or `worktree abort`. After `continue`, rerun `worktree land`: only its reply lists undeclared tests. Repair failures under [fix routing](../review-rules.md#fix) and rerun.

Resolve verified overruns, concerns, conflicts or red baselines via repair, clarification, retry, retention or a user decision. When a living plan or design needs edits, edit in place under the [revision protocol](../spec-stage.md#revision-protocol); notify only writers whose paths or criteria change and keep live handles and completed work.

Record permanently stopped writers with `worktree abandon <task> --reason <reason>`. Run `worktree close --reason <reason>` only when the user ends work (closed sessions cannot resume). Discarding work follows the [user gate](../decision-frame.md#user-gate-boundaries). Record unresolved conflicts and retained candidates.

After the last landing, continue in that turn from criteria inspection in [implement-finish](implement-finish.md). On interruption or compaction, follow [implement recovery](../implement-recovery.md).
