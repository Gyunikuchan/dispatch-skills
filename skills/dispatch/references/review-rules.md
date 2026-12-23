# Review rules

Keep findings, fixes, rulings and their evidence in linked artifacts; the toolkit owns generated sections. Retain a full standalone report; inspect raw platform output when evidence is disputed. The [shared review prompt](templates/review-prompt.md) owns what reviewers read and adjacent discovery.

## Adjudicate

Read `findings.md` before ruling. Check `intent` and `spec` findings first against REQs and DECs; `spec` covers governing-text defects and `testing` missing verification. A finding marked `unresolved-locus:` never matches by location; find its locus from its defect text. On a large round, a Utility research explorer (`brief explorer`, no output path) may read the cited loci in one batch; verify each load-bearing claim at source and keep every ruling yours.

**Accept a finding when it is real, reachable and worth its fix.** Verify the claim against current source and governing outcomes, and its reachability yourself: re-rate a `realistic` trigger that needs an internal-contract breach or an improbable hypothetical to `contrived`. Apply [Proportionality](quality-bar.md#shared) and the [grounding rules](templates/review-severity.md#grounding); the rationale names the trigger and weighs the harm against what the fix adds. Why: each accepted fix is a new mechanism for the next round to probe, so accepting improbable findings grows the surface.

Reject a valid finding whose fix costs more in code, reading, AX (agent experience) or DX (developer experience) than its expected harm, a `MUST` included (confirmation settles it; never accept just to skip a round), unless it is `standards` or `maintainability` or its fix deletes or narrows code, states or text. Reject a maintainability or performance finding against a writer-reported `Shortcut:` after verifying its limit and citing the report, unless the expected load crosses it. Never reject a real intent, correctness or simplicity-floor defect as bloat: attacker-controlled input at a trust boundary is reachable, so missing validation there, or a shortcut that removes it, is a defect.

**Rule on the defect, not the reviewer's diagnosis.** Reviewers misread code and propose local patches; the orchestrator holds the governing context. Accept a real defect whose cause, locus, category, origin, rating or fix is wrong, correcting it with source evidence in `rationale`. Correct a rating only through `impact`, `trigger` or both, raised or lowered, `critical` included; severity follows the [rubric](templates/review-severity.md#rubric) matrix. Concurrence guards the orchestrator's own errors: a rejected MUST needs [reviewer confirmation](#rejections-and-confirmation), an accepted MUST fix a later reviewed round before delivery; both read the higher of the original and corrected severity, and a lowered rating sets priority and display only.

A settled DEC may resolve an intent claim without the user: cite it in the rationale. Cases that the [user gate](decision-frame.md#user-gate-boundaries) lists go to the user; record changed intent through the [revision protocol](spec-stage.md#revision-protocol). The orchestrator removes an accepted unrequested-behaviour `intent` finding; keeping the behaviour is changed intent.

Fill `rulings.json` with `accepted`, `rejected`, `duplicate` (original finding id first in its rationale) or `deferred` and an evidence-backed rationale ([Fix](#fix) step 2 sets `fix`). Append the array in one `ledger append` (`help ruling`). Cite the prior ruling to reject a repeated settled claim without new evidence. A finding that reverses an earlier accepted ruling or an approved plan criterion needs the governing spec or plan cited in its ruling, where the conflict resolves. Malformed, empty, truncated or refused platform reports use [platform fallback](platforms.md); rule an `uncategorized` claim like any other.

## Rejections and confirmation

A rejected MUST stays pending until each original logical source slot, or its configured reserve or native substitute, explicitly agrees with an evidence-backed rationale. For a tool-only finding, use the first non-reserve reviewer in its original saved roster; with none, stop with `review-confirmation-required`. Only an explicit, attributed agreement closes it: a missing, malformed, failed or unattributed reply, or silence in ordinary findings, leaves it pending. SHOULD and CONSIDER rejections need no confirmation.

A second consecutive explicit disagreement, or a second consecutive completed round past the cap without a valid attributed reply from an assigned source, opens `rejection:<review>:<finding>` and blocks review launches in that series; target or rationale edits do not resolve it. Escalate through the [Decision Frame](decision-frame.md#review-escalation) and keep the user decision in a resolved escalation record before retrying; resolution re-arms confirmation. Accepting the finding for repair removes the obligation.

Delivery and report completion require every applicable MUST rejection confirmed. Bound plan/design and current integration-base reviews keep their obligations across content edits and disabled phases. A duplicate ruling cannot close a pending original; a later target edit does not reopen a confirmed unchanged ruling; a new ruling that rejects the same finding needs fresh confirmation.

## Fix

Route each accepted in-scope fix to the cheapest actor that can do it. Plan and design fixes, and standalone review fixes, go to the orchestrator. In implementation integration, the orchestrator keeps only a fix that costs less inline than a launch. Every other one gets a fresh compact brief: `utility` for a small, mechanical or prose fix, `coding` for coupled logic (production statements, callers, settings or test assertions that must change together). A fix to a task that landed on the `utility` tier goes to `coding` at any size. Before editing, verify and record every source, test, fixture, helper and generated path the fix needs.

The orchestrator runs steps 1–3, 7 and 8; each fixer runs steps 4–6.

1. Rule every finding in the round before the first edit, so step 3 sees causes shared across findings.
2. An accepted ruling accepts the defect, cites its governing REQ, DEC, AD or code contract, checks a fix that adds or changes behaviour against the governing AD, and judges the proposed fix against the [fix bar](quality-bar.md#shared): `fix: proposed` when it meets it, else `fix: alternative: <reason>`.
3. Find a cause shared across finding groups; state one root cause per group. Resolve each group as one change, ordered by interfaces. Fix a defective predicate so every reachable failing state passes, not only the listed case, and update every print site of the changed fact.
4. Before changing text or code, check why it exists and who uses it. Narrow or remove before growing; a fix that grows its unit states why neither meets the requirement. Name the tests that pin the change and keep every rule they pin. For each field, function, rule or interface the fix changes, list its callers and test readers before the edit, and confirm they still hold before the next round.
5. Fix at the artifact's [document layer](spec-stage.md#readers-and-document-layers). Answer a request for design mechanism with a contract and route the tactics to the plan.
6. Before writing a claim about existing code or docs, confirm at source ([map checks](grounding.md#check-and-recover)); for a data claim, find which code writes or reads it. Write each verified fact the fix depends on into the artifact.
7. Rewrite a hot unit in `findings.json` `units`, or step back when the summary states `step-back due`, under the [step-back procedure](#step-back-procedure).
8. After each accepted plan or design fix batch, run a lightweight fix review before the next round or report; a batch that round `n+1` re-reviews needs none.
   - Record the edit and render the brief via `lint run --edit --fix-review-lite`; launch it on its `launchAs`. An edit inside the skip allowlist of `help brief fix-review-lite` needs no launch: after `lint run --edit`, `brief fix-review-lite --skip --reason <text>` records the skip. A code or sync review has no skip: it renders through `brief fix-review-lite` and launches.
   - Rule each claim as a finding ([Adjudicate](#adjudicate)), rate each confirmed claim with the [severity rubric](templates/review-severity.md) and name the requirement or contract that a refusal protects.
   - Repeat at most once per batch, only after an accepted MUST fix or a contract fix (a claim fix that changes a REQ, interface, ownership or task boundary), through the same call.
   - After claims settle, record one `note` per batch, repeat included: append the skeleton that call renders as rendered, and add each rejected claim with its source evidence as free text after `; `. To a code or sync note's `commits=` add only the commits that fix this pass's accepted claims. A fix other than a contract fix sets `hash` to the fixed artifact's `lint run` hash, because only the current hash clears the debt. Send the note with the next `review run --note`, or `ledger append` it before the report.

Whoever applied a code or integration fix re-reads the changed paths with the other consumers of each touched contract before the next round and resolves conflicts.

Adjacent work and optional findings outside approved scope need user opt-in, which in-scope acceptance supplies only for the selected bounded work; keep unselected findings as follow-ups. A failed fix or check stays open with logs and options.

### Writer and utility fixes

- **Assign:** in integration, start each fix set in a clean worktree at a recorded HEAD, one assignment at a time with no other agent there, each delta checked before the next, so it stays attributable. The brief names the accepted findings, step 3 root causes, outcome, absolute worktree, write paths, affected checks and [Git boundary](quality-bar.md#shared), and requires steps 4–6 and the re-read above; the assignee runs no toolkit action and makes no task worktree. Scope a cross-ownership fix whole from the task that owns the defective behaviour; settle unclear ownership from the plan and integration evidence before writes.
- **Recover:** for a lost handle, recover its launch from the retained reference or `.state/results/`; reuse its models, effort and options only when that route is established, else leave it open. Before relaunch, check HEAD and compare the retained delta with the assignment; the replacement gets in-scope partial edits. If inspection fails, keep the work and pause commit and relaunch.
- **Commit:** on the inline reply (`DONE`, `BLOCKED` or `NEEDS_CONTEXT`, changed paths, check results), check HEAD and the nonempty delta (staged, unstaged, untracked) against the assignment and evidence. Return an in-scope correction to a `coding` writer under the same brief; a failed `utility` correction goes to a fresh `coding` writer. Keep a failed delta for correction or decision. Commit with `worktree commit --review-fix` and its metadata (an `implement` batch commits once), then run the affected tests; a standalone code review reruns the checks instead, because no full run follows it.

## Rounds and convergence

After edits, choose continued coverage from changed paths, accepted fixes and disputed claims; never attribute newer bytes to an earlier review.

An accepted SHOULD or CONSIDER fix from any round needs no further full round once a fix-review-lite pass covers it; an accepted MUST fix needs a later reviewed round.

Every applied fix that no later round re-reviews gets a lite review and a recorded verification: plan and design fixes under [Fix](#fix) step 8; code fixes before `worktree deliver` in implementation, or before the report in a standalone code review, through `brief fix-review-lite <review-id>`, ruling its claims as in step 8. In implementation, each fix commit after the reviewed round, plain ones included, owes this until a lite note names it or a later full round reads it. Commit accepted review fixes with `worktree commit --review-fix` and that round's metadata, test them as **Commit** above states, then `ledger append` the skeleton `note`.

A sync merge (record `synced`) or sync repair needs no review round; the lite review (`help worktree deliver`) covers it.

The delivery review gate holds when the reviewed round (the latest finalized round with a `done` slot; confirmation-only rounds excluded, `help review run`) reviewed HEAD or every later first-parent commit is a recorded fix or sync commit that the `worktree deliver` late-fix rule covers, every MUST finding is settled, and no escalation is open. A confirmed rejection settles a finding; an accepted ruling settles it once a reviewed round on a changed head, begun after the ruling, did not re-report it and no fix for it followed that round's start.

Level policy selects roster and round caps at round 1; a later level change moves neither cap nor ceiling. An accepted MUST fix or a pending MUST rejection earns continuation past the saved cap up to the ceiling; an unruled MUST earns none; the `review run` `budget` reports the count. A `review-ceiling` refusal opens `ceiling:<review>:<ceiling>` and blocks new rounds until a user-quoted resolution records `re-author:`, `upgrade-review:`, `extend:`, `relax-split:`, `close:` or `defer:`; route it to [review escalation](decision-frame.md#review-escalation).

**Final round.** At the final completed round at or past the saved round-1 cap:

- Rule each SHOULD and CONSIDER finding by the same test and apply the accepted ones.
- Only a plan or design review may skip the later round of an accepted MUST fix, when the user resolves the ceiling with `close:` (un-re-reviewed).

Run generators (codegen, lockfiles) inside the review-fix commits before the last review round, so no generated commit follows it.

On a slot failure load [failed-slot coverage](review-coverage.md#failed-slot-coverage); when a round reports `repositoryChanges`, [repository changes](review-coverage.md#repository-changes-from-native-voices).

### Step-back procedure

Run this when the `review run` summary states `step-back due` or a finding recurs after an accepted fix. The orchestrator decides from round 2 without the user, except for `user`.

1. Find what this round's fix-induced findings, hot units and recurring MUST units have in common; repeated patches mean the defect sits above them, such as one fact stated in several places, an ungrounded mechanism, an unsatisfiable requirement or content at the wrong document layer.
2. Record one outcome as a `ruling` with subject `step-back:<review>:<round>` and a one-line `rationale`:
   - `patch`: continue patching; state the evidence that the cause is local or the review is converging. A repeated `patch` states what changed since the previous step-back. A unit rewritten in the previous round reads as hot again; a `patch` that names the rewrite is valid.
   - `rewrite`: rewrite the units the rationale names, whole. Derive each from its governing requirements and the accepted defects, not the patch history; cite its task, criterion, REQ, DEC, AD or interface IDs and search the artifact for them.
   - `re-author`: re-author the plan or design the same way.
   - `user`: decide through the [Decision Frame](decision-frame.md#review-escalation): relaxing or splitting a requirement, moving a plan up to a design, re-authoring code. Discarding integrated code stays a [user gate](decision-frame.md#user-gate-boundaries).
3. The next round reviews a rewritten unit or re-authored artifact under the existing admission rules. At a final round with no accepted MUST, no round follows: choose `patch` or `user`.
