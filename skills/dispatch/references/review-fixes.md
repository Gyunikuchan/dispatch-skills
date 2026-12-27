# Review fixes and step-back

On-demand rules for assigning implementation review fixes and stepping back when fixes recur; load this reference only when those conditions fire.

## Writer and utility fixes

- **Assign:** Start each fix set in a clean integration worktree at a recorded HEAD, one writer at a time with no other agent there, checking each delta before the next so changes stay attributable and isolated. A single brief can group disjoint accepted fixes of the same tier to cut serial launches without mixing tiers or running concurrent writers. The brief names the accepted findings, root causes, outcome, absolute worktree, write paths, affected checks, and [Git boundary](quality-bar.md#shared), and copies the [edit checks](review-rules.md#fix). The assignee runs no toolkit action and creates no task worktree. Scope a cross-ownership fix whole from the task that owns the defective behaviour; settle unclear ownership from the plan and integration evidence before writing.
- **Recover:** For a lost handle, recover its launch from the retained reference, else from the entry that `doctor run` gives for the fix's tier; reuse its models, effort, and options only when that route is established, else leave it open. Before relaunch, check HEAD and compare the retained delta with the assignment so the replacement receives in-scope partial edits. If inspection fails, keep the work and pause commit and relaunch.
- **Commit:** On the inline reply (`DONE`, `BLOCKED`, or `NEEDS_CONTEXT`, changed paths, check results), check HEAD and the nonempty delta (staged, unstaged, untracked) against the assignment and evidence. Return an in-scope correction to a `coding` writer under the same brief, and keep a failed delta for correction or decision. In the integration checkout, commit with `worktree commit --review-fix` and its metadata (an `implement` batch commits once), then run the affected tests; a standalone code review reruns the checks instead, because no full run follows it.

## Step-back procedure

The orchestrator decides from round 2 without the user, except for `user`.

1. Find what this round's fix-induced findings, hot units, and recurring `MUST` units share; repeated local patches signal a defect sitting above them, such as one fact stated in several places, an ungrounded mechanism, an unsatisfiable requirement, or content at the wrong document layer.
2. Record one outcome as a `ruling` with subject `step-back:<review>:<round>` and a one-line `rationale`:
   - `patch`: continue patching; state the evidence that the cause is local or the review is converging. A repeated `patch` states what changed since the previous step-back. A unit rewritten in the previous round reads as hot again; a `patch` that names the rewrite is valid.
   - `rewrite`: rewrite the units named in `rationale` whole. Derive each from its governing requirements and accepted defects rather than the patch history; cite its task, criterion, REQ, DEC, AD, or interface IDs and search the artifact for them.
   - `re-author`: re-author the plan or design the same way.
   - `user`: escalate through the [Decision Frame](decision-frame.md#review-escalation) for relaxing or splitting a requirement, moving a plan up to a design, or re-authoring code. Discarding integrated code stays a [user gate](decision-frame.md#user-gate-boundaries).
3. The next round reviews a rewritten unit or re-authored artifact under the existing admission rules. At a final round with no accepted `MUST`, no further round is required: choose `patch` or `user`.
