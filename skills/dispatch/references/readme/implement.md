# Implement

Use `implement` to deliver a requirement or continue from a settled plan or approved design.

Dispatch first grounds the objective, settles the spec, and you confirm its exact contents before plan authoring at every level. You also approve the plan or design before implementation, unless the level's `plan-review` target is `0` (the sample sets `low`); then Dispatch proceeds after spec confirmation and shows the plan at handoff. A supplied plan or design reuses its governing spec directly or through the design's Parent pin. Approving the plan or design also approves the one local commit that delivery makes (one per increment for a design), never a push; the prompt says so. Existing approvals are reused only for the versions they cover. See [document layers](concepts.md#spec-design-and-plan).

## What happens

1. **Plan & tasks:** After spec settlement, a plain-language requirement starts with a plan and its configured review/fix rounds. Tasks define outcomes, criteria, owned paths, and prerequisites; each runs in an isolated worktree with a native host writer (up to `write-concurrency`, default `5`). One call creates a task's worktree and renders its brief. A worktree holds tracked files only, so a repo that resolves its own packages through ignored installed files (a monorepo, for example) can have its checks load the parent checkout's copies. Such a plan names a setup command under its constraints (for example `npm ci`, one that leaves tracked files unchanged); it runs in each worktree before the first command that needs it.
2. **Build & integration:** For each ready task, the writer implements the behavior with tests it judges useful, and runs task checks. Your host agent checks each delta and lands ready results with `worktree land --no-check`, which submits and integrates each task without a check, because the full plan check run on the integrated tree covers every task's tree. A land keeps its check only when a task not yet launched depends on the landed one. Disjoint tasks can land in one call. A `- Tier: utility` task that fails its checks or code review moves to the `coding` tier without a plan edit.
3. **Clean up, then verify & review together:** After all tasks integrate, Dispatch runs every plan check once on the integrated tree. **Test cleanup** then keeps only tests that earn their place under the [testing bar](../templates/quality-bar.md#testing), which must leave every plan check its tests, and records its deleted and merged counts, even for a no-change result; a large test diff is cleaned in waves of file-disjoint lanes, up to `write-concurrency` workers at once, then one sweep ([details](../toolkit.md#brief-test-cleanup)). When cleanup committed, the checks run again; by default each command's pass on the same clean tree is served and the rest run, and `--no-reuse` runs every command (for example after gitignored files or services changed). Then **runtime verification** and **code review** run at the same time on that tree, and nothing edits it until both finish. Their accepted fixes land as one batch. Review signs off first (another round for a MUST fix, else a lite review of the new commits), then verification signs off once on the reviewed result: a fix that changed proved behaviour is re-checked by the same verifier lead, and any other later fix is recorded as leaving the proof intact.
4. **Your decisions:** For each `review` criterion, your host agent gathers evidence after code review and its own rulings, then asks you once for all of them, immediately before delivery. Your decision binds to the tree you judged, so any later commit voids it and Dispatch asks again. If a plan command still fails and you accept that, you can waive that one command by its exact text; a waiver binds to no tree, so it also excuses every later failure of that command. Waive each command on its own.
5. **Deliver & clean up worktrees:** Dispatch lands the verified result as **one local commit** on your current branch, then cleans up internal worktrees. Your plan approval is the instruction to commit, so Dispatch does not ask again. It never pushes or opens a PR. If your branch moved while Dispatch worked, it merges your commits into its integration worktree, re-runs checks and reviews any hand-resolved conflict before it lands; your checkout stays untouched until the commit.
   - Delivery requires Git 2.38 or later, an empty index and no overlapping edited, untracked, or ignored files (other changes stay; a refusal preserves your work). A conflict is resolved in the integration worktree, not in your checkout.
   - Before it writes your branch, delivery checks that proof is current. It refuses `review-confirmation-required` while a MUST rejection lacks its confirmation, `sync-review-required` or `fix-review-lite-required` while a sync repair or a fix after the last code review round lacks its lite review, `checks-required` while a plan command has neither a pass on the current tree nor a waiver, or a criterion lacks its ruling or decision, `verification-required` while a targeted re-check is open or a late fix to a required path has neither a covering verification nor a recorded `unaffected` ruling, and `focus-required` when a medium- or high-risk plan lacks three review focus bullets. Your host agent's rulings on `inspect` criteria come after those (`inspection-pending`), and your decisions on `review` criteria come last (`manual-complete-pending`), after every step that can change the tree. A refusal leaves your branch and checkout untouched. See [Troubleshooting](troubleshooting.md).
   - To undo, run `git revert <commit>`, or `git reset --soft HEAD~1` when nothing was committed after it.
   - The verified source remains at `refs/dispatch/<id>/delivered-source` (`git restore --source=refs/dispatch/<id>/delivered-source -- <path>`). An already-delivered run returns the recorded result; further changes need a new run. See [delivery and recovery](../toolkit.md#worktree-deliver).

### Flow at a glance

```mermaid
flowchart TD
    Request(["👤 /dispatch implement"]) --> Ground["🔍 Ground the codebase<br/>(explorers)"]
    Ground --> Spec["📄 Spec<br/>✋ you confirm"]
    Spec --> Scope{"Multi-increment?"}
    Scope -->|Yes| Design["🗺️ Design + multi-platform review<br/>✋ you approve (unless config skips it)"]
    Scope -->|No| Plan
    Design --> Plan["📝 Plan + multi-platform review<br/>✋ you approve (unless config skips it)"]
    Plan --> Tasks["🧩 Writers in isolated worktrees<br/>(🟢 checks pass)"]
    Tasks --> Checks["✅ Plan checks"]
    Checks --> Cleanup["🧹 Test cleanup<br/>(utility workers, parallel on a large diff)"]
    Cleanup --> Verify["🧪 Runtime verification<br/>(verifier lead)"]
    Cleanup --> Review["⚡ Multi-platform code review"]
    Verify --> Fixes["🛠️ One batch of accepted fixes"]
    Review --> Fixes
    Fixes --> SignOff["🔁 Review sign-off, then verification sign-off"]
    SignOff --> Manual["✋ You inspect review-only criteria<br/>(when the plan has any)"]
    Manual --> Deliver["📦 One local commit<br/>+ worktree cleanup"]
    Deliver -.->|Next increment| Plan
    Deliver --> Handoff(["✅ Walkthrough"])
```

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
