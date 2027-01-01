# Review rules

One round runs in order: rule every finding ([Adjudicate](#adjudicate)), [fix](#fix) what you accept, then [check the fix](#check-the-fix), by a lite review or [another round](#rounds-and-convergence). Retain a full standalone report; inspect raw platform output when evidence is disputed.

## Adjudicate

Rule the whole round from `findings.md` before the first edit, so shared root causes surface. First rule `intent` and `spec` findings against REQs and DECs, as they can shift the baseline for the rest.

- **Verify at source:** Check each claim and its reachability against current code and governing outcomes. An explorer may quote the source for and against each claim: rule on its quotes, but open the source yourself for each `MUST`, each rejection and each unclear item, where missed context costs most. Reviewers lack session context and often propose local patches, so rule on the defect, not the diagnosis: a real defect stands even when its cause, locus, category, origin, rating, or suggested fix is wrong. Correct those in `rationale` with source evidence.
- **Calibrate severity:** Reviewers rarely invent defects but often overrate them. Test each rating against the [rubric](templates/review-severity.md#rubric) and adjust `impact` and `trigger` up or down (`critical` included). Gates read the higher of original and corrected severity, so lowering one sets priority and never skips a round.
- **Weigh harm against cost:** Each fix gives the next round more to probe. State the real harm (what fails, for whom, how often) in `rationale`, and accept when it exceeds what the fix adds in code, reading, AX, and DX under [Proportionality](quality-bar.md#shared) and the [grounding rules](templates/review-severity.md#grounding).
- **Record rulings:** Fill `rulings.json` and append it in one `ledger append` (`help ruling` for a changed rating or a revised ruling):
  - `accepted`: fix in this round's batch (`CONSIDER` included). When only part holds or earns its fix, accept that part and state in `fix` what you fix and omit, and why.
  - `rejected`: the defect is not real, or its harm does not exceed fix cost. A rejected `MUST` requires [confirmation](#rejections-and-confirmation).
  - `duplicate`: put the original finding ID first in `rationale` (the toolkit parses it).
  - `deferred`: follow-up outside approved scope, or deferred by the user. A deferred `MUST` in code review blocks delivery.

A rejection rests on evidence or a greater cost, never on convenience:

- A standing artifact defect (e.g. unclear or untested code) harms every future reader or change with no runtime event, so never reject one as unlikely or just because its fix adds code; name a cost above that harm.
- Never reject on cost a `standards` finding, or one whose fix deletes or narrows code, states, or text.
- Never reject as bloat a real intent, correctness, or simplicity-floor defect, missing or removed trust-boundary validation of attacker-controlled input included.
- Never accept a finding only to avoid rejection confirmation.
- Reject a maintainability or performance finding against a writer-reported `Shortcut:` once you verify its limit and cite the report, unless expected load crosses it.

Cite in `rationale` the settled DEC that answers an intent claim, or the prior ruling against a repeated claim with no new evidence. A ruling that reverses an accepted ruling or an approved plan criterion cites the governing spec or plan that resolves the conflict. Escalate to the user [user-gate](decision-frame.md#user-gate-boundaries) cases and verified, unweighed evidence that a REQ or DEC is needless, and record changed intent through the [revision protocol](spec-stage.md#revision-protocol).

The user decides whether to keep or undo an unasked change, whatever its rating, unless their words, a REQ or a DEC settle it, because an agent finds its own change sensible. Hold the question in an `escalation`, which blocks delivery, and record the answer as a DEC.

For malformed, empty, truncated, or refused platform reports, follow [platform fallback](platforms.md#shared-platform-controls).

## Fix

Route each accepted in-scope fix to the cheapest capable actor. Plan, design, and standalone review fixes stay with the orchestrator. In implementation integration, the five-turn measure of [Routing](../SKILL.md#routing) says which fixes you keep. A writer takes each other one on a fresh compact brief: `utility` for small, mechanical, or prose fixes; `coding` for coupled logic where production code, callers, settings, or test assertions move together. A fix to a `utility`-tier task or a failed `utility` fix escalates to `coding` at any size, because the same tier tends to repeat its miss. Assign under [writer and utility fixes](review-fixes.md#writer-and-utility-fixes).

Before editing, settle:

- **Cause:** State one root cause for each group of findings that share it, and resolve the group as one change ordered by interfaces. Fix a defective predicate so every reachable failing state passes, not just the reported example.
- **Remedy:** Treat the reviewer's suggestion as one candidate. Judge it against the [fix bar](quality-bar.md#shared) and the governing REQ, DEC, AD, or code contract, beside remedies that add no mechanism: delete or narrow the unit, refuse the case clearly, adjust the criterion within settled intent, or state a limit (only when the case fails visibly without wrong results).
- **Hot unit:** A hot unit in `findings.json` `units`, a `step-back due` from `review run`, or a finding that recurs after an accepted fix calls for the [step-back procedure](review-fixes.md#step-back-procedure); its outcome may be `patch`.

An edit can break what reads the text, so whoever edits runs these **edit checks**, as deep as the edit reaches, and always checks the consumers.

- **Purpose:** Verify why the code or text exists before changing it; prefer narrowing or deleting over growing, and justify any growth.
- **Consumers:** Before editing, list callers, test readers, duplicate statements of any changed rule or fact (by meaning, not just wording), and required paths. Keep test-pinned rules intact, then reread the changed paths against this list before the next round.
- **Layer:** Fix at the artifact's [document layer](spec-stage.md#readers-and-document-layers): answer a design-mechanism request with a contract and route tactics to the plan.
- **Claims:** Confirm claims about existing code, docs, or data producers and consumers at source ([map checks](grounding.md#check-and-recover)) and record each load-bearing fact in the artifact.

Work outside approved scope needs user opt-in (in-scope acceptance authorizes only the chosen bounded work; keep the rest as follow-ups). Leave a failed fix or check open with its logs and options.

### Check the fix

Each accepted fix gets a second reader before delivery or the report, as no one has reviewed it: a later full round that reads it, else one lite review and a recorded verification. A lite review never replaces a [required round](#rounds-and-convergence).

- **Launch:** For a plan or design, `lint run --edit --fix-review-lite` records the edit and renders the brief; for code or a sync, use `brief fix-review-lite`. Launch it on its `launchAs`. A plan or design edit inside the skip allowlist records a skip instead (allowlist and refused notes: `help brief fix-review-lite`).
- **Rule:** Rule each claim as a finding ([Adjudicate](#adjudicate)), rate each confirmed one, and name the requirement or contract that a refusal protects. Record an accepted claim in its fix's own edit rationale or commit reason. Repeat the lite review at most once per batch, only after an accepted `MUST` fix or a contract fix (a claim fix that changes a REQ, interface, ownership, or task boundary).
- **Record:** Once claims settle, append the returned skeleton as `data.text` of a `note` under its `noteKey`, or send it with the next `review run --note`; after `; `, add each rejected claim with its source evidence. After a claim fix that needs no repeat, set `hash` to the fixed artifact's `lint run` hash, or add to `commits=` only the commits that fix this pass's claims, because the note clears only what it names.

## Rounds and convergence

A review vouches only for the bytes it read, so never attribute newer bytes to an earlier one.

- **Required round:** An accepted `MUST` fix needs a later reviewed round on the changed target that does not report the defect again, and a pending `MUST` rejection needs [its round](#rejections-and-confirmation); both go past the cap, up to the ceiling. Before any round starts, put every fix where it will read it, as a `MUST` fix that it misses needs one more: commit it for a code target, ending an `<a>..<b>` range at that commit; record a plan or design fix with `lint run --edit`; leave a `worktree` fix uncommitted, as that target includes it.
- **Chosen round:** Any other fix gets its [lite review](#check-the-fix) by default. Below the cap, run a round instead when a defect in the fixes could get past one light reader and would cost more than the round, as a lite review only checks fixes against findings and a round reads the changed work afresh. Judge the risk of the fixes together (say, a changed contract that others rely on), not their ratings. Tell the user so and why in one line, without asking.
- **Cap and ceiling:** Round 1 fixes roster, cap and ceiling; later level changes move no limit. The cap bounds the rounds you choose, as more assurance is the user's cost: past it, start one that nothing requires (a warned full-roster round) only when the user or the [follow-up guide](follow-up.md) asks. On `review-ceiling`, the user decides through [review escalation](review-coverage.md#review-escalation), which also records an earlier skip. Only a plan or design review may skip the round of an accepted `MUST` fix, on the user's own words; do not offer that before the ceiling.
- **Generated files:** Run generators (codegen, lockfiles) inside review-fix commits before the last round, so no generated commit follows it.
- **Failed slot or changed checkout:** A plan or design slot that fails at the cap needs no extra round: the user decides on the reduced coverage that the approval [Decision Frame](decision-frame.md) shows. On a failed `code-integration` slot, load [failed-slot coverage](review-coverage.md#failed-slot-coverage). When a round reports `repositoryChanges`, load [repository changes](review-coverage.md#repository-changes-from-native-voices).

## Rejections and confirmation

A rejected `MUST` stays pending until each reviewer slot that reported it, or its fallback, explicitly agrees in a later round; the toolkit assigns the slots, counts the replies, and blocks delivery and report completion meanwhile.

A second consecutive disagreement, or a second consecutive round past the cap without a valid reply, opens `rejection:<review>:<finding>` and blocks further rounds. Escalate through the [Decision Frame](review-coverage.md#review-escalation) and record the user's decision in a resolved escalation before you retry. Accepting the finding for repair also ends the obligation.
