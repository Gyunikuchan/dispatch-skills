# Implement

Use `implement` to deliver a requirement or continue from a settled plan or approved design.

Dispatch first grounds the objective, settles the spec, and you confirm its exact contents before plan authoring at every level. You also approve the plan or design before implementation, unless the level's `plan-review` target is `0` (the sample sets `low`); then Dispatch proceeds after spec confirmation and shows the plan at handoff. A supplied plan or design reuses its governing spec directly or through the design's Parent pin. Approving the plan or design also approves the one local commit that delivery makes (one per increment for a design), never a push; the prompt says so. Existing approvals are reused only for the versions they cover. See [document layers](concepts.md#spec-design-and-plan).

## What happens

1. **Plan & tasks:** After spec settlement, a plain-language requirement starts with a plan and its configured review/fix rounds. While review runs, Dispatch asks for your approval and runs the plan's checks as a baseline; no writer starts before the review settles, and fixes that keep your intent are reported to you without a second approval. Tasks define outcomes, criteria, owned paths, and prerequisites; each runs in an isolated worktree with a native host writer (up to `write-concurrency`, default `5`). One call creates a task's worktree and renders its brief. A worktree holds tracked files only, so a repo that relies on ignored installed packages (such as a monorepo) names a setup command in its plan constraints; see [Troubleshooting](troubleshooting.md#common-problems).
2. **Build & integration:** For each ready task, the writer implements the behavior with tests it judges useful, and runs task checks. Your host agent checks each delta and lands ready results with `worktree land --no-check`, which submits and integrates each task without a check, because the full plan check run on the integrated tree covers every task's tree. Before a dependent task starts, it runs the landed task's affected tests. Disjoint tasks can land in one call. A `- Tier: utility` task that fails its checks or code review moves to the `coding` tier without a plan edit.
3. **Verify & review together:** After all tasks integrate, Dispatch runs every plan check once on the integrated tree. Then **runtime verification** and **code review** run at the same time on that tree, and nothing edits it until both finish. Their accepted fixes land as one batch, with only the affected tests. Review signs off first: another round for a MUST fix, else a lite review of the new commits, unless your host chooses a round below the [round cap](review.md#what-happens) and tells you why (you can also ask for one at any time). Then, when the tree changed, every plan check runs once more on the final tree, and verification signs off once on the reviewed result: a fix that changed proved behaviour is re-checked by the same verifier lead, and any other later fix is recorded as leaving the proof intact.
4. **Your decisions:** For each `review` criterion, your host agent gathers evidence after code review and its own rulings, then asks you once for all of them, just before delivery, and prepares the walkthrough page while you decide. Your decision binds to the tree you judged, so any later commit voids it and Dispatch asks again. If a plan command still fails and you accept that, you can waive that one command by its exact text; a waiver binds to no tree, so it also excuses every later failure of that command. Waive each command on its own.
5. **Deliver & clean up worktrees:** Dispatch lands the verified result as **one local commit** on your current branch, then cleans up internal worktrees. Your plan approval is the instruction to commit, so Dispatch does not ask again. It never pushes or opens a PR. If your branch moved while Dispatch worked, it merges your commits into its integration worktree, re-runs checks and reviews any hand-resolved conflict before it lands; your checkout stays untouched until the commit.
   - Delivery requires Git 2.38 or later, an empty index and no overlapping edited, untracked, or ignored files (other changes stay; a refusal preserves your work). A conflict is resolved in the integration worktree, not in your checkout.
   - Before it writes your branch, delivery checks that proof is current and refuses with any of these codes (leaving your branch and checkout untouched; see [Troubleshooting](troubleshooting.md)):
     - `review-confirmation-required`: a MUST rejection lacks its confirmation.
     - `sync-review-required`: a sync repair lacks its lite review.
     - `fix-review-lite-required`: a fix after the last code review round lacks its lite review.
     - `checks-required`: a plan command has neither a pass on the current tree nor a waiver, or a criterion lacks its ruling or decision.
     - `verification-required`: a targeted re-check is open, or a late fix to a required path has neither a covering verification nor a recorded `unaffected` ruling.
     - `inspection-pending`: your host agent's rulings on `inspect` criteria are not yet recorded.
     - `manual-complete-pending`: your decisions on `review` criteria are not yet recorded (asked after every step that can change the tree).
     - `story-required`: checked last at every risk level, while the [walkthrough page](#the-walkthrough-page) has no valid story.
   - To undo the delivery, run `git revert <commit>`, or `git reset --soft HEAD~1` when nothing was committed after it.
   - The verified source remains at `refs/dispatch/<id>/delivered-source` (`git restore --source=refs/dispatch/<id>/delivered-source -- <path>`). A rerun of a delivered session returns the recorded result; to change the work, see [Change something after delivery](#change-something-after-delivery). For Git details, see [delivery](../toolkit.md#worktree-deliver) and [delivery recovery](../toolkit.md#worktree-deliver-recovery).

See the [flow diagram](../../README.md#what-happens-in-a-run) for the whole sequence.

## The walkthrough page

Each run writes one HTML file, `<plan>.walkthrough.html`, in the session folder, for a reader who has not seen the task. Your host agent writes a short story; Dispatch adds the status, proof labels, code and diffs from its records and Git. It answers, in this order:

| Question | Where on the page |
| --- | --- |
| What can I now do, and is it delivered? | Title and outcome, then commit, branch and size |
| Is something waiting for my decision, what was checked, and how risky is it? | The top box: `No open blockers`, or `Needs your decision` with the number of items; the claims (or acceptance checks) checked, with the count of each proof label and whether nothing was tried live; the code review findings, how many are open and the number of rounds by AI agents; the risk level and the count of things to know, which links to `What could still go wrong` |
| Why was it made? | `Why this change` |
| What changed? | `What changed`: a diagram of the change when one helps, then each idea with its before and after, a diagram of its own when one helps, its evidence and the code lines that matter, folded. In a diagram, a thicker solid outline marks what is new or changed, and a dashed one the problem or what is removed. The first three ideas show; the rest fold |
| What could still go wrong? | `What could still go wrong`: the risk level with its reason, the story's risks, then each unsettled item once, then how to undo |
| How do I try it? | `Check it yourself` |
| Where is everything else? | `Full detail`, folded: every changed file with its diff, all claims and checks, review findings by round, answered verification questions, departures from the plan |
| What did it cost, and how long did it take? | `Cost and time` |
| What did the reviews find, and who found it? | `Reviews` |

- **Proof labels:** each claim shows one of `Tried live` (run against the real behaviour), `Automated test` (a check that ran), `Read, not run` (read in the source), `Confirmed by the user`, `Waived by the user`, `Not proved` and `Failed`. A line with several proofs shows the weakest. Neither a label nor the status says that the change is safe to merge.
- **Evidence beside each idea:** the page prints the recorded result of each claim that the story cites, then in smaller text after `How:` the action that gave it, with its screenshot when it has one. The story may replace the recorded words with its own `text`, only where a record is unclear. A change that alters something people see should carry a screenshot; otherwise its verification record gives a limit that says why not. When a claim has several screenshots, the verifier captions each with what sets it apart; screenshots with the same caption show it once, and one without its own caption shows the claim's text. A click on a screenshot, or Enter or Space when it has the focus, opens it over the whole window; Esc or the cross returns you to the same place. A tall screenshot opens at its top. If you print while a screenshot is open, only that screenshot prints.
- **Theme:** the page starts in the light or dark theme of your system. The moon or sun icon in the top right corner switches to the other theme and back, for example in a viewer that always reports light. The choice is not kept when you open the page again, and print always uses the light theme.
- **Only what is still true:** an item that a fix, a review or a later check settled drops out of the risks. Every failed or unproved claim, waived check, missing review and open question still shows, once.
- **Limits:** each verification pass that states its limits replaces the earlier list, so a limit that no longer holds drops off. A re-check without a verifier only adds to the list.
- **Cost and time:** the estimated cost from Copilot telemetry or list prices, with configured overrides, the total time, the time that the run waited for you, and the number of agents started; then each stage's cost against its time. Switch between everyone, the main agent, the agents that it started and other platforms; open `Costliest agents` for the cost by agent role and the top agents with their models. Changes after delivery show their cost and the time worked on them: each change counts all work from your first message after the previous delivery, and time worked leaves out the waits for you. The time between a delivery and your next message counts in no time figure. It appears with `diagnostics` on or off, and a script fills it in, so it costs no tokens. A figure that could not be measured reads `not measured`, never 0, and a note says why ([coverage](troubleshooting.md#understand-diagnostics-coverage)). Work after the page was written is not counted.
- **Reviews:** the distinct issues that the reviews raised, how many were accepted, how many accepted issues only one reviewer reported, and the cost of the reviews. Two bar charts follow: the kinds of problem (the five most frequent, then `Other kinds`, each split into Serious, Moderate and Minor), and one bar per reviewer, split into `Only this reviewer`, `Others found it too` and `Not accepted`, with its issues and its cost per accepted issue; under the bar, the row counts those issues by severity and says how many were rejected. One sentence names the reviewer with the most accepted issues and the one with the lowest cost per accepted issue; on a tie it names none. When only one issue was accepted and one reviewer found it, the sentence says that this reviewer found it, without counts. An issue that several reviewers reported counts once. A duplicate finding counts with its original there. `Full detail` names the reviewers of each finding, and a recipient of the page sees the model names of the reviewers. An issue without a ruling reads `open or deferred`, never rejected; one that only an earlier run of a repeated review round holds reads `replaced by a new review`.
- **Code and files:** key code lines fold behind their caption, and long lines wrap, with the wrapped part indented. While you scroll through the diff of an opened file, its row stays at the top of the window; a click on it closes the file, and from deep in a long diff you then land below the row. Diffs also mark the words that changed inside a changed line; a replaced block that shares little text with its replacement, or is too large to compare, has its line colours only. When the plan has several tasks, changed files are grouped by the task that delivers them, with line counts. A flag marks a file worth special attention: a file where the code review of the integrated change found a serious or moderate problem that was accepted or deferred and, when the plan has several tasks, a file that the story cites. The title of a task group counts its flagged files, and the opened file gives each reason above its diff; a file without a diff shows them under its row. A file without a flag still needs review.
- **Full detail:** after the changed files, one fold each, in this order:
  - `All … claims and … checks`: the title also counts each proof label.
  - Review findings: one fold per completed review round, design rounds first, then plan and code rounds, then any other. A round title gives the findings by severity, the list title and each round title say how many findings are duplicates when there are any, and a round without findings says so. A round is open at first only when it holds a finding without a ruling. Each finding shows its severity (and what it was rated down from), its ruling (`Accepted`, `Rejected`, `Duplicate`, `Deferred` or `Open`), the kind of problem and who found it, then one sentence: the start of the recorded reason for an accepted or deferred finding, else the start of the report. `Details` holds the rest of that text, the report or the reason (whichever did not give the sentence), the chosen fix of an accepted finding and whether it is the reviewer's proposal, for an accepted code review finding the fix made (the reason of each commit that fixed it, which findings fixed together share), and where the finding points (a file and line, or a section title). A finding with none of these has no `Details`.
  - Answered verification questions, when there are any.
  - Departures from the plan, under one heading per type.
- **Cold read:** before delivery of a medium- or high-risk plan, a `utility` agent with no project context reads the page once. It sees the visible text and the labels of the expandable parts, without `Cost and time`, `Reviews` and `Full detail`. Your host agent rules on its answers and corrects the story where it agrees. A failed launch is reported and does not block delivery. A low-risk change has no cold read.
- **Left out:** chat quotes, artifact hashes, raw records, local paths, internal IDs and the names of session files stay in the session folder; a `[hash]` or `[session file]` mark shows where one stood, and words for the kind of thing stand for an internal ID (for example `a requirement`, `a task` or `a claim`; `an internal reference` when the kind is unknown). Where a finding points, the page shows repository paths and section titles. Delivered commit IDs, commands and the text inside diffs stay as they are. A diff that is too large for the page gets the Git command that prints it, and a screenshot that is too large gives the reason.
- **Passing it on:** GitHub and Gmail show an HTML file as raw code, so the recipient downloads it and opens it in a browser. It runs no script and needs no network. It holds source code from the change, and it shows what the run cost, how long it took, the model names, the agent roles and the review results by reviewer, so send it only to people who may see these.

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

## Change something after delivery

Ask your host agent in the same chat, or name the session from another one. By default it makes the change directly in your checkout, runs the affected tests and commits that change alone, so you can try it at once. It records the commit in the session and tells you that the walkthrough page is behind. When you are done, say "finalise the walkthrough": one follow-up proves everything recorded and updates the page.

```text
Make the export button say "Download CSV" instead.
Also move it to the right of the toolbar.
Finalise the walkthrough.
Make the button blue, and prove it now.
Commit 4f2a91c is part of this work too: include it and finalise the walkthrough with a full review.
Drop the change you are working on; I no longer want it.
Take back the last change that you delivered.
Squash the commits of this work into one.
```

- **Approval:** your request is the approval, for the commit too. Your own uncommitted edits stay out of it, and nothing is pushed. Where a request changes a requirement, a settled decision or the scope, your words are saved, and finalising updates the spec, and any plan criterion or command that they make wrong. Work that needs its own design or several tasks is proposed as a new plan.
- **Cost of finalising:** one run of the plan's checks, one review, one proof decision and one page update, however many changes there are. A change to proved behaviour is proved again.
- **Review:** light (one light review) or full (one full code review round). Full applies when a defect in the changes together could get past one light reader and would cost more than the round, such as in a changed contract that other parts rely on or in stored data. Your host agent says which and why, without waiting; you can override it either way, but an accepted serious defect is still fixed and reviewed again. A level that staffs no code review has no light review.
- **Proof at once:** ask for it with a change, and Dispatch reopens the session first, makes the change in its own worktree and lands it as its own commit. Requests that you make before it lands join it.
- **The page:** the same file is rewritten for the work as it now stands. A list, "Updated since the first version", says what each update changed and why, with its commit.
- **Your own commits:** Dispatch includes a commit made outside it only when you name it, and reports the others that landed since; the ones it recorded need no name. A named commit must be on the delivery branch, newer than the first delivery, and no merge commit. Commit your uncommitted edits first.
- **Drop:** until a follow-up lands, you can drop it. The delivered work and its page are then as before, and a Git ref keeps the dropped commits. Once it landed, ask your host agent to take the change back: that is a new change.
- **Squash:** the final report offers it when it is safe: no remote branch that your local Git knows holds the commits, and they are the newest on your branch with no other commit between them. You get one commit with the same content, the page names it, and a Git ref keeps the old ones. Dispatch squashes only when you say so. A squash that you make yourself leaves the session unable to reopen.
- **Limits:** this works for a standalone plan, not for a design or its increments, and only for sessions of this Dispatch version. A session that you closed cannot reopen, and your checkout must be on the branch that got the delivery.

## Design delivery

For a supplied design, Dispatch delivers increments in dependency order, each in its own retained session; increments that the design marks parallel-safe can run side by side (see [Design](design.md#deliver-the-increments)). Each session lands its own local commit, and delivery serializes the commits. You record the all-increments opt-in on the design approval; it covers increment plan approvals only.
