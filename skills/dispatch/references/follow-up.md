# Follow-up of a delivered session

A *follow-up* reopens a delivered session to prove what changed since. The earlier plan, reviews and proof still count.

## Take the request

Take this conversation's session, else find it with `session list`, and run `session reactivate --session-dir <session> --host <platform>`. Then work by these principles:

- **Steer directly, prove once,** so that the user can try each change at once and pays for its proof once. Make the change in their checkout, on the delivery branch (ask them to switch when it is on another), run the affected tests and commit that change alone, never their uncommitted edits. Record the commit in a `note` under `steering:<full commit ID>`, and again when an amend or rebase replaces it. The request approves the commit; push nothing. While a follow-up is open, the change goes into its checkout instead, shares its proof and needs no note.
- **Save intent when it is said, apply it when it is proved,** because a compaction loses the chat, a drop undoes what changed after a reopening, and reviewers judge by spec and plan. The note says what changed and quotes the user's [words worth keeping](spec-authoring.md#resolve-and-author). Apply the notes once, after the reopening and before its checks and review: add those words to the spec under the [revision protocol](spec-stage.md#revision-protocol). Where they change a requirement, a settled decision or the scope, change that too, quoting them for `confirm` and `approval`, with only the plan criteria and commands that they make wrong. Add no plan task and start no plan review.
- **Finalise everything recorded in one follow-up.** On "finalise the walkthrough", or when the user wants a change proved at once, run `worktree reopen`, naming with `--include` only outside commits that the user claims for this work. Tell them the `others`, read the notes (`ledger query --kind note`) and take the [steps](#steps).

Cases that these leave open:

- **Work that needs its own design or several tasks:** propose a new plan before you change anything.
- **Nothing has landed yet:** treat the request as a late fix under the [finish guide](verbs/implement-finish.md).
- **The session cannot reopen** (a design, its increment or an earlier Dispatch version): propose a new plan.
- **The user wants to share the page or open a pull request while it is behind:** offer to finalise first.

## Steps

Run `status show --resume` and take the step of its `reason`. Start no first verification: the first delivery had one.

1. **`move-pending`**: first rerun the action that the result names.
2. **`follow-up-empty`**: make the change in the integration checkout, yourself or through a writer under [fix routing](review-rules.md#fix), with its tests, run the affected ones, then `worktree commit` with a reason that names the request. When finalising finds nothing to change, because the user claims none of the `others`, the page is current: drop the follow-up.
3. **`checks-pending`**: a new checkout, or one with changed dependencies, first needs the setup command. `check run` on the new tree; repair a failure and rerun. Meanwhile start step 4's review where commands run in the background, as both read one commit.
4. **`fix-review-lite-pending`**: apply the [chosen-round principle](review-rules.md#rounds-and-convergence) to all the changes together, past the cap too: run `review run integration --kind code`, or `brief fix-review-lite` and its note under [check the fix](review-rules.md#check-the-fix). Say which and why in one line and go on; the user can override it. A level that staffs no code review owes none. A repair is a new fix: check and review it too.
5. **`review-settled`, `verification-pending`** (action `re-check` or `brief verifier`): decide for each late fix, an included commit too, whether it changes proved behaviour. If it does, open a re-check and continue or launch the verifier on a new brief; else append an `unaffected` ruling with the reason that the proof still holds. `help verification re-check` holds the records. For a repaired finding that a review put off, append a new `accepted` ruling, or the page still lists it as put off.
6. **`inspection-pending`, `manual-complete-pending`**: rule each `inspect` criterion again on the current tree; the user confirms each `review` criterion again.
7. **`story-required`**: rewrite the [story](templates/walkthrough.md#story) and add its [update line](templates/walkthrough.md#after-a-follow-up). Then run `report render` and repair what it names. Launch no second cold read, because the first tested it on a newcomer.
8. **`delivery-pending`**: `worktree deliver` with a message for this follow-up only; rerun it until it returns `ok`. It makes one new commit and leaves the earlier ones alone; a follow-up of included commits alone makes none.
   - `sync-conflict`: resolve and stage each path within the intent of both sides, then rerun. `sync-review-pending`: give the merge its light review.
9. **`delivered`**: once no agent uses the worktrees and you copied out what you need, chain `report complete` and [`worktree cleanup`](worktree-cleanup.md); stop at a refusal.

For any other reason, first clear what its `evidence` names.

## Drop a follow-up

Run `worktree drop --reason "<reason>"` only when the user gives up an open follow-up, or when it has no commit of its own yet, because dropping discards work, while included commits stay on the user's branch and join again. `ref` keeps the dropped commits.

## Squash the commits

Only when the user says so, run `worktree squash` with a message that describes the whole work, because it rewrites their branch. When it refuses the squash as unsafe, give the user its reason and make none by hand, because the session cannot follow one.
