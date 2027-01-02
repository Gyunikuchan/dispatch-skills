# Implement: finish

[implement.md](implement.md) landed every task unchecked. This part proves the integrated tree and delivers it.

## Procedure

Before each fix commit on integration, run the plan's fast checks (not marked integration-only) so lint faults do not cost another commit and review.

1. **Preflight inspect criteria** (catches misses before full check). Read each `inspect` criterion's `Review:` artifact and repair misses. Launch a utility worker only for missing/stale generated artifacts, using the criterion's scenario and plan-named output path.
2. **Full check** (`check run`, `brief verifier`), proving all tasks together on one tree.
   - If `git log --oneline HEAD..<caller branch>` lists commits, merge them via `worktree deliver --message <text>` first (stops at `checks-required`) so check and judges cover them.
   - Rerun setup in recreated/refreshed checkouts or after dependency changes.
   - Run `check run` on exact integrated HEAD (`--no-reuse` after ignored files, services or env changed); repair failures under [fix routing](../review-rules.md#fix) or record a user waiver, and rerun.
   - On clean checked HEAD, start both in one turn: [verify](verify.md) (`brief verifier`) and code review 1 (`review run integration --kind code`). Do not edit integration until both settle.
3. **Code review** (`review run`, `adjudicate`, `brief fix-review-lite`), signing off before verification.
   - Apply [shared](../quality-bar.md#shared), [code](../quality-bar.md#code) and [testing](../quality-bar.md#testing): a green suite misses lost protection, so deleting a valid test is a MUST finding.
   - Rule findings, rejections and duplicates under [adjudication](../review-rules.md#adjudicate) and [fix steps](../review-rules.md#fix); settle weak rows/issues per verify. With none accepted, record the cycle at once. When a round reports `repositoryChanges`, follow [repository changes](../review-coverage.md#repository-changes-from-native-voices).
   - Hold accepted fixes from both stages until both settle, then batch them via `worktree commit` (including lead-requested tests/checks). Add `--review-fix` only when a review finding is included (`help worktree commit`). A fixer's reply ends its launch.
   - After this batch and each later/re-check fix, run only affected tests (named by fixer, checked by you); repair, commit and rerun failures.
   - Accepted MUST fixes require another round; else [check the fix](../review-rules.md#check-the-fix) or pick a [round](../review-rules.md#rounds-and-convergence).
   - Sign-off needs a completed review with settled [failed-slot coverage](../review-coverage.md#failed-slot-coverage), no open escalations, and no unresolved accepted fixes—covering exact HEAD, or each later commit is a non-MUST recorded fix named by a lite note. Take a `coverage-decision` refusal or `user` decision to the [Decision Frame](../review-coverage.md#review-escalation) with a recommendation.
4. **Verification sign-off** (`brief verifier`, `re-check`) proves reviewed HEAD and later changes.
   - Wait until all review rounds and lite reviews settle (re-check is costliest after review).
   - If HEAD moved since the last full pass, run `check run` before re-check (credited in its brief) and before delivery. Leave integration unedited while re-check is open.
   - Continue the retained lead on a new brief until the cycle's `open` list is empty, then record the cycle with the tested `head`.
   - Close every late fix after that commit (docs included): open a re-check continuing the lead when proved behaviour changed, else rule `unaffected` with reason (`help verification re-check`). Route issues to [verify](verify.md); fixes rerun affected tests, review sign-off and verification sign-off up to that guide's fix-round limit.
5. **Final inspection** (`inspection-pending`, `manual-complete-pending`) rules criteria on the shipping tree.
   - Rule each `inspect` criterion (re-read its `Review:` artifact only if an edit since preflight invalidated it) with subject `inspection:SC<n>` (key `ruling:<subject>`, `met`, naming paths and observations).
   - After your rulings and last commit, ask the user once for all open `review` criteria with scenario evidence, in the turn starting the story. Their `manual-complete` (`help manual-complete`) binds to the clean judged tree—a later commit voids it.
6. **Write the story** (`report render`) at every risk tier, since the user judges an unwatched run from this page.
   - Follow [the story template](../templates/walkthrough.md#story), recording a risk per writer shortcut (limit/trigger) and ruled deviation. Repeat `report render` until clean.
   - When `coldRead` returns, launch one utility reader on that file, rule on its answers, fix agreed points and re-render. Start no second read; report failed launches without blocking delivery.
7. **Deliver, report and clean up** (`worktree deliver`, `sync-review-pending`, `report complete`). Approval authorizes one local caller commit—apply nothing by hand and ask no more.
   - Run `worktree deliver --commit <message-file|->` or `--message <text>` following host commit rules (blank line after title). Rerun until `ok`; see `help worktree deliver recovery` if interrupted.
   - On `sync-conflict`, resolve within both sides' intent and regenerate conflicted `[GENERATED]` files via the plan command (never by hand); escalate only if discarding accepted work or changing intent.
   - On `sync-review-required` or `fix-review-lite-required`, run `brief fix-review-lite`, finish lite review/note as in step 3, commit accepted fixes, and rerun checks. Sync repairs are late fixes; behaviour-changing resolutions need re-check under step 4.
   - Once `worktree deliver` returns `ok`, confirm no agent uses owned worktrees, copy out needed files, chain `report complete` and [`worktree cleanup`](../worktree-cleanup.md), and report behaviour, evidence, concerns and artifact links.

When the plan needs edits, follow the [revision protocol](../spec-stage.md#revision-protocol). Run `worktree close --reason <reason>` only if the user halts work (a closed session cannot continue). Discarding work needs the [user gate](../decision-frame.md#user-gate-boundaries); note unresolved/retained items. On interruption or compaction, follow [implement recovery](../implement-recovery.md). Report completion only when evidence, reviews, delivery and cleanup are settled.
