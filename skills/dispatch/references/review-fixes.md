# Review fixes and step-back

## Writer and utility fixes

- **Assign:** Start each fix set in a clean integration worktree at a recorded HEAD with one writer at a time, verifying each delta before the next to keep changes attributable. One brief may group disjoint same-tier fixes without mixing tiers or running concurrent writers. Include accepted findings, root causes, outcome, absolute worktree, write paths, affected checks, the [Git boundary](quality-bar.md#shared), and the [edit checks](review-rules.md#fix). The assignee runs no toolkit action and creates no task worktree. Scope cross-ownership fixes whole from the owning task; settle unclear ownership from the plan and integration evidence first.
- **Recover:** For a lost handle, recover the launch from the retained reference, else the `doctor run` entry for that tier; reuse models, effort, and options only when that route is established. Before relaunch, check HEAD and compare the retained delta against the assignment so partial in-scope edits carry over. If inspection fails, keep the work and pause commit and relaunch.
- **Commit:** On inline reply (`DONE`, `BLOCKED`, or `NEEDS_CONTEXT`, changed paths, check results), verify HEAD and the nonempty delta (staged, unstaged, untracked) against the assignment and evidence. Return in-scope corrections to a `coding` writer under the same brief; keep failed deltas for correction or decision. In the integration checkout, commit with `worktree commit --review-fix` and its metadata (one commit per `implement` batch), then run affected tests.

## Step-back procedure

From round 2, the orchestrator decides without the user except for `user`.

1. Identify what fix-induced findings, hot units, and recurring `MUST` units share; repeated local patches signal a higher-level defect (a duplicated fact, ungrounded mechanism, unsatisfiable requirement, or wrong document layer).
2. Record a `ruling` with subject `step-back:<review>:<round>` and a one-line `rationale`:
   - `patch`: keep patching, citing evidence the cause is local or converging (a repeat states what changed; naming a prior rewrite is valid).
   - `rewrite`: rewrite the named units whole from governing requirements and accepted defects rather than patch history; cite task, criterion, REQ, DEC, AD, or interface IDs and search the artifact for them.
   - `re-author`: re-author the plan or design the same way.
   - `user`: escalate via [Decision Frame](review-coverage.md#review-escalation) to relax/split a requirement, escalate a plan to a design, or re-author code. Discarding integrated code stays a [user gate](decision-frame.md#user-gate-boundaries).
3. A rewrite or re-author needs a later round (lite review checks only fixes against findings). At or past the cap without an accepted `MUST`, choose `patch` or `user`.
