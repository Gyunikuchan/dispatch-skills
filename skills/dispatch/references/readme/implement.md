# Implement

Use `implement` to deliver a requirement or continue from a settled plan or approved design.

Dispatch first grounds the objective, settles the spec, and you confirm its exact contents before plan authoring at every level. You also approve the plan or design before implementation, unless the level's `plan-review` target is `0` (the sample sets `low`); then Dispatch proceeds after spec confirmation and shows the plan at handoff. A supplied plan or design reuses its governing spec directly or through the design's Parent pin. Approving the plan or design also approves the one local commit that delivery makes (one per increment for a design), never a push; the prompt says so. Existing approvals are reused only for the versions they cover. See [document layers](concepts.md#spec-design-and-plan).

## What happens

1. **Plan & tasks:** After spec settlement, a plain-language requirement starts with a plan and its configured review/fix rounds. While review runs, Dispatch asks for your approval and runs the plan's checks as a baseline; no writer starts before the review settles, and fixes that keep your intent are reported to you without a second approval. Tasks define outcomes, criteria, owned paths, and prerequisites; each runs in an isolated worktree with a native host writer (up to `write-concurrency`, default `5`). One call creates a task's worktree and renders its brief. A worktree holds tracked files only, so a repo that resolves its own packages through ignored installed files (a monorepo, for example) can have its checks load the parent checkout's copies. Such a plan names a setup command under its constraints (for example `npm ci`, one that leaves tracked files unchanged); it runs in each worktree before the first command that needs it.
2. **Build & integration:** For each ready task, the writer implements the behavior with tests it judges useful, and runs task checks. Your host agent checks each delta and lands ready results with `worktree land --no-check`, which submits and integrates each task without a check, because the full plan check run on the integrated tree covers every task's tree. Before a dependent task starts, it runs the landed task's affected tests. Disjoint tasks can land in one call. A `- Tier: utility` task that fails its checks or code review moves to the `coding` tier without a plan edit.
3. **Verify & review together:** After all tasks integrate, Dispatch runs every plan check once on the integrated tree. Then **runtime verification** and **code review** run at the same time on that tree, and nothing edits it until both finish. Their accepted fixes land as one batch, with only the affected tests. Review signs off first (another round for a MUST fix, else a lite review of the new commits), then, when the tree changed, every plan check runs once more on the final tree, and verification signs off once on the reviewed result: a fix that changed proved behaviour is re-checked by the same verifier lead, and any other later fix is recorded as leaving the proof intact.
4. **Your decisions:** For each `review` criterion, your host agent gathers evidence after code review and its own rulings, then asks you once for all of them, immediately before delivery. Your decision binds to the tree you judged, so any later commit voids it and Dispatch asks again. If a plan command still fails and you accept that, you can waive that one command by its exact text; a waiver binds to no tree, so it also excuses every later failure of that command. Waive each command on its own.
5. **Deliver & clean up worktrees:** Dispatch lands the verified result as **one local commit** on your current branch, then cleans up internal worktrees. Your plan approval is the instruction to commit, so Dispatch does not ask again. It never pushes or opens a PR. If your branch moved while Dispatch worked, it merges your commits into its integration worktree, re-runs checks and reviews any hand-resolved conflict before it lands; your checkout stays untouched until the commit.
   - Delivery requires Git 2.38 or later, an empty index and no overlapping edited, untracked, or ignored files (other changes stay; a refusal preserves your work). A conflict is resolved in the integration worktree, not in your checkout.
   - Before it writes your branch, delivery checks that proof is current. It refuses `review-confirmation-required` while a MUST rejection lacks its confirmation, `sync-review-required` or `fix-review-lite-required` while a sync repair or a fix after the last code review round lacks its lite review, `checks-required` while a plan command has neither a pass on the current tree nor a waiver, or a criterion lacks its ruling or decision, and `verification-required` while a targeted re-check is open or a late fix to a required path has neither a covering verification nor a recorded `unaffected` ruling. Your host agent's rulings on `inspect` criteria come after those (`inspection-pending`), then your decisions on `review` criteria (`manual-complete-pending`), after every step that can change the tree. Last, at every risk level, it refuses `story-required` while the [walkthrough page](#the-walkthrough-page) has no valid story. A refusal leaves your branch and checkout untouched. See [Troubleshooting](troubleshooting.md).
   - To undo, run `git revert <commit>`, or `git reset --soft HEAD~1` when nothing was committed after it.
   - The verified source remains at `refs/dispatch/<id>/delivered-source` (`git restore --source=refs/dispatch/<id>/delivered-source -- <path>`). An already-delivered run returns the recorded result; further changes need a new run. See [delivery](../toolkit.md#worktree-deliver) and [delivery recovery](../toolkit.md#worktree-deliver-recovery).

See the [flow diagram](../../README.md#what-happens-in-a-run) for the whole sequence.

## The walkthrough page

Each run writes one HTML file, `<plan>.walkthrough.html`, in the session folder, for a reader who has not seen the task. Your host agent writes a short story; Dispatch adds the status, proof labels, code and diffs from its records and Git. It answers, in this order:

| Question | Where on the page |
| --- | --- |
| What can I now do, and is it delivered? | Title and outcome, then commit, branch and size |
| Is something waiting for my decision? | Status: `No open blockers`, or `Needs your decision` with each item; the risk level and its reason; how much is tested, only read or not proved |
| Why was it made? | `Why this change` |
| What changed? | `What changed`: before and after, the lines of code that matter, and their proof |
| What are the risks? | Risks, unproved claims, problems put off, waived checks, limits, unreviewed fixes, and how to undo |
| How do I try it? | `Check it yourself` |
| Where is everything else? | `Full detail`, folded or listed: each changed file and its diff, all claims and checks, screenshots, review findings, departures from the plan |

- **Proof labels:** `Tested` (run or covered by a check), `Confirmed by the user`, `Read only` (inspected, not run), `Waived by the user`, `Not proved` and `Failed`. A line with several proofs shows the weakest. Neither a label nor the status says that the change is safe to merge.
- **Cold read:** before delivery of a medium- or high-risk plan, a `utility` agent with no project context reads the page once. It sees the visible text and the labels of the expandable parts. Your host agent rules on its answers and corrects the story where it agrees. A failed launch is reported and does not block delivery. A low-risk change has no cold read.
- **Left out:** chat quotes, artifact hashes, raw records and local paths stay in the session folder. Commit IDs and the text inside diffs stay as they are. A diff or screenshot too large for the page is named, and a diff gets the Git command that prints it.
- **Passing it on:** GitHub and Gmail show an HTML file as raw code, so the recipient downloads it and opens it in a browser. It runs no script and needs no network. It holds source code from the change, so send it only to people who may see that code.

## How to use it

Describe the change you want, or pass the path to a settled plan or approved design.

```text
/dispatch implement: Add CSV export to the transactions page
/dispatch implement: <settled plan path>
/dispatch implement: <approved design path>
```

Implementation follows the artifact's prerequisites and recorded decisions. Independent tasks may run concurrently when `write-concurrency` is above one. After its checks pass, the writer cleans up its own production diff once and reruns the checks if that changed anything; no separate refactor stage is required. Runtime verification proves behaviour by running it and reports tests or static checks the writers missed, which a writer then adds. If the host platform has no configured writer, see [Configure Dispatch](configuration.md).

Session ids: `session init` prints `sessionIdSource`. `env` means your host or `--session-id` supplied the id, so a later `init` in the same chat reuses the session. `generated` means Dispatch had no id and drew a random one; the result carries a warning, and you reactivate that session by its folder instead.

## When requirements change

Ask your host agent to revise the spec when intent changes, then update its design or plan through the appropriate recovery path. The host checks the new contents and obtains new approval where required. Completed work and review history are preserved, and the host decides which checks to repeat. Design-owned work first revises and approves the design. Standalone implementation can return to its own plan authoring before tasks start; after tasks start it preserves work and stops for re-planning. A new prerequisite can require another check after that prerequisite finishes.

Removing a task from the plan does not remove its code. For example, dropping a completed reporting task keeps the report code until you approve its removal. See [Troubleshooting](troubleshooting.md) if work cannot continue.

## Design delivery

For a supplied design, Dispatch delivers increments in dependency order, each in its own retained session; increments that the design marks parallel-safe can run side by side (see [Design](design.md#deliver-the-increments)). Each session lands its own local commit, and delivery serializes the commits. You record the all-increments opt-in on the design approval; it covers increment plan approvals only.
