# Follow-up of a delivered session

A follow-up is one more change to work that already landed. It lands as its own commit and takes the path of a late fix, because the approved plan, the reviews and the proof of the first delivery still count.

## Take the request

Take this conversation's session, else find it with `session list`, and run `session reactivate --session-dir <session> --host <platform>`. Then choose by the request:

- **A change within the approved scope:** run `worktree reopen` before any edit. The request is the approval, the commit included, so ask for no other.
- **A changed requirement or settled decision:** reopen first, because `worktree drop` restores the files as they were at the reopening. Then, before the code, update the spec with the user's words, and the plan criteria that it makes wrong, under the [revision protocol](spec-stage.md#revision-protocol). The request is the quote for the new `confirm` and `approval`; ask only where it can be read in more than one way.
- **Work that needs its own design or several tasks:** propose a new plan instead, because one light review cannot carry it.
- **The user opts out of the session:** edit the files directly, and say that the walkthrough page will not show the change.
- **Nothing has landed yet:** treat the request as a late fix under the [finish guide](verbs/implement-finish.md).
- **A follow-up is already open:** the request joins it, so both share one check run and one review.

A commit made outside Dispatch joins only when the user says that it belongs to this work: name it with `--include`. Uncommitted edits cannot join, so ask the user to commit theirs first. Tell the user the result's `others` commits. An open follow-up takes no more names: land it, then reopen with them.

When `worktree reopen` refuses, its message gives the next step. A session of a design or of an earlier Dispatch version cannot reopen, so propose a new plan.

## Steps

Run `status show --resume` and take the step of its `reason`; an interrupted follow-up continues the same way. Start no first verification and, unless the user asks, no full review round: the first delivery had both, and a light review covers a late fix. Edits to the spec or plan start no plan review.

1. **`move-pending`**: first rerun the action that the result names.
2. **`follow-up-empty`**: make the change in the integration checkout, yourself or through a writer under [fix routing](review-rules.md#fix), with its tests. Run the affected tests, then `worktree commit` with a reason that names the request. If it repairs a finding that a review put off, append a new `accepted` ruling, or the page still lists it as put off. Rerun the setup command first when the checkout is new or its dependencies changed.
3. **`checks-pending`**: `check run` on the new tree; repair a failure and rerun. Meanwhile start step 4's light review where commands run in the background, as both read one commit.
4. **`fix-review-lite-pending`**: `brief fix-review-lite`, then its light review and note under [check the fix](review-rules.md#check-the-fix) (`help brief fix-review-lite` for a refused note). It covers the commits that the user named too. A level that staffs no code review owes none. A repair is a new fix: check and review it as well.
5. **`review-settled`, `verification-pending`** (action `re-check` or `brief verifier`): decide for each late fix, a named commit included, whether it changes proved behaviour. If it does, open a re-check and continue or launch the verifier on a new brief; else append an `unaffected` ruling with the reason that the proof still holds. `help verification re-check` holds the records.
6. **`inspection-pending`, `manual-complete-pending`**: rule each `inspect` criterion again on the current tree; the user confirms each `review` criterion again.
7. **`story-required`**: rewrite the [story](templates/walkthrough.md#story) for a reader who never saw the first version, and add its [update line](templates/walkthrough.md#after-a-follow-up) in your own words, never as a chat quote. Then run `report render` and repair what it names. Launch no second cold read, because the first tested it on a newcomer.
8. **`delivery-pending`**: `worktree deliver` with a message for this change only; rerun it until it returns `ok`. It makes one new commit and leaves the earlier ones alone; a follow-up of named commits alone makes none.
   - `sync-conflict`: resolve and stage each path within the intent of both sides, then rerun. `sync-review-pending`: give the merge its light review as in step 4.
9. **`delivered`**: once no agent uses the worktrees and you copied out what you need, chain `report complete` and [`worktree cleanup`](worktree-cleanup.md); stop at a refusal. When `report complete` returns `squash`, offer the [squash](#squash-the-commits) in one line of the final report.

For any other reason, first clear what its `evidence` names.

## Drop a follow-up

A landed follow-up cannot be dropped: to undo it, [reopen](#take-the-request) and take the change back as a new follow-up.

Only when the user gives up an open follow-up, run `worktree drop --reason "<reason>"`, because dropping discards work. The delivered work then counts as before: spec, plan, story and page are restored, and `ref` keeps the dropped commits. Run `status show --resume` for the step that is left.

## Squash the commits

Only when the user says so, run `worktree squash` with a message that describes the whole work, because it rewrites their branch. Then always repeat `report complete`, which puts the new commit on the page. Report the new commit and the `ref` that keeps the old ones. When it refuses the squash as unsafe, give the user its reason and make none by hand, because the session cannot follow one.
