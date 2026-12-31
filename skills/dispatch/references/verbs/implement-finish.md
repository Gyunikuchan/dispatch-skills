# Implement: finish

The build part (`implement.md`) landed every task unchecked. This part proves the integrated tree and delivers it.

## Procedure

Before each fix commit on the integrated tree, run the plan's fast checks (its commands not marked integration-only), as a lint fault found later costs another commit and review.

1. **Preflight inspect criteria**, as a miss found now saves a second full check. Read each `inspect` criterion's `Review:` artifact and repair any miss. Only for a missing or stale generated artifact, launch a utility worker with the criterion's scenario and plan-named output path.
2. **Full check** (`check run`, `brief verifier`), which proves every task together and gives both judges one checked tree.
   - When `git log --oneline HEAD..<caller branch>` in the integration worktree lists commits, first merge them with `worktree deliver --message <any text>`, which stops at `checks-required`, so that the check and both judges cover them.
   - In a recreated or refreshed checkout, or after dependencies change, rerun the setup command before any check or test.
   - Run `check run` on the exact integrated tree, with `--no-reuse` after ignored files, services or env changed. Repair a failure under [fix routing](../review-rules.md#fix), or record the user's waiver of that command, and rerun.
   - On the checked, clean HEAD, start both in one turn: [verify](verify.md) (`brief verifier` and its lead) and code review 1 (`review run integration --kind code`).
   - Neither you nor a writer edits the integration checkout until the lead's issues and the review round are ruled.
3. **Code review** (`review run`, `adjudicate`, `brief fix-review-lite`), which signs off before verification does.
   - Apply the [shared](../quality-bar.md#shared), [code](../quality-bar.md#code) and [testing](../quality-bar.md#testing) criteria. A green suite cannot detect missing protection, so deleting a test that meets the testing bar is a MUST finding whose accepted fix restores or rewrites it.
   - Rule findings, rejection confirmations and duplicates under [adjudication](../review-rules.md#adjudicate) and [fix steps](../review-rules.md#fix), and close weak rows and rule verification issues as the verify guide says. With none accepted, record the cycle at once.
   - When a round reports `repositoryChanges`, follow [repository changes](../review-coverage.md#repository-changes-from-native-voices).
   - Hold the accepted fixes of both stages until both settle, then commit them as one batch with `worktree commit`, the tests and static checks added for the lead included, which code review judges. Only a batch with a review finding adds `--review-fix` metadata (`help worktree commit` for that record). A fix writer's reply ends its launch.
   - After this batch and each later or re-check fix, run only the affected tests (any that exercise or import a changed path), which the fixer names and you check. Repair, commit and rerun a failure.
   - When an accepted MUST fix lands, run another round; else [check the fix](../review-rules.md#check-the-fix) or choose a [round](../review-rules.md#rounds-and-convergence).
   - Sign-off needs a completed review with settled [failed-slot coverage](../review-coverage.md#failed-slot-coverage), no open escalations and no unresolved accepted fixes. It covers the exact integration HEAD, or each later commit is a recorded fix, fixes no accepted MUST finding and is named by a lite note.
   - Take a `coverage-decision` refusal or a `user` decision to the [Decision Frame](../review-coverage.md#review-escalation) with a recommendation.
4. **Verification sign-off** (`brief verifier`, `re-check`) proves the reviewed HEAD and whatever changes it later.
   - Wait until every review round and lite review settles, as a re-check is the costliest step after review.
   - Whenever HEAD moved since the last full pass, run the full check before a re-check, whose brief then credits it, and before delivery; repair and review a failure.
   - Leave the integration checkout unedited while a re-check is open.
   - Until the cycle's record has an empty `open` list, continue the retained lead on a new brief, then record the cycle with `head` set to the commit it tested.
   - Then close every late fix (recorded after that commit), docs included, as proof must cover what ships. When check-failure repairs or accepted fixes changed proved behaviour, open a re-check and continue the retained lead on those fixes together; else rule each fix `unaffected` with a reason. `help verification re-check` holds records and closing rules.
   - Route issues to [verify](verify.md). A fix here needs affected tests, review sign-off and this sign-off again, up to that guide's fix-round limit.
5. **Final inspection** (`inspection-pending`, `manual-complete-pending`) rules the criteria on the tree that ships.
   - Rule each `inspect` criterion yourself, re-reading its `Review:` artifact only if an edit since preflight invalidated it. Append an `inspection:SC<n>` `ruling` `met` (key `ruling:inspection:SC<n>`) whose rationale names the paths and observations.
   - For each `review` criterion, check the declared scenario and status and gather evidence. After your rulings and the last commit, ask the user once for all open `review` criteria with that evidence, in the turn that starts the story.
   - Their `manual-complete` (`help manual-complete` for its fields) binds to the clean tree they judged, so a later commit voids it. Only the user records it.
6. **Write the story** (`report render`) at every risk tier, as the user judges from the page a change they did not watch.
   - Follow [the story template](../templates/walkthrough.md#story), with a risk for each writer-reported shortcut (its limit and trigger) and each deviation that you ruled. Run `report render` until it names no problem.
   - When the result returns `coldRead`, launch one utility agent on that file, whose reader knows nothing of the work. Rule on its answers, correct the story where you agree and render. Start no second read, and report a failed launch without holding delivery.
7. **Deliver, report and clean up** (`worktree deliver`, `sync-review-pending`, `report complete`). The exact verified source becomes one local caller commit; the recorded approval is the user's instruction to make it, so ask nothing more and apply nothing by hand.
   - Run `worktree deliver --commit <message-file|->` or `--message <text>`, with a message that follows the host repository's commit rules and has a blank line after its title. Rerun until it returns `ok`; an interrupted call continues under `help worktree deliver recovery`.
   - `sync-conflict`: resolve within both sides' intent, and regenerate a conflicted `[GENERATED]` path with the plan-declared command, never by hand. Escalate under the user gate only when a resolution would discard accepted work or change intent.
   - `sync-review-required` or `fix-review-lite-required`: run `brief fix-review-lite`, then finish its lite review and note as in step 3. Commit accepted fixes with `worktree commit` and rerun checks.
   - A sync repair is a late fix, and a resolution that changes proved behaviour needs a re-check: settle both under step 4 before delivery.
   - Once `worktree deliver` returns `ok`, confirm that no agent uses the owned worktrees and copy out what you need. Then chain `report complete` and [`worktree cleanup`](../worktree-cleanup.md), stopping at the first refusal, and report behaviour, evidence and concerns with page and artifact links.

When the plan needs an edit, edit it under the [revision protocol](../spec-stage.md#revision-protocol). A closed session cannot continue, so run `worktree close --reason <reason>` only if the user ends the work. Discarding work needs the [user gate](../decision-frame.md#user-gate-boundaries); note what stays unresolved or retained.

On interruption or compaction, follow [implement recovery](../implement-recovery.md).

Report completion only when criterion evidence is current, reviews are resolved, and delivery and cleanup accounted for.
