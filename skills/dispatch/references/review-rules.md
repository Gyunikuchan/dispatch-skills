# Review rules

One round runs in order: rule every finding ([Adjudicate](#adjudicate)), [fix](#fix) what you accept, [check the fix](#check-the-fix), then decide on [another round](#rounds-and-convergence). Read the later sections only when the toolkit or a condition stated here names them.

Retain a full standalone report; inspect raw platform output when evidence is disputed.

## Adjudicate

Read `findings.md` and rule the whole round before the first edit so shared root causes surface. Rule `intent` and `spec` findings first against REQs and DECs because they can shift the baseline for every other finding.

- **Verify at source:** Check each claim and its reachability against current code and governing outcomes. Rule on the defect rather than the reviewer's diagnosis: reviewers lack full session context and often propose local patches, so a real defect still stands when its cause, locus, category, origin, rating, or suggested fix is wrong—correct those details in `rationale` with source evidence.
- **Calibrate severity:** Reviewers rarely invent defects but often overrate them. Test each rating against the [rubric](templates/review-severity.md#rubric) and adjust `impact`, `trigger`, or both up or down (`critical` included). Lowering severity sets priority only: gates read the higher of original and corrected severity, so lowering never skips a round.
- **Weigh harm against cost:** State the real harm (what fails, for whom, how often) in `rationale` and accept a finding when that harm exceeds what the fix adds in code, reading, AX, and DX under [Proportionality](quality-bar.md#shared) and the [grounding rules](templates/review-severity.md#grounding). Why: every fix creates new surface for the next round to probe, so patching an improbable case grows risk.
- **Record rulings:** Fill `rulings.json` and append it in one `ledger append` (`help ruling` for a changed rating or a revised ruling):
  - `accepted`: fix in this round's batch (`CONSIDER` included). When only part of a finding holds or earns its fix, accept the valid part and state in `fix` what is omitted and why alongside what you fix.
  - `rejected`: the defect is not real, or its harm does not exceed fix cost. A rejected `MUST` requires [confirmation](#rejections-and-confirmation).
  - `duplicate`: put the original finding ID first in `rationale` (parsed by the toolkit).
  - `deferred`: follow-up outside approved scope, or deferred by the user. A deferred `MUST` in code review blocks delivery.

Five rejection boundaries protect quality and prevent gaming:

- A standing artifact defect (such as unclear code or a missing test) needs no runtime event to cause harm because every future reader or change pays for it; never reject one as unlikely or merely because its fix adds code—name a cost that exceeds that harm.
- Never reject on cost a `standards` finding or one whose fix deletes or narrows code, states, or text.
- Never reject a real intent, correctness, or simplicity-floor defect as bloat. Attacker-controlled input at a trust boundary is reachable, so missing validation there—or a shortcut removing it—is a defect.
- Never accept a finding solely to avoid rejection confirmation.
- Reject a maintainability or performance finding against a writer-reported `Shortcut:` once you verify its limit and cite the report, unless expected load crosses that limit.

A settled DEC may answer an intent claim without the user—cite it in `rationale`. Escalate [user-gate](decision-frame.md#user-gate-boundaries) cases to the user and record changed intent through the [revision protocol](spec-stage.md#revision-protocol). Remove behavior named by an accepted unrequested-behavior `intent` finding, because keeping it changes intent.

Cite the prior ruling to reject a repeated settled claim without new evidence. A ruling that reverses an earlier accepted ruling or an approved plan criterion cites the governing spec or plan that resolves the conflict.

On a large round, a Utility research explorer (`brief explorer`, no output path) may read cited loci in one batch; verify every load-bearing claim at source and keep every ruling yours. For malformed, empty, truncated, or refused platform reports, follow [platform fallback](platforms.md).

## Fix

Route each accepted in-scope fix to the cheapest capable actor. Plan, design, and standalone review fixes stay with the orchestrator. In implementation integration, keep only fixes cheaper inline than a launch; assign the rest on a fresh compact brief (`utility` for small, mechanical, or prose fixes; `coding` for coupled logic where production code, callers, settings, or test assertions move together). One writer brief may batch multiple disjoint same-tier accepted fixes while keeping one writer at a time in the integration worktree for clean attribution and safety. A fix to a `utility`-tier task or a failed `utility` fix escalates to `coding` at any size. When assigning implementation fixes, follow [writer and utility fixes](review-fixes.md#writer-and-utility-fixes).

Settle three things before editing:

- **Cause:** State one root cause for each group of findings that share it and resolve the group as one change ordered by interfaces. Fix a defective predicate so every reachable failing state passes, not just the reported example.
- **Remedy:** Treat the reviewer's suggestion as one candidate. Judge it against the [fix bar](quality-bar.md#shared) and the governing REQ, DEC, AD, or code contract beside zero-mechanism remedies: delete or narrow the unit, refuse the case clearly, adjust the criterion within settled intent, or state a limit (only when the case fails visibly without wrong results).
- **Hot unit:** Rewrite a hot unit listed in `findings.json` `units`. When `review run` reports `step-back due` or a finding recurs after an accepted fix, follow [step-back procedure](review-fixes.md#step-back-procedure).

Whoever edits runs these **edit checks** (including revisions to a reviewed plan or design not caused by a finding, such as user requests, because they break consumers the same way):

- **Purpose:** Verify why the code or text exists before changing it; prefer narrowing or deleting over growing, and justify any growth.
- **Consumers:** Before editing, list callers, test readers, duplicate statements of any changed rule/fact (by meaning, not just wording), and required paths; keep test-pinned rules intact, then reread changed paths with consumers to confirm alignment before the next round.
- **Layer:** Fix at the artifact's [document layer](spec-stage.md#readers-and-document-layers)—answer a design-mechanism request with a contract and route tactics to the plan.
- **Claims:** Confirm claims about existing code, docs, or data producers/consumers at source ([map checks](grounding.md#check-and-recover)) and record each load-bearing fact in the artifact.

Work outside approved scope needs user opt-in (in-scope acceptance authorizes only the chosen bounded work; keep the rest as follow-ups). Leave a failed fix or check open with its logs and options.

### Check the fix

Every fix that no later full round reads gets one lite review and a recorded verification before delivery or the report. A plan or design batch that the next round re-reviews needs none.

- **Launch:** For a plan or design, `lint run --edit --fix-review-lite` records the edit and renders the brief; for code or a sync, use `brief fix-review-lite`. Launch it on its `launchAs`. A plan or design edit inside the skip allowlist records a skip instead: `help brief fix-review-lite` gives that allowlist, and covers a refused note.
- **Claims:** Rule each claim as a finding ([Adjudicate](#adjudicate)), rate each confirmed one, and name the requirement or contract that a refusal protects.
- **Repeat:** At most once per batch, only after an accepted `MUST` fix or a contract fix (a claim fix that changes a REQ, interface, ownership, or task boundary).
- **Note:** Once claims settle, append the returned skeleton as `data.text` of a `note` under its `noteKey`, or send it with the next `review run --note`; after `; `, add each rejected claim with its source evidence. After a claim fix that needs no repeat, set `hash` to the fixed artifact's `lint run` hash, or add to `commits=` only the commits that fix this pass's claims, because the note clears only what it names.

## Rounds and convergence

Choose continued coverage from changed paths, accepted fixes, and disputed claims; never attribute newer bytes to an earlier review.

- **Another round:** An accepted `MUST` fix needs a later reviewed round on the changed target that does not report the defect again. Commit every `MUST` fix before that round starts, because a later fix for the finding needs one more round. An accepted `SHOULD` or `CONSIDER` fix needs only its [lite review](#check-the-fix), in the final round too.
- **Past the cap:** Round 1 fixes the roster, cap, and ceiling; a later level change moves neither limit. Only an accepted `MUST` fix or a pending `MUST` rejection requires a round past the cap, up to the ceiling; with neither, the review ends. `review run` then still runs a round with a warning: the full roster reviews the whole target. Start it only when the user asks, because nothing requires its cost. On `review-ceiling`, the user decides through [review escalation](decision-frame.md#review-escalation); only a plan or design review may skip the later round of an accepted `MUST` fix, by the user's `close:`.
- **Generated files:** Run generators (codegen, lockfiles) inside the review-fix commits before the last round, so that no generated commit follows it.
- **Failed slot or changed checkout:** On a slot failure, load [failed-slot coverage](review-coverage.md#failed-slot-coverage). When a round reports `repositoryChanges`, load [repository changes](review-coverage.md#repository-changes-from-native-voices).

## Rejections and confirmation

A rejected `MUST` stays pending until each reviewer slot that reported it, or its fallback, explicitly agrees in a later round; the toolkit assigns the slots, counts the replies, and blocks delivery and report completion meanwhile. `SHOULD` and `CONSIDER` rejections need no confirmation.

A second consecutive disagreement, or a second consecutive round past the cap without a valid reply, opens `rejection:<review>:<finding>` and blocks further rounds. Escalate through the [Decision Frame](decision-frame.md#review-escalation) and record the user's decision in a resolved escalation before you retry. Accepting the finding for repair also ends the obligation.
