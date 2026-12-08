# Implement

## Procedure

Resolve the [governing spec](../spec-stage.md#readers-and-document-layers) and plan, following Parent pins through a design when present. For an objective, author the [spec](../spec-authoring.md#resolve-and-author) and [plan](plan.md) first. When authoring a design, follow the [design guide](design.md); for a supplied design, follow the [ordered increment loop](design.md#implement-an-approved-design) before this single-plan procedure. An assigned child targets its pinned increment plan in its seeded session, not the design route; at each checkpoint or gate return to the parent and wait for continuation. After approval, use this procedure and return the result after delivery, report and cleanup.

1. Follow the [scope round](../grounding.md#scope-round) rule. For a design increment whose plan this invocation authors, ground it first under [design increments](../grounding.md#design-increments). Lint the artifacts. Resolve outstanding plan findings and escalations; failed plan-review slots follow [failed-slot coverage](../review-coverage.md#failed-slot-coverage). If this invocation authors the plan, propose its level after lint; record it under [run level](../spec-stage.md#run-level) before the first review. A review or implementation may raise it under the same rule. Run a new plan review only when no completed plan review in the session covers the current spec and plan hashes, or when the user asks; a settled plan from `plan` is not re-reviewed. Bind spec, plan and optional design in the ledger with the applicable user approval tuple.
2. Run baseline checks and retain failures. Choose bounded repairs or reported limitations against governing intent.
3. [Create](../toolkit.md#worktree-create) each ready task worktree and render its brief in one call, `worktree create <task> --brief --host <platform>`, and launch a native writer there on the result `briefPath`. Retain the actual result path keyed by task ID and launch number. `worktree create` refuses a task until its prerequisites have integrated; verify an integrated prerequisite before creating its dependents. Keep active task writers within `doctor run` `writeConcurrency`. A brief names the governing spec path under [readers](../spec-stage.md#readers-and-document-layers) and carries shared plan context, task scope, criteria and checks.
4. Supervise each writer through the [writer brief](../templates/writer-brief.md) sequence and reply contract. Read `reportPath` when status is not `DONE`, concerns exceed 0, or integration or verification fails. Missing RED is a review finding. Shortcut-only concerns need recording, not repair or escalation.
5. Inspect each actual delta and its evidence. [Land](../toolkit.md#worktree-land) ready tasks with disjoint paths together (`worktree land T1,T2`): one call submits and integrates each in order, then runs one check over their automated criteria. Add `--no-check` to the final land; the step 6 `check run` covers its tree. While a writer handle is live, ask it for the RED evidence its task's `redGaps` row lists. Recover a conflict with `worktree continue`, a failed check with a repair and a `check run --task <task>` rerun.
6. Once all tasks are integrated, run [checks](../toolkit.md#check-run) (`check run`) across all criteria and the contract row before the verifier launches; route any failure to repair under [routing](../../SKILL.md#routing) and rerun. Run [verification stage](verify.md) on integration before cleanup. Apply [brief verifier](../toolkit.md#brief-verifier) to `checks passed`. Commit verifier-added tests and fixes of accepted verifier issues with `worktree commit` before the cycle's verification record, so its `head` holds them. Before test cleanup, run `check run --affected`; it picks the checks for paths changed since the last all-criteria run (review-only criteria keep their user-evidence path); on an unchanged clean tree it returns `skipped`. Any failure routes to repair and re-verification on a new HEAD before cleanup. Any verifier-added test launches cleanup, so `<base>..HEAD` includes it.
   - Pass `--reuse`, also to `worktree land`, only under its [precondition](../toolkit.md#check-run).
7. Apply [shared](../templates/quality-bar.md#shared) and [testing](../templates/quality-bar.md#testing) when scoping and adjudicating cleanup; its retention gates match code review's testing bar.
   - Run the test cleanup after step 6 passes and before code review, at every run level.
   - Run [`brief test-cleanup`](../toolkit.md#brief-test-cleanup); the recorded integration opening sets its range. It classifies the integration diff itself: `skipped: true` records the doc-only skip for this HEAD and ends cleanup; otherwise it renders the [test-cleanup brief](../templates/test-cleanup-brief.md).
   - Launch one utility worker ([routing](../../SKILL.md#routing)) on the `brief test-cleanup` result.
   - When it reports, check that the report ends with its JSON block, every `removed` ID is a plan criterion and the counts are non-negative integers. Match the reply to the live cleanup launch.
   - Record every reply, zero counts included, with [worktree commit](../toolkit.md#worktree-commit) and `--test-cleanup-json <json>` (or `--test-cleanup <file|->`). A dirty tree commits with the cleanup trailers; a clean tree records the checkpoint with no commit. No `ledger append` follows.
   - When cleanup flags test-only production helpers or uncovered/`Check:`-pinned tier downgrades under concerns, resolve them before code review: route `Check:`-pinned plan edits through the living-plan procedure below.
   - Commit a verified helper removal that only deletes whole test files with `worktree commit --helper-cleanup`; it records phase `helper-cleanup`, which no late-fix rule reads.
   - Commit any other helper removal (in-file test edits or production-path helpers) with plain `worktree commit`; it is a fix after verification, so a later verification `covers` entry or a `late-fix:<commit>` `unaffected` ruling must address it before delivery.
   - Run the post-cleanup `check run` and review after either commit.
   - After cleanup, if HEAD moved since the step 6 all-criteria run, start all-criteria and contract [checks](../toolkit.md#check-run) (`check run`) as a background call, retain its handle, and start code review (`review run integration --kind code`) on the same integration HEAD together; wait for both before repairs. If HEAD did not move, its evidence stands: start code review alone.
   - A removed criterion keeps its recorded evidence-tree evidence and is not rerun.
   - If checks fail, repair, commit and rerun checks and review. If the repair commits after runtime verification and changes proved behaviour, run the targeted re-check in step 9 and hold delivery until it settles.
8. Review code using the [shared](../templates/quality-bar.md#shared), [code](../templates/quality-bar.md#code) and [testing](../templates/quality-bar.md#testing) criteria, enforcing the identical testing bar across surviving tests and cleanup deletions or tier downgrades.
   - A green suite cannot detect missing protection; a deletion that removes required protection is a MUST finding whose accepted fix restores or rewrites the test, while low-signal, over-tiered, or stale surviving tests are findings and bar-compliant pruning or downgrades are never reversed.
   - Resolve findings, rejection confirmations and duplicates under [rulings and fix scope](../review-rules.md#rulings-and-fix-scope), and follow [review fixes](../review-fixes.md) when accepted fixes run.
   - Require a completed review with settled [failed-slot coverage](../review-coverage.md#failed-slot-coverage), no open escalations and no unresolved accepted fixes.
   - Route a `coverage-decision` refusal or `user` decision to the user through the [Decision Frame](../decision-frame.md#review-escalation) with a recommendation.
   - Normally it must cover the exact integration HEAD; recorded, verified accepted SHOULD fixes from a final completed round at or above the saved round-1 cap may use the exception in [review provenance](../review-rules.md#review-provenance-and-applicability); record and verify them per [worktree commit](../toolkit.md#worktree-commit) and [edit record](../toolkit.md#edit).
   - The exception requires current checks.
   - The no-fix path reuses the exact completed review.
9. When all review rounds settle, if check-failure repairs or accepted review fixes changed proved behaviour, append an `integrate` `verification-recheck` record naming `cycle` (the next cycle, `<cycle>`), `head` (the integration HEAD) and `reason`; it needs no report file. Then launch one fresh targeted re-check in that cycle covering those fixes together. Never re-check between rounds or add tests in a re-check; report a test gap as a limit.
   - The re-check closes with a non-`no-op` verification record at the integration HEAD that has no open issue and lists each unaddressed fix in `covers`, or with a `late-fix:<commit>` `unaffected` ruling and a reason for each when the fixes leave proof intact and no commit follows.
   - Delivery refuses an unaddressed fix that touches a required path (non-doc, test, plan-pinned or undeclared); `status show` `lateFixes` counts them.
   - When the re-check launches no verifier, the closing record names `spec`, `covers` and a corrections file that grades the affected rows `not proved` with the reason, and names it as `report`.
   - Route issues through [verify](verify.md). A re-check fix needs checks and another code review round; repeat this step when review settles again.
10. After code review and before delivery, inspect every criterion marked `Evidence: review`. Check each declared scenario and status, gather criterion-specific evidence, then present all required user manual-complete decisions with their evidence in one user request. Record each user's decision in the existing user-only [manual record](../toolkit.md#manual-complete) after they respond; keep delivery pending while any required decision is absent. Route missing or failed automated evidence through existing verification and escalation. If no manual decision is pending, continue without a user request. Rule each `Evidence: inspect` criterion yourself: read its `Review:` artifact on the current integration tree, then append an `inspection:SC<n>` `ruling` `met` with a rationale of the paths and observations; only the user records `manual-complete`.
11. Deliver the exact verified source as one local caller commit: [`worktree deliver --commit <message-file|->`](../toolkit.md#worktree-deliver). Rerun until it returns `ok`; the contract owns gates, refusals and recovery for `caller-dirty`, `integration-dirty`, `recovery-blocked` and interruption. Retain records and work.
   - `sync-conflict`: resolve within both sides' intent; regenerate a conflicted `[GENERATED]` path with the plan-declared command, never by hand. Escalate under the user gate only when a resolution would discard accepted work or change intent.
   - `sync-review-required`: run the lite review with `brief explorer` and append the refusal `skeleton` note; run it also for a `[GENERATED]` path edited by hand and not regenerated; the gate cannot see that case. Commit accepted fixes with `worktree commit` and rerun checks.
   - A sync conflict resolution or repair that changes proved behaviour needs the step 9 targeted re-check, a `verification-recheck` record first; delivery holds until it settles.
   - Before it writes the caller branch, `worktree deliver` refuses `verification-required` for an open `verification-recheck` or an unaddressed fix that touches a required path, and `focus-required` when plan Risk is `med` or `high` and the latest `focus` record has fewer than three bullets; address each named commit, record `focus`, then rerun. A clean merge needs checks only.
   - Apply [spec layout](../templates/quality-bar.md#spec) to the walkthrough. Report behaviour, evidence and concerns through the walkthrough and artifact links. Complete the [report](../toolkit.md#report-complete) after delivery and clean owned worktrees under [worktree cleanup](../worktree-cleanup.md).

Treat scope overrun, concerns, conflicts and red baselines as information with options. Verify each claim, then repair, clarify the plan, retry, retain for recovery or escalate a material user decision. Tool refusals identify an operation prerequisite; inspect the result rather than inventing success or bypassing it.

Edit living plans and designs in place under [revision protocol](../spec-stage.md#revision-protocol). Notify only writers whose paths or criteria change, with current scope, rationale, changed criteria, evidence and next action; keep their handles and completed work. Continue independent writers. Intent edits follow spec operation.

For conflicts, follow [continue](../toolkit.md#worktree-continue) or [abort](../toolkit.md#worktree-abort) as applicable. For a stopped writer use [abandon](../toolkit.md#worktree-abandon); to end retained integration use [close](../toolkit.md#worktree-close). Inspect both tasks' intent and resolve within their paths in the integration worktree, then continue integration. Discarding work follows the [user gate](../decision-frame.md#user-gate-boundaries). Record unresolved conflicts and retained candidates.

## Interruption recovery

On re-entry, call `status show --resume` before starting implementation steps, reconcile live handles, read only indicated session-relative evidence, and run `action` at its procedure step. Single-word actions: `plan` and `approval` run step 1; `writer` reconciles the host writer handle; `test-cleanup` runs step 7; `adjudicate` reads `evidence` and applies the step 8 ruling and fix rules; `re-check` continues at step 9 after refreshing current checks when required (it names each unaddressed late fix); `brief verifier` finishes an open `verification-recheck`; `arguments` follows the `arguments-unavailable` row. Exceptions:

| Reason | Handling |
| --- | --- |
| `writer-open` | Reconcile host handle; never land an active writer. |
| `integration-conflict` | Resolve within both tasks' paths in integration, run `action`, then rerun `worktree land` with the same tasks. |
| `checks-pending` | Run `action`; if `cleanup` is `checkpoint`, start it in the background and `review run` on the same HEAD together (step 7). |
| `inspection-pending` | Inspect the artifacts of each criterion in `evidence` on the current tree, then `ledger append` one `met` ruling per subject; a repair after an inspection makes it stale and routes back here. |
| `cleanup-pending` | Rerun `brief test-cleanup` (step 7: it launches cleanup or records the doc-only skip); before review, recover a matched live cleanup result or rerun cleanup if completion cannot be established. |
| `state-unreadable`, `gate-blocked` | Use detailed status and existing refusal/escalation procedure. |
| `native-pending` | Read `evidence` for `slot`, `state`, `attempt`, `replyPath`; reconcile host handle or saved reply before consume/failure handling. |
| `arguments-unavailable` | Recover legacy invocation from host context or ask user to confirm arguments. |
| `complete` | Run `worktree cleanup` if not yet run, then end the run; never rerun `report complete`. |

For review and native continuation, read `round` for the recorded level and pins. Pass pins text as one `--pins` argument, omit the flag for null, and follow the legacy arguments procedure when the field is absent. Pass any status `resumeRef` as `--resume-ref` on the resumed review call. Review and delivery enforce their own gates. Cleanup proof is independent of review progress and current checks.

Inspect recorded launches and integration state and reconcile live handles before relaunching. A relaunch acknowledges the old writer as stopped; the [two-writer rule](../templates/dispatch-rules.md#two-writers) applies. Verification must follow the last relevant edit. Report completion only when criterion evidence is current, required reviews are resolved, and delivery and cleanup are accounted for.

Before delivery, when plan Risk is `med` or `high`, record 3–5 `focus` bullets with evidence; Risk `low` does not require a record. When writers report shortcuts, record them as focus bullets at any Risk, with the session-relative writer report path as evidence; when bullets would exceed five, group shortcuts in one bullet that keeps each limit and trigger.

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
| Review code | [review provenance](../review-rules.md#review-provenance-and-applicability) |
| Review fixes, only when accepted | [review fixes](../review-fixes.md) |
| Manual decisions | `help manual-complete` |
| Deliver and clean up | `help worktree deliver` |
