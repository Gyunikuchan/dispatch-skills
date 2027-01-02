# Follow-up of a delivered session

A *follow-up* reopens a delivered session to prove changes since delivery; prior plans, reviews, and proof still count.

## Take the request

Take this conversation's session (else `session list`), then run `session reactivate --session-dir <session> --host <platform>`:

- **Steer directly, prove once** so the user tries each change immediately and pays for proof once. Edit on the delivery branch (ask them to switch if on another), run affected tests, and commit that change alone (never their uncommitted edits). Record `note` `steering:<full commit ID>` (again after amend/rebase). The request approves the commit; never push. While a follow-up is open, edit inside its checkout instead (shared proof, no note).
- **Save intent when said, apply when proved**, because compaction drops chat and reviewers judge by spec and plan. The note states what changed and quotes [words worth keeping](spec-authoring.md#resolve-and-author). Once reopened (before checks/review), fold notes into the spec via the [revision protocol](spec-stage.md#revision-protocol); update changed REQs, DECs, or scope (quoting for `confirm` and `approval`) plus only invalidated plan criteria/commands. Add no plan task or plan review.
- **Finalise in one follow-up.** On "finalise the walkthrough" or when proving at once, run `worktree reopen`, passing `--include` only for outside commits the user claims. Report `others`, read `ledger query --kind note`, and follow [steps](#steps).

Exceptions:

- **Needs own design or multiple tasks:** propose a new plan first.
- **Nothing landed yet:** treat as a late fix in [finish guide](verbs/implement-finish.md).
- **Cannot reopen** (design, increment, or older Dispatch version): propose a new plan.
- **User wants to share or open a PR while stale:** offer to finalise first.

## Steps

Run `status show --resume` and act on its `reason`. Skip initial verification (already run).

1. **`move-pending`**: rerun the action named in the result.
2. **`follow-up-empty`**: change the integration checkout (yourself or a writer per [fix routing](review-rules.md#fix)) with tests, run affected tests, and `worktree commit` citing the request. If nothing changes (no claimed `others`), drop the follow-up.
3. **`checks-pending`**: run setup if the checkout or dependencies are new. Run `check run` (fix and rerun failures); start step 4's review in parallel when background commands are supported, since both read one commit.
4. **`fix-review-lite-pending`**: apply the [chosen-round principle](review-rules.md#rounds-and-convergence) to all changes together (past the cap too): run `review run integration --kind code`, or `brief fix-review-lite` and its note per [check the fix](review-rules.md#check-the-fix). State which and why in one line; the user may override. Levels with no code review owe none. Repairs require checking and review too.
5. **`review-settled`, `verification-pending`** (`re-check` or `brief verifier`): decide per late fix (including included commits) whether proved behaviour changed. If so, open a re-check and continue or launch the verifier; else append an `unaffected` ruling explaining why proof holds (`help verification re-check`). Mark repaired deferred findings with a new `accepted` ruling.
6. **`inspection-pending`, `manual-complete-pending`**: re-rule `inspect` criteria on the current tree; the user re-confirms `review` criteria.
7. **`story-required`**: rewrite [story](templates/walkthrough.md#story) with its [update line](templates/walkthrough.md#after-a-follow-up), run `report render`, and fix what it names. Skip a second cold read (the first tested a newcomer).
8. **`delivery-pending`**: `worktree deliver` with a follow-up-only message until `ok` (one new commit; included-only follow-ups add none).
   - `sync-conflict`: resolve and stage within both sides' intent, then rerun. `sync-review-pending`: give the merge a lite review.
9. **`delivered`**: once no agent uses the worktrees and outputs are copied, chain `report complete` and [`worktree cleanup`](worktree-cleanup.md); stop on refusal.

For other reasons, clear what `evidence` names first.

## Drop a follow-up

Run `worktree drop --reason "<reason>"` only when the user abandons an open follow-up or it has no own commit yet, since dropping discards work (included commits stay on the user's branch). `ref` preserves dropped commits.

## Squash the commits

Run `worktree squash` (describing the whole work) only on user request, since it rewrites their branch. If refused as unsafe, report the reason and never squash manually (the session cannot track it).
