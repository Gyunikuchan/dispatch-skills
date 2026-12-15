# Implement

## Procedure

Resolve the [governing spec](../spec-stage.md#readers-and-document-layers) and plan, following Parent pins through a design when present. For an objective, author the [spec](../spec-authoring.md#resolve-and-author) and [plan](plan.md) first. When authoring a design, follow the [design guide](design.md); for a supplied design, follow the [ordered increment loop](design.md#implement-an-approved-design) before this single-plan procedure. A child orchestrator assigned an increment follows its brief instead of the design route. After approval, use this procedure and return the result after delivery, report and cleanup.

1. Follow the [scope round](../grounding.md#scope-round) rule; for a design increment whose plan this invocation authors, ground it first under [design increments](../grounding.md#design-increments). Lint the artifacts, then resolve plan findings and escalations; failed plan-review slots follow [failed-slot coverage](../review-coverage.md#failed-slot-coverage). When this invocation authors the plan, propose its level after lint and record it under [run level](../spec-stage.md#run-level) before the first review. Run a new plan review only when no completed plan review in the session covers the current spec and plan hashes, or when the user asks. Bind spec, plan and optional design in the ledger with the applicable user approval tuple.
2. Run baseline checks and retain failures. Choose bounded repairs or reported limitations against governing intent.
3. [Create](../toolkit.md#worktree-create) each ready task worktree and render its brief in one call, `worktree create <task> --brief --host <platform>`, and launch a native writer there on the result `briefPath`. Retain the result path keyed by task ID and launch number. The call refuses until the task's prerequisites have integrated, so verify an integrated prerequisite before creating its dependents. Keep active task writers within `doctor run` `writeConcurrency`.
4. Supervise each writer through the [writer brief](../templates/writer-brief.md) sequence and reply contract. Read `reportPath` when status is not `DONE`, concerns exceed 0, or integration or verification fails. Shortcut-only concerns need recording, not repair or escalation.
5. Inspect each actual delta and its evidence. [Land](../toolkit.md#worktree-land) ready tasks with disjoint paths together (`worktree land T1,T2`): one call submits, integrates and checks them. Add `--no-check` to the final land, because the step 6 `check run` covers its tree. Recover a conflict with `worktree continue` and a failed check with a repair and a `check run --task <task>` rerun.
6. Once all tasks are integrated, run [checks](../toolkit.md#check-run) (`check run`) across all criteria and the contract row before the verifier launches; route any failure to repair under [routing](../../SKILL.md#routing) and rerun. Run [verification stage](verify.md) on integration before cleanup. Apply [brief verifier](../toolkit.md#brief-verifier) to `checks passed`. Commit verifier-added tests and fixes of accepted verifier issues with `worktree commit` before the cycle's verification record, so its `head` holds them. Before test cleanup, run `check run --affected` to re-check only what changed since the last all-criteria run. Any failure routes to repair and re-verification on a new HEAD before cleanup.
   - Pass `--reuse`, also to `worktree land`, only under its [precondition](../toolkit.md#check-run).
7. Apply [shared](../templates/quality-bar.md#shared) and [testing](../templates/quality-bar.md#testing) when scoping and adjudicating cleanup; its retention gates match code review's testing bar.
   - Run the test cleanup after step 6 passes and before code review, at every run level, so review sees the final tests. A task landed after cleanup moves HEAD past it and reruns cleanup, which records a new one.
   - Run [`brief test-cleanup`](../toolkit.md#brief-test-cleanup); the recorded integration opening sets its range. It classifies the diff: `skipped: true` records the skip of a diff with no test path for this HEAD and ends cleanup; otherwise it renders the [test-cleanup brief](../templates/test-cleanup-brief.md). Launch one utility worker ([routing](../../SKILL.md#routing)) on that result. In lane mode a result carries `lane`: launch one worker per returned lane, one at a time, and rerun the call after each reply until it returns `lane: null` and `reports`.
   - When it reports, match the reply to the live cleanup launch. A lane report file ends with its JSON block and the lane reply is status only; check any other reply against the test-cleanup brief report contract. Record every reply (in lane mode, the `reports` array), zero counts included, with one [worktree commit](../toolkit.md#worktree-commit) and `--test-cleanup-json <json>` (or `--test-cleanup <file|->`); the call validates the counts and `removed` IDs, so no `ledger append` follows.
   - Resolve flagged test-only production helpers before code review. A `removed` criterion is normal: the toolkit keeps its evidence.
   - Commit a helper removal that only deletes whole test files with `worktree commit --helper-cleanup`, which sits outside the late-fix window; commit any other helper removal with plain `worktree commit`, a fix after verification that a later verification `covers` entry or a `late-fix:<commit>` `unaffected` ruling must address before delivery.
   - After cleanup, either helper commit or a skip, start code review (`review run integration --kind code --host <platform>`); fast `check run --affected` may run alongside. Once review converges, if HEAD moved since the step 6 all-criteria run, start all-criteria and contract [checks](../toolkit.md#check-run) (`check run`) in the background and retain its handle; else its evidence stands. Leave the integration checkout unedited while any check run is open.
   - If checks fail, repair, commit and rerun checks and review; a repair after runtime verification that changes proved behaviour needs the step 9 re-check, and delivery holds until it settles.
8. Review code using the [shared](../templates/quality-bar.md#shared), [code](../templates/quality-bar.md#code) and [testing](../templates/quality-bar.md#testing) criteria, enforcing the identical testing bar on surviving tests and cleanup removals.
   - Inspect the cleanup commit that the review summary names. A green suite cannot detect missing protection, so deleting a test that meets the testing bar (required protection) is a MUST finding whose accepted fix restores or rewrites it; low-signal, over-tiered or stale surviving tests are findings; bar-compliant pruning or downgrades are never reversed.
   - Resolve findings, rejection confirmations and duplicates under [adjudication](../review-rules.md#adjudicate) and [fix steps](../review-rules.md#fix), and follow [review fixes](../review-fixes.md) when accepted fixes run.
   - Require a completed review with settled [failed-slot coverage](../review-coverage.md#failed-slot-coverage), no open escalations and no unresolved accepted fixes; route a `coverage-decision` refusal or `user` decision through the [Decision Frame](../decision-frame.md#review-escalation) with a recommendation.
   - The review covers the exact integration HEAD, or each later commit is a recorded fix; only a SHOULD fix from the final round needs no later round ([final-round rule](../review-rules.md#rounds-and-convergence)). Record and verify fixes per [worktree commit](../toolkit.md#worktree-commit). The no-fix path reuses the completed review.
9. When all review rounds settle, if check-failure repairs or accepted review fixes changed proved behaviour, append an `integrate` `verification-recheck` record naming `cycle` (the highest recorded cycle `<cycle>`, which it reopens), `head` and `reason`. Then launch one fresh targeted re-check in cycle `<cycle>` covering those fixes together. Never re-check between rounds or add tests or checks in a re-check; report a test gap as a limit.
   - The re-check closes with a non-`no-op` verification record at the integration HEAD that has no open issue and lists each unaddressed fix in `covers`, or with a `late-fix:<commit>` `unaffected` ruling and a reason for each when the fixes leave proof intact and no commit follows.
   - A re-check that launches no verifier closes with a record naming `spec`, `covers` and, as `report`, a corrections file that grades the affected rows `not proved` with the reason.
   - Route issues through [verify](verify.md). A re-check fix needs checks and another code review round; repeat this step when review settles again.
10. After code review and before delivery, rule each `Evidence: inspect` criterion yourself: read its `Review:` artifact on the current integration tree, then append an `inspection:SC<n>` `ruling` `met` (key `ruling:inspection:SC<n>`) with a rationale of the paths and observations; a clean sync may keep it ([deliver](../toolkit.md#worktree-deliver)). For each `Evidence: review` criterion, check the declared scenario and status, gather criterion-specific evidence and present all required manual decisions with it in one user request; only the user records `manual-complete`, in the user-only [manual record](../toolkit.md#manual-complete) after they respond, and delivery stays pending while any required decision is absent. Route missing or failed automated evidence through verification and escalation; with no manual decision pending, continue without a user request.
11. Deliver the exact verified source as one local caller commit: [`worktree deliver --commit <message-file|->`](../toolkit.md#worktree-deliver) or `--message <text>`. Rerun until it returns `ok`; the contract owns gates, refusals and recovery for `caller-dirty`, `integration-dirty`, `recovery-blocked` and interruption. Retain records and work.
   - `sync-conflict`: resolve within both sides' intent; regenerate a conflicted `[GENERATED]` path with the plan-declared command, never by hand. Escalate under the user gate only when a resolution would discard accepted work or change intent.
   - `sync-review-required`: run `brief fix-review-lite`, rule its claims under [Fix](../review-rules.md#fix) step 8 and append the refusal `skeleton` note. Commit accepted fixes with `worktree commit` and rerun checks.
   - A sync resolution or repair that changes proved behaviour needs the step 9 re-check first; delivery holds until it settles.
   - `verification-required` (an open `verification-recheck` or an unaddressed fix on a required path) and `focus-required` (the Risk-based `focus` record below) stop the call before it writes the caller branch; address each named commit or record `focus`, then rerun.
   - Apply [spec layout](../templates/quality-bar.md#spec) to the walkthrough. Report behaviour, evidence and concerns through the walkthrough and artifact links. Complete the [report](../toolkit.md#report-complete) after delivery and clean owned worktrees under [worktree cleanup](../worktree-cleanup.md).

Treat scope overrun, concerns, conflicts and red baselines as information with options. Verify each claim, then repair, clarify the plan, retry, retain for recovery or escalate a material user decision. Tool refusals identify an operation prerequisite; inspect the result rather than inventing success or bypassing it.

Edit living plans and designs in place under [revision protocol](../spec-stage.md#revision-protocol). Notify only writers whose paths or criteria change, with current scope, rationale, changed criteria, evidence and next action; keep their handles and completed work. Continue independent writers. Intent edits follow spec operation.

Resolve conflicts within both tasks' paths in the integration worktree after inspecting both intents, then follow [continue](../toolkit.md#worktree-continue) or [abort](../toolkit.md#worktree-abort). Use [abandon](../toolkit.md#worktree-abandon) for a stopped writer and [close](../toolkit.md#worktree-close) to end retained integration. Discarding work follows the [user gate](../decision-frame.md#user-gate-boundaries). Record unresolved conflicts and retained candidates.

## Interruption recovery

On re-entry, call `status show --resume` before starting implementation steps, reconcile live handles, read only indicated session-relative evidence, and run `action` at its procedure step. Single-word actions: `plan` and `approval` run step 1; `writer` reconciles the host writer handle; `test-cleanup` runs step 7; `adjudicate` reads `evidence` and applies the step 8 ruling and fix rules; `re-check` continues at step 9 after refreshing current checks when required (it names each unaddressed late fix); `brief verifier` finishes an open `verification-recheck`; `arguments` follows the `arguments-unavailable` row. Exceptions:

| Reason | Handling |
| --- | --- |
| `writer-open` | Reconcile host handle; never land an active writer. |
| `integration-conflict` | Resolve within both tasks' paths in integration, run `action`, then rerun `worktree land` with the same tasks. |
| `checks-pending` | Run `action`, but with `cleanup` `checkpoint` run `review run` first and the full checks once it converges (step 7). |
| `fix-review-lite-pending` | Run `action`, then rule and record as in [Fix](../review-rules.md#fix) step 8. |
| `inspection-pending` | Rule each `evidence` criterion as step 10 states; a repair makes an inspection stale and routes back here (a clean sync does not: [deliver](../toolkit.md#worktree-deliver)). |
| `focus-required` | Record `focus` as the Risk paragraph below states. |
| `cleanup-pending` | Run step 7 before review: recover a matched live cleanup result (reconcile a live lane worker before a rerun), else rerun `brief test-cleanup` when completion cannot be established. |
| `state-unreadable`, `gate-blocked`, `delivery-blocked` | Use detailed status and existing refusal/escalation procedure; `evidence` names the gate. |
| `native-pending` | Read `evidence`, then reconcile the host handle or saved reply before consume/failure handling. |
| `arguments-unavailable` | Recover legacy invocation from host context or ask user to confirm arguments. |
| `complete` | Run `worktree cleanup` if not yet run, then end the run; never rerun `report complete`. |

For review and native continuation, read `round` for the recorded level and pins. Pass pins text as one `--pins` argument, omit the flag for null, and follow the legacy arguments procedure when the field is absent. Pass any status `resumeRef` as `--resume-ref` on the resumed review call. Review and delivery enforce their own gates; cleanup proof is independent of review progress and current checks.

Reconcile live handles against recorded launches before relaunching; a relaunch acknowledges the old writer as stopped, and the [two-writer rule](../templates/dispatch-rules.md#two-writers) applies. Verification must follow the last relevant edit. Report completion only when criterion evidence is current, required reviews are resolved, and delivery and cleanup are accounted for.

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
| Review fixes, only when accepted | [review fixes](../review-fixes.md) |
| Manual decisions | `help manual-complete` |
| Deliver and clean up | `help worktree deliver` |
