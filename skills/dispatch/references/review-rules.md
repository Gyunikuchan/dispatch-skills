# Review rules

One round runs in order: rule every finding ([Adjudicate](#adjudicate)), [fix](#fix) what you accept, [check the fix](#check-the-fix), then decide on [another round](#rounds-and-convergence). Read the later sections only when the toolkit or a condition stated here names them.

Retain a full standalone report; inspect raw platform output when evidence is disputed.

## Adjudicate

Read `findings.md` and rule the whole round before the first edit, so that causes shared across findings show. Rule `intent` and `spec` findings first, against REQs and DECs, because they can change what the others are judged against.

1. **Verify.** Check the claim and its reachability yourself, at current source and against governing outcomes. Rule on the defect, not on the reviewer's diagnosis: reviewers misread code and propose local patches, while you hold the governing context. A defect stays real when its cause, locus, category, origin, rating or fix is wrong; correct that detail in `rationale` with source evidence.
2. **Rate.** Reviewers seldom invent a defect but often overrate one, so test each rating against the [rubric](templates/review-severity.md#rubric) and correct `impact`, `trigger` or both, up or down, `critical` included. A lowered rating sets priority only: the gates read the higher of the original and corrected severity, so it saves no round.
3. **Weigh.** Start the `rationale` of an accepted, rejected or deferred finding with the harm: what goes wrong, for whom and how often. Accept a finding when that harm exceeds what the fix adds in code, reading, AX (agent experience) and DX (developer experience), under [Proportionality](quality-bar.md#shared) and the [grounding rules](templates/review-severity.md#grounding). Why: each accepted fix is new surface for the next round to probe, so a fix for an improbable case grows the problem.
4. **Rule.** Fill `rulings.json` and append it in one `ledger append` (`help ruling`):
   - `accepted`: fix it in this round's batch, a `CONSIDER` finding included. When only part of a finding holds or is worth its fix, it is still `accepted` and still fixed: fix that part, and state in `fix` what you leave out and why, then what you fix.
   - `rejected`: the defect is not real, or its harm does not exceed the cost of its fix. A rejected `MUST` needs [confirmation](#rejections-and-confirmation).
   - `duplicate`: put the id of the original finding first in `rationale`.
   - `deferred`: a follow-up outside approved scope, or one that the user chose to defer. A deferred `MUST` of a code review blocks delivery.

Limits on a rejection:

- A defect that stands in the artifact, such as unclear code or a missing test, needs no event to do harm: each later reader or change pays for it. Never reject one as unlikely or only because its fix adds code; name the cost that exceeds that harm.
- Never reject on cost a `standards` finding, or one whose fix deletes or narrows code, states or text.
- Never reject a real intent, correctness or simplicity-floor defect as bloat. Attacker-controlled input at a trust boundary is reachable, so missing validation there, or a shortcut that removes it, is a defect.
- Never accept a finding only to avoid the confirmation of a rejection.
- Reject a maintainability or performance finding against a writer-reported `Shortcut:` once you verified its limit and cite the report, unless the expected load crosses that limit.

A settled DEC may answer an intent claim without the user: cite it in the rationale. Cases that the [user gate](decision-frame.md#user-gate-boundaries) lists go to the user; record changed intent through the [revision protocol](spec-stage.md#revision-protocol). Remove the behaviour that an accepted unrequested-behaviour `intent` finding names, because keeping it is changed intent.

To reject a repeated settled claim without new evidence, cite the prior ruling. A ruling that reverses an earlier accepted ruling or an approved plan criterion cites the governing spec or plan, where the conflict resolves.

On a large round, a Utility research explorer (`brief explorer`, no output path) may read the cited loci in one batch; verify each load-bearing claim at source and keep every ruling yours. Malformed, empty, truncated or refused platform reports use [platform fallback](platforms.md).

## Fix

Route each accepted in-scope fix to the cheapest actor that can do it. Plan and design fixes, and standalone review fixes, go to the orchestrator. In implementation integration, the orchestrator keeps only a fix that costs less inline than a launch; every other one gets a fresh compact brief under [writer and utility fixes](#writer-and-utility-fixes): `utility` for a small, mechanical or prose fix, `coding` for coupled logic (production statements, callers, settings or test assertions that must change together). A fix to a task that landed on the `utility` tier, or a `utility` fix that failed, goes to `coding` at any size.

The orchestrator settles for each fix:

- **Cause:** state one root cause for each group of findings that share it, and resolve the group as one change, ordered by interfaces. Fix a defective predicate so that every reachable failing state passes, not only the listed case.
- **Remedy:** the reviewer's fix is one candidate. Judge it against the [fix bar](quality-bar.md#shared) and the governing REQ, DEC, AD or code contract, which the ruling cites, beside remedies that add no mechanism: delete or narrow the unit, refuse the case with a clear message, correct the criterion within settled intent, or state the limit. State a limit only when the case fails visibly and gives no wrong result.
- **Hot unit:** rewrite a hot unit in `findings.json` `units`, or [step back](#step-back-procedure) when the `review run` summary states `step-back due` or a finding recurs after an accepted fix.

Whoever makes the edit does the **edit checks**. They also cover each revision of a reviewed plan or design that no finding caused, a user-requested one included, because such an edit breaks consumers in the same way:

- **Purpose:** find out why the text or code exists before you change it. Narrow or remove before growing; a change that grows its unit states why neither meets the requirement.
- **Consumers:** before the edit, list the callers and test readers of each field, function, rule or interface that changes, every other statement of a changed rule or fact, found by meaning and not only by the same words, and every path that the edit needs. Keep each rule that a listed test pins. After the edit, reread the changed paths with those consumers, confirm that they hold and resolve conflicts before the next round.
- **Layer:** fix at the artifact's [document layer](spec-stage.md#readers-and-document-layers). Answer a request for design mechanism with a contract and route the tactics to the plan.
- **Claims:** confirm a claim about existing code or docs at source before you write it ([map checks](grounding.md#check-and-recover)); for a data claim, find which code writes or reads it. Write each verified fact that the fix depends on into the artifact.

Work outside approved scope needs user opt-in, which in-scope acceptance gives only for the selected bounded work; keep the rest as follow-ups. A failed fix or check stays open with its logs and options.

### Check the fix

Every fix that no later full round reads gets one lite review and a recorded verification before delivery or the report. A plan or design batch that the next round re-reviews needs none.

- **Launch:** for a plan or design, `lint run --edit --fix-review-lite` records the edit and renders the brief; for code or a sync, use `brief fix-review-lite`. Launch it on its `launchAs`. A plan or design edit inside the skip allowlist (`help brief fix-review-lite`) records a skip instead.
- **Claims:** rule each claim as a finding ([Adjudicate](#adjudicate)), rate each confirmed one and name the requirement or contract that a refusal protects.
- **Repeat:** at most once per batch, only after an accepted `MUST` fix or a contract fix (a claim fix that changes a REQ, interface, ownership or task boundary).
- **Note:** once claims settle, append the returned skeleton, or send it with the next `review run --note`; after `; `, add each rejected claim with its source evidence. After a claim fix that needs no repeat, set `hash` to the fixed artifact's `lint run` hash, or add to `commits=` only the commits that fix this pass's claims, because the note clears only what it names.

### Writer and utility fixes

- **Assign:** start each fix set in a clean integration worktree at a recorded HEAD, one assignment at a time with no other agent there, and check each delta before the next, so that it stays attributable. The brief names the accepted findings, root causes, outcome, absolute worktree, write paths, affected checks and [Git boundary](quality-bar.md#shared), and copies the [edit checks](#fix). The assignee runs no toolkit action and makes no task worktree. Scope a cross-ownership fix whole from the task that owns the defective behaviour; settle unclear ownership from the plan and integration evidence before writes.
- **Recover:** for a lost handle, recover its launch from the retained reference or `.state/results/`; reuse its models, effort and options only when that route is established, else leave it open. Before relaunch, check HEAD and compare the retained delta with the assignment; the replacement gets in-scope partial edits. If inspection fails, keep the work and pause commit and relaunch.
- **Commit:** on the inline reply (`DONE`, `BLOCKED` or `NEEDS_CONTEXT`, changed paths, check results), check HEAD and the nonempty delta (staged, unstaged, untracked) against the assignment and evidence. Return an in-scope correction to a `coding` writer under the same brief, and keep a failed delta for correction or decision. In the integration checkout, commit with `worktree commit --review-fix` and its metadata (an `implement` batch commits once), then run the affected tests; a standalone code review reruns the checks instead, because no full run follows it.

## Rounds and convergence

Choose continued coverage from changed paths, accepted fixes and disputed claims; never attribute newer bytes to an earlier review.

- **Another round:** an accepted `MUST` fix needs a later reviewed round on the changed target that does not report the defect again. Commit every `MUST` fix before that round starts, because a later fix for the finding needs one more round. An accepted `SHOULD` or `CONSIDER` fix needs only its [lite review](#check-the-fix), in the final round too.
- **Past the cap:** round 1 fixes the roster, cap and ceiling; a later level change moves neither limit. Only an accepted `MUST` fix or a pending `MUST` rejection requires a round past the cap, up to the ceiling; with neither, the review ends. `review run` then still runs a round with a warning: the full roster reviews the whole target. Start it only when the user asks, because nothing requires its cost. On `review-ceiling`, the user decides through [review escalation](decision-frame.md#review-escalation); only a plan or design review may skip the later round of an accepted `MUST` fix, by the user's `close:`.
- **Generated files:** run generators (codegen, lockfiles) inside the review-fix commits before the last round, so that no generated commit follows it.
- **Failed slot or changed checkout:** on a slot failure load [failed-slot coverage](review-coverage.md#failed-slot-coverage); when a round reports `repositoryChanges`, load [repository changes](review-coverage.md#repository-changes-from-native-voices).

## Rejections and confirmation

A rejected `MUST` stays pending until each reviewer slot that reported it, or its fallback, explicitly agrees in a later round; the toolkit assigns the slots, counts the replies and blocks delivery and report completion meanwhile. `SHOULD` and `CONSIDER` rejections need no confirmation.

A second consecutive disagreement, or a second consecutive round past the cap without a valid reply, opens `rejection:<review>:<finding>` and blocks further rounds. Escalate through the [Decision Frame](decision-frame.md#review-escalation) and record the user's decision in a resolved escalation before you retry. Accepting the finding for repair also ends the obligation.

## Step-back procedure

The orchestrator decides from round 2 without the user, except for `user`.

1. Find what this round's fix-induced findings, hot units and recurring `MUST` units have in common; repeated patches mean that the defect sits above them, such as one fact stated in several places, an ungrounded mechanism, an unsatisfiable requirement or content at the wrong document layer.
2. Record one outcome as a `ruling` with subject `step-back:<review>:<round>` and a one-line `rationale`:
   - `patch`: continue patching; state the evidence that the cause is local or the review is converging. A repeated `patch` states what changed since the previous step-back. A unit rewritten in the previous round reads as hot again; a `patch` that names the rewrite is valid.
   - `rewrite`: rewrite the units that the rationale names, whole. Derive each from its governing requirements and the accepted defects, not from the patch history; cite its task, criterion, REQ, DEC, AD or interface IDs and search the artifact for them.
   - `re-author`: re-author the plan or design in the same way.
   - `user`: decide through the [Decision Frame](decision-frame.md#review-escalation): relaxing or splitting a requirement, moving a plan up to a design, re-authoring code. Discarding integrated code stays a [user gate](decision-frame.md#user-gate-boundaries).
3. The next round reviews a rewritten unit or re-authored artifact under the existing admission rules. At a final round with no accepted `MUST`, no round is required: choose `patch` or `user`.
