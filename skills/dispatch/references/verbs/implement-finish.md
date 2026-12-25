# Implement: finish

Run outline, finish part: the build part (`implement.md`) landed every task unchecked.

## Procedure

1. **Inspect the criteria.** Read each `inspect` criterion's `Review:` artifact and repair a miss before the full run; the final inspection rules on the final tree. A utility worker, launched with the criterion's scenario and the plan-named output path, produces each artifact that the plan calls for (again when a later change makes it stale), so you only read and rule unless that fails.
2. **Full check.** Run one full `check run` (`help check run`) on the exact integrated tree, which proves every task together; route any failure to a repair or to the user's waiver of that command, and rerun. Then start both stages in one turn on the checked, clean HEAD: [verify](verify.md) (`brief verifier` and its lead) and code review 1 (`review run integration --kind code --host <platform>`). Neither you nor a writer edits the integration checkout until the lead's issues and the review round are ruled, because both judge one tree.
3. **Code review.** Apply the [shared](../quality-bar.md#shared), [code](../quality-bar.md#code) and [testing](../quality-bar.md#testing) criteria.
   - A green suite cannot detect missing protection, so deleting a test that meets the testing bar is a MUST finding whose accepted fix restores or rewrites it.
   - Resolve findings, rejection confirmations and duplicates under [adjudication](../review-rules.md#adjudicate) and [fix steps](../review-rules.md#fix), and the lead's issues as the verify guide rules them; with none accepted, record the cycle at once.
   - Hold the accepted fixes of both stages until both settle, then commit them as one batch: with `--review-fix` metadata when a review finding is in it, else a plain `worktree commit` whose `--reason` names the issues. Tests and static checks added for the lead join this batch; code review judges them. After this batch and each later or re-check fix, run only the affected tests (any that exercise or import a changed path), which the fixer names and you check; repair, commit and rerun a failure.
   - Review signs off first: a later round for an accepted MUST fix, else a lite review ([fix coverage](../review-rules.md#rounds-and-convergence)). For a lite review, [check the fix](../review-rules.md#check-the-fix) applies. Record and verify fixes per `help worktree commit`.
   - Require a completed review with settled [failed-slot coverage](../review-coverage.md#failed-slot-coverage), no open escalations and no unresolved accepted fixes; route a `coverage-decision` refusal or `user` decision through the [Decision Frame](../decision-frame.md#review-escalation) with a recommendation.
   - When a round reports `repositoryChanges`, follow [repository changes](../review-coverage.md#repository-changes-from-native-voices).
   - The review covers the exact integration HEAD, or each later commit is a recorded fix, fixes no accepted MUST finding and is named by a lite note.
4. **Verification sign-off**, once, on the reviewed HEAD, after every review round and lite review settles. Each re-check is the costliest step after review, so never re-check between rounds; a re-check adds no test or check and reports a test gap as a limit.
   - When HEAD moved since the last full pass, first run the full check, so the re-check brief credits it, and leave the integration checkout unedited while it is open, because an edit changes the tree under test. Repair and review a failure, then rerun, as before delivery when a later fix or sync moves HEAD.
   - While no cycle record has an empty `open` list, continue the retained verifier lead on a newly rendered brief, then record the cycle with `head` set to the commit the lead tested.
   - Once one has, close every late fix (recorded after the commit it tested), docs included, because proof must cover what ships. When check-failure repairs or accepted fixes changed proved behaviour, open a re-check and continue the retained lead likewise on those fixes together; else rule each fix `unaffected` with a reason. `help verification re-check` holds the records and closing rules.
   - Route issues to [verify](verify.md). A fix here needs its affected tests and review sign-off, then this sign-off again.
5. **Final inspection** before delivery: rule each `inspect` criterion yourself. Read its `Review:` artifact on the current integration tree, then append an `inspection:SC<n>` `ruling` `met` (key `ruling:inspection:SC<n>`) with a rationale of the paths and observations; a clean sync may keep it (`help worktree deliver`). For each `review` criterion, check the declared scenario and status and gather evidence. Then, after your rulings and any commit, ask the user once for all open `review` criteria with it: a `manual-complete` (`help manual-complete`) binds to the clean tree they judged, so a later commit voids it; only the user records it.
6. **Write the story**, at every risk tier, by [the story template](../templates/walkthrough.md#story), with a risk for each writer-reported shortcut (its limit and trigger) and each deviation that you ruled. Run `report render` until it names no problem. When the result returns `coldRead`, launch one utility agent on that file, rule on its answers, correct the story where you agree and render; start no second read, and report a failed launch without holding delivery. A later fix can move cited lines, so delivery may ask for a corrected citation.
7. **Deliver, report and clean up.** Deliver the exact verified source as one local caller commit whose message follows the host repository's commit rules: `worktree deliver --commit <message-file|->` or `--message <text>`. The recorded approval is the user's instruction to commit: deliver without a further request or a by-hand apply. Rerun until it returns `ok`; `help worktree deliver` owns the gates, a refusal names its help section, and an interrupted call continues under `help worktree deliver recovery`. Retain records and work.
   - `sync-conflict`: resolve within both sides' intent; regenerate a conflicted `[GENERATED]` path with the plan-declared command, never by hand. Escalate under the user gate only when a resolution would discard accepted work or change intent.
   - `sync-review-required` or `fix-review-lite-required`: run `brief fix-review-lite`, finish its lite review as `help brief fix-review-lite` states and append the skeleton that the brief returns. Commit accepted fixes with `worktree commit` and rerun checks.
   - Before delivery, verification sign-off closes a sync repair as a late fix and re-checks a resolution that changes proved behaviour.
   - Report behaviour, evidence and concerns through the page and artifact links. Run `report complete` after delivery, clean owned worktrees under [worktree cleanup](../worktree-cleanup.md), then return the result.

Never bypass a refusal. Verify a red check, concern, conflict or scope overrun before you repair, retry or escalate it. Repairs follow the [fix routing](../review-rules.md#fix), which moves a failed `utility` fix to `coding`; a fix writer's reply ends its launch. Rerun the setup command in an integration checkout that is recreated, refreshed or has changed dependencies.

Edit the plan under the [revision protocol](../spec-stage.md#revision-protocol). A closed session cannot continue: run `worktree close` (`help worktree close`) only if the user ends the work. Discarding work needs the [user gate](../decision-frame.md#user-gate-boundaries); note what stays unresolved or retained.

## Interruption recovery

After an interruption, run `session reactivate`, then `status show --resume`; open the evidence that the result names and take its `action` at the matching stage. Single-word actions: `adjudicate` reads `evidence` and applies the code review's ruling and fix rules; `re-check` resumes verification sign-off, refreshing current checks when required. `brief verifier` belongs to verification sign-off once a review round exists, else to the full check, which starts code review 1 with it; reconcile a retained lead handle first. The result cannot settle:

- `review-pending`: reconcile a lead still out before any edit.
- `inspection-pending`, `manual-complete-pending`: final inspection; a repair makes an inspection stale.
- `native-pending`: match the saved reply or live handle before you consume it or count it failed.
- `complete`: run any pending `worktree cleanup` and end the run; never rerun `report complete`.

A resumed review keeps what `round` recorded: its level and pins (one `--pins` argument, no flag for null), and `--resume-ref` with any status `resumeRef`. Before any relaunch, check live handles against the launches on record.

Report completion only when criterion evidence is current, reviews are resolved, and delivery and cleanup are accounted for.
