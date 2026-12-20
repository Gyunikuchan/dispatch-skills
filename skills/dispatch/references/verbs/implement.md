# Implement

## Procedure

Resolve the [governing spec](../spec-stage.md#readers-and-document-layers) and plan, following Parent pins through a design when present. For an objective, author the [spec](../spec-authoring.md#resolve-and-author) and [plan](plan.md) first. When authoring a design, follow the [design guide](design.md); for a supplied design, follow the [ordered increment loop](design.md#implement-an-approved-design) before this single-plan procedure. A child orchestrator assigned an increment follows its brief instead of the design route. After approval, use this procedure and return the result after delivery, report and cleanup.

1. Ground each plan or design that this invocation authors under [phases](../grounding.md#phases). Lint the artifacts, then resolve plan findings and escalations; failed plan-review slots follow [failed-slot coverage](../review-coverage.md#failed-slot-coverage). When this invocation authors the plan, propose its level after lint and record it under [run level](../spec-stage.md#run-level) before the first review. Run a new plan review only when no completed plan review in the session covers the current spec and plan hashes, or when the user asks. Bind spec, plan and optional design in the ledger with the applicable user approval tuple.
2. Run baseline checks and retain failures, so later failures separate from pre-existing ones. When the plan's Constraints name a setup command, create the first ready worktree (step 3) before the baseline, because `worktree create` also opens the integration worktree, and run the command there before its first check.
3. Create each ready task worktree and render its brief in one call, `worktree create <task> --brief --host <platform>`, and launch a native writer there on the result `briefPath`. Retain each result path by task ID and launch number. Verify an integrated prerequisite before creating its dependents. Keep active writers within `doctor run` `writeConcurrency`. Rerun the setup command in the integration worktree after its recreation, or after a landed task changed installed dependencies, before the next `check run`.
4. Supervise each writer through the [writer brief](../templates/writer-brief.md) sequence and reply contract. Read `reportPath` when status is not `DONE`, concerns exceed 0, or integration or verification fails. Shortcut-only concerns need recording, not repair or escalation, because a shortcut already names its limit and upgrade trigger.
5. Inspect each delta and its evidence. Land ready tasks with disjoint paths together (`worktree land T1,T2`), because overlapping paths can conflict and one call stops at its first refusal. Land with `--no-check`, because step 6 runs every check once on the final tree; land with checks when a task not yet launched depends on the landed one, since that writer needs the proof, except a task that changes installed dependencies: it lands with `--no-check`, because land checks would lack the new dependencies; after the step 3 rerun, `check run` before creating the dependent worktree. Judge an unchecked task by its delta. Recover a conflict by resolving within both tasks' paths in the integration worktree after inspecting both intents, then run `worktree continue` or `worktree abort`. Recover a failed check with a repair and `check run`, or, when the user accepts the failure, with their waiver of that command.
6. Once all tasks are integrated, run one full `check run` on the exact integrated tree before the verifier lead launches; route any failure to repair under [routing](../../SKILL.md#routing), or the step 5 waiver, and rerun. Run [verification stage](verify.md) on integration before cleanup. Commit fixes of accepted verification issues and writer-added tests or static checks with `worktree commit` before the cycle's verification record, so its `head` holds them. Run `check run` again before test cleanup only when verification led to a commit; otherwise the run above still proves the tree. Any later failure needs re-verification on a new HEAD before cleanup.
   - `check run` serves a command's pass on the same clean tree by default; pass `--no-reuse` only under its precondition (`help check run`).
7. Apply [shared](../templates/quality-bar.md#shared) and [testing](../templates/quality-bar.md#testing) when scoping and adjudicating cleanup.
   - Run the test cleanup after step 6 passes and before code review, at every run level, so review sees the final tests. A task landed after cleanup moves HEAD past it and reruns cleanup, which records a new one.
   - Run `brief test-cleanup` and read `skipped` first: `true` ends cleanup; otherwise it renders the [test-cleanup brief](../templates/test-cleanup-brief.md), and `mode` sets the launch ([routing](../../SKILL.md#routing)): one worker on `briefPath` for `single`; for `lane`, all returned `lanes` together, each on its own `briefPath`. Await each reply or confirmed stop, then rerun until `lanes` and `open` are empty and `reports` returns.
   - Fail a lane at once when its worker ended without a valid report, replied or crashed: `--lane-failed '<lane-id>@<attempt>=invalid report'`, or `=no reply` when no reply came.
   - At the 30-minute fallback, stop the hung handle and pass `--lane-failed '<lane-id>@<attempt>=timeout'` only after the host confirms the stop, because an unconfirmed worker may still edit the same paths. Without confirmation pass nothing: the lane stays open, a ledger `note` records the unconfirmed stop, and no second writer starts on those paths. The exit is a Decision Frame decision: the user confirms the worker ended and the host passes `--lane-failed`, or the user ends the integration with `worktree close`.
   - When it reports, match the reply to the live cleanup launch. A lane reply is status only; check any other reply against the test-cleanup brief report contract. Record every reply (in lane mode, the `reports` array), zero counts included, with one `worktree commit` and `--test-cleanup-json <json>` (or `--test-cleanup <file|->`); the call validates the counts, so no `ledger append` follows.
   - Before code review, resolve flagged test-only production helpers and read each `inspect` criterion's `Review:` artifact to repair a miss; step 10 rules on the final tree.
   - Commit a helper removal that only deletes whole test files with `worktree commit --helper-cleanup`; commit any other helper removal with plain `worktree commit`, a fix after verification that step 9 must address before delivery.
   - After cleanup or its skip, start code review (`review run integration --kind code --host <platform>`); `check run` may run alongside. Once review converges, if HEAD moved since the last `check run`, start `check run` in the background and retain its handle; else its evidence stands. Leave the integration checkout unedited while any check run is open, because an edit changes the tree under test.
   - If checks fail, repair, commit and rerun checks and review.
8. Review code using the [shared](../templates/quality-bar.md#shared), [code](../templates/quality-bar.md#code) and [testing](../templates/quality-bar.md#testing) criteria, enforcing the same testing bar on surviving tests and removals.
   - Inspect the cleanup commit the review summary names. A green suite cannot detect missing protection, so deleting a test that meets the testing bar (required protection) is a MUST finding whose accepted fix restores or rewrites it; low-signal, over-tiered or stale surviving tests are findings; bar-compliant pruning or downgrades are never reversed.
   - Resolve findings, rejection confirmations and duplicates under [adjudication](../review-rules.md#adjudicate) and [fix steps](../review-rules.md#fix).
   - Require a completed review with settled [failed-slot coverage](../review-coverage.md#failed-slot-coverage), no open escalations and no unresolved accepted fixes; route a `coverage-decision` refusal or `user` decision through the [Decision Frame](../decision-frame.md#review-escalation) with a recommendation.
   - The review covers the exact integration HEAD, or each later commit is a recorded fix; only a non-MUST fix from the final round needs no later round ([final-round rule](../review-rules.md#rounds-and-convergence)). Record and verify fixes per `help worktree commit`.
9. When all review rounds settle, if check-failure repairs or accepted review fixes changed proved behaviour, append an `integrate` `verification-recheck` record naming `cycle` (the highest recorded cycle `<cycle>`, which it reopens), `head` and `reason`. Then continue the retained verifier lead on a newly rendered brief to re-check those fixes together. Never re-check between rounds or add tests or checks in a re-check; report a test gap as a limit.
   - The re-check closes with a non-`no-op` verification record at the integration HEAD that has no open issue and lists each unaddressed fix in `covers`, or with a `late-fix:<commit>` `unaffected` ruling and a reason for each when the fixes leave proof intact and no commit follows.
   - A re-check that launches no lead closes with a record naming `spec`, `covers` and, as `report`, a corrections file that grades the affected rows `not proved` with the reason.
   - Route issues through [verify](verify.md). A re-check fix needs checks and another code review round; repeat this step when review settles again.
10. After code review and before delivery, rule each `inspect` criterion yourself: read its `Review:` artifact on the current integration tree, then append an `inspection:SC<n>` `ruling` `met` (key `ruling:inspection:SC<n>`) with a rationale of the paths and observations; a clean sync may keep it (`help worktree deliver`). For each `review` criterion, check the declared scenario and status and gather evidence. Then, after your rulings and any commit, ask the user once for all open `review` criteria with it: a `manual-complete` binds to the clean tree they judged, so a later commit voids it; only the user records it.
11. Deliver the exact verified source as one local caller commit: `worktree deliver --commit <message-file|->` or `--message <text>`. The recorded approval is the user's instruction to commit: deliver without a further request or a by-hand apply. Rerun until it returns `ok`; the contract owns gates, refusals and recovery for `caller-dirty`, `integration-dirty`, `recovery-blocked` and interruption. Retain records and work.
   - `sync-conflict`: resolve within both sides' intent; regenerate a conflicted `[GENERATED]` path with the plan-declared command, never by hand. Escalate under the user gate only when a resolution would discard accepted work or change intent.
   - `sync-review-required`: run `brief fix-review-lite` and finish its lite review as `help worktree deliver` states. Commit accepted fixes with `worktree commit` and rerun checks.
   - A sync resolution or repair that changes proved behaviour needs the post-review re-check first.
   - `verification-required` and `focus-required` stop the call before it writes the caller branch; address each named commit or record `focus` (Risk paragraph below), then rerun.
   - Apply [spec layout](../templates/quality-bar.md#spec) to the walkthrough. Report behaviour, evidence and concerns through the walkthrough and artifact links. Run `report complete` after delivery and clean owned worktrees under [worktree cleanup](../worktree-cleanup.md).

Treat scope overrun, concerns, conflicts and red baselines as information: verify each claim, then repair, clarify the plan, retry, retain for recovery or escalate a material user decision; never bypass a refusal.

Edit living plans and designs in place under [revision protocol](../spec-stage.md#revision-protocol). Notify only writers whose paths or criteria change, with scope, rationale, changed criteria, evidence and next action; keep their handles and completed work. Continue independent writers. Intent edits follow spec operation.

Use `worktree abandon` for a stopped writer and `worktree close` to end retained integration. Discarding work follows the [user gate](../decision-frame.md#user-gate-boundaries). Record unresolved conflicts and retained candidates.

## Interruption recovery

On re-entry, call `status show --resume` before any implementation step; read only the session-relative evidence its result indicates and run `action` at its procedure step. Single-word actions: `plan` and `approval` run step 1; `writer` (`writer-open`) reconciles the host writer handle and never lands an active writer; `test-cleanup` runs step 7; `adjudicate` reads `evidence` and applies the step 8 ruling and fix rules; `re-check` continues at step 9 after refreshing current checks when required; `brief verifier` finishes an open `verification-recheck`; `arguments` (`arguments-unavailable`) recovers the legacy invocation from host context or asks the user to confirm arguments. Handling the result cannot state:

- `integration-conflict`: resolve per step 5, run `action`, then rerun `worktree land` with the same tasks.
- `checks-pending` with `cleanup` `checkpoint`: run `review run` first, the checks once it converges.
- `cleanup-pending`: with `openLanes`, confirm each handle and apply step 7; else recover a matched live cleanup result, or rerun `brief test-cleanup`.
- `inspection-pending`, `manual-complete-pending`: step 10; a repair makes an inspection stale.
- `native-pending`: reconcile the host handle or saved reply before consume/failure handling.
- `complete`: run `worktree cleanup` if not yet run, then end the run; never rerun `report complete`.

For review and native continuation, read `round` for the recorded level and pins. Pass pins text as one `--pins` argument, omit the flag for null, and follow the legacy arguments procedure when the field is absent. Pass any status `resumeRef` as `--resume-ref` on the resumed review call. Cleanup proof is independent of review progress and current checks.

Reconcile live handles against recorded launches before relaunching; a relaunch acknowledges the old writer as stopped, and the [two-writer rule](../templates/dispatch-rules.md#two-writers) applies. Verification must follow the last relevant edit. Report completion only when criterion evidence is current, reviews are resolved, and delivery and cleanup are accounted for.

Before delivery, when plan Risk is `med` or `high`, record 3–5 `focus` bullets with evidence; Risk `low` needs no record. Record writer-reported shortcuts as focus bullets at any Risk, with the session-relative writer report path as evidence; when bullets would exceed five, group shortcuts in one bullet that keeps each limit and trigger.

## Step reads

| Step | Reads |
| --- | --- |
| Slot failure only | [failed-slot coverage](../review-coverage.md#failed-slot-coverage) |
| Repository change only | [repository changes](../review-coverage.md#repository-changes-from-native-voices) |
| Baseline checks | `help check run` |
| Create worktrees | `help worktree create` |
| Supervise writers | [writer brief](../templates/writer-brief.md) |
| Land tasks | `help worktree land` |
| Runtime verification | [verify](verify.md) |
| Test cleanup | `help brief test-cleanup` |
| Review code | [rounds](../review-rules.md#rounds-and-convergence) |
| Review fixes | [fix steps](../review-rules.md#fix) |
| Manual decisions | `help manual-complete` |
| Deliver and clean up | `help worktree deliver` |
