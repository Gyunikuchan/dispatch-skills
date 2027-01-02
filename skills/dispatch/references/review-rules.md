# Review rules

A round runs in order: [adjudicate](#adjudicate), [fix](#fix) accepted findings, then [check the fix](#check-the-fix) via lite review or [another round](#rounds-and-convergence). Retain a standalone report; inspect raw platform output when evidence is disputed.

## Adjudicate

Rule every finding in `findings.md` before the first edit so shared root causes surface. Rule `intent` and `spec` findings first, since they can shift the baseline.

- **Verify at source:** Check each claim and its reachability against current code and governing outcomes. Reviewers lack session context and often suggest local patches, so rule on the defect, not the diagnosis; correct wrong causes, loci, categories, origins, ratings, or fixes in `rationale` with source evidence.
- **Calibrate severity:** Test each rating against the [rubric](templates/review-severity.md#rubric) and adjust `impact` and `trigger` (`critical` included). Gates read the higher of original and corrected severity, so lowering sets priority without skipping a round.
- **Weigh harm against cost:** State the real harm (what fails, for whom, how often) in `rationale`. Accept when it exceeds the fix's code, reading, AX, and DX cost under [Proportionality](quality-bar.md#shared) and [grounding](templates/review-severity.md#grounding).
- **Record rulings:** Append `rulings.json` in one `ledger append` (`help ruling` to revise a ruling or rating):
  - `accepted`: fix in this batch (`CONSIDER` included). For partial fixes, state in `fix` what you fix and omit, and why.
  - `rejected`: unreal defect, or harm below fix cost. A rejected `MUST` needs [confirmation](#rejections-and-confirmation).
  - `duplicate`: start `rationale` with the original finding ID (the toolkit parses it).
  - `deferred`: out-of-scope follow-up or user deferral. A deferred `MUST` in code review blocks delivery.

Reject only on source evidence or a cost above the harm, because convenience hides real defects:

- Keep standing artifact defects (e.g. unclear or untested code) unless a named cost outweighs the tax on every future reader and change, since they fire with no runtime event.
- Never reject on cost a real `standards` finding, or one whose fix deletes or narrows code, states, or text; their cost is negative or bounded.
- Accept real intent, correctness, and simplicity-floor defects (including trust-boundary validation of attacker-controlled input), because skipping them breaks safety or the ask.
- Judge each finding on its merits rather than confirmation friction; a disputed `MUST` earns its confirmation round.
- Reject a maintainability or performance finding against a writer-reported `Shortcut:` once you verify its limit and cite the report, unless expected load crosses it.

In `rationale`, cite the settled DEC answering an intent claim, or the prior ruling for a repeated claim with no new evidence. When reversing an accepted ruling or approved plan criterion, cite the governing spec or plan that resolves the conflict. Escalate [user-gate](decision-frame.md#user-gate-boundaries) cases and unweighed evidence against a REQ or DEC; record intent changes via the [revision protocol](spec-stage.md#revision-protocol).

The user decides any unasked change (whatever its rating) unless their words, a REQ, or a DEC settle it, because agents favor their own edits. Hold it in a blocking `escalation` and record the answer as a DEC.

For malformed, empty, truncated, or refused platform reports, follow [platform fallback](platforms.md#shared-platform-controls).

## Fix

Route each accepted in-scope fix to the cheapest capable actor. Plan, design, and standalone review fixes stay with the orchestrator. In implementation integration, [Routing](../SKILL.md#routing) decides which fixes you keep; otherwise launch a writer on a compact brief (`utility` for small, mechanical, or prose fixes; `coding` for coupled logic). A fix to a `utility` task or a failed `utility` fix escalates to `coding` at any size, since the same tier repeats its miss. Follow [writer and utility fixes](review-fixes.md#writer-and-utility-fixes).

Before editing, settle:

- **Cause:** State one root cause per related group and resolve it as one change ordered by interfaces. Fix defective predicates for every reachable failing state, not just the reported case.
- **Remedy:** Weigh the reviewer's suggestion as one candidate under the [fix bar](quality-bar.md#shared) alongside zero-mechanism remedies: delete or narrow, refuse clearly, adjust the criterion within settled intent, or state a limit (only when failures stay visible without wrong results).
- **Hot unit:** A hot unit in `findings.json` `units`, a `step-back due` from `review run`, or a recurring finding triggers the [step-back procedure](review-fixes.md#step-back-procedure); `patch` remains a valid outcome.

Run these **edit checks** proportional to reach before the next round, because edits can break consumers:

- **Purpose:** Confirm why the code or text exists before changing it; prefer narrowing or deleting and justify any growth.
- **Consumers:** List callers, test readers, semantic duplicates of changed rules/facts, and required paths before editing; preserve test-pinned rules and reread changed paths against that list.
- **Layer:** Fix at the artifact's [document layer](spec-stage.md#readers-and-document-layers): answer design-mechanism asks with a contract and route tactics to the plan.
- **Claims:** Verify existing code, doc, or data claims at source ([map checks](grounding.md#check-and-recover)) and record load-bearing facts.

Out-of-scope work needs user opt-in (keep the rest as follow-ups). Leave a failed fix or check open with its logs and options.

### Check the fix

Every accepted fix needs a second reader before delivery or the report: a later full round that reads it, else one lite review and recorded verification. A lite review never replaces a [required round](#rounds-and-convergence).

- **Launch:** For a plan or design, `lint run --edit --fix-review-lite` records the edit and renders the brief; for code or a sync, run `brief fix-review-lite` and launch on its `launchAs`. Plan/design edits in the skip allowlist record a skip instead (`help brief fix-review-lite`).
- **Rule:** Rule each claim under [Adjudicate](#adjudicate), rate confirmed ones, and name the requirement or contract a refusal protects. Record accepted claims in the fix's edit rationale or commit reason. Repeat lite review at most once per batch, only after an accepted `MUST` fix or a contract fix (REQ, interface, ownership, or task boundary).
- **Record:** Append the returned skeleton as `data.text` of a `note` under its `noteKey`, or pass it to the next `review run --note`; after `; `, list each rejected claim with source evidence. After a claim fix needing no repeat, set `hash` to the fixed artifact's `lint run` hash, or add to `commits=` only commits fixing this pass's claims, since the note clears only what it names.

## Rounds and convergence

A review vouches only for the bytes it read.

- **Required round:** An accepted `MUST` fix needs a later round that does not re-report it, and a pending `MUST` rejection needs [its round](#rejections-and-confirmation); both run past the cap up to the ceiling. Stage every fix where that round reads it: commit code fixes (ending `<a>..<b>` there), record plan/design fixes with `lint run --edit`, and leave `worktree` fixes uncommitted.
- **Chosen round:** Other fixes default to [lite review](#check-the-fix). Below the cap, choose a round instead when a missed fix defect would cost more than the round (e.g. a shared contract change); lite review checks fixes against findings, while a round reads afresh. Notify the user in one line why, without asking.
- **Cap and ceiling:** Round 1 fixes roster, cap, and ceiling; later level changes move no limit. Past the cap, start an unrequired warned full-roster round only when the user or [follow-up guide](follow-up.md) asks. On `review-ceiling`, escalate via [review escalation](review-coverage.md#review-escalation). Only plan/design reviews may skip a `MUST`-fix round on the user's own words; do not offer that before the ceiling.
- **Generated files:** Run generators inside review-fix commits before the last round, so no generated commit trails it.
- **Failed slot or changed checkout:** A plan/design slot failing at the cap needs no extra round (the approval [Decision Frame](decision-frame.md) shows reduced coverage). For a failed `code-integration` slot, load [failed-slot coverage](review-coverage.md#failed-slot-coverage). For `repositoryChanges`, load [repository changes](review-coverage.md#repository-changes-from-native-voices).

## Rejections and confirmation

A rejected `MUST` stays pending until each reporting slot (or its fallback) agrees in a later round; the toolkit assigns slots, counts replies, and blocks delivery and completion meanwhile.

A second consecutive disagreement, or a second consecutive round past the cap without a valid reply, opens `rejection:<review>:<finding>` and blocks further rounds. Escalate via [Decision Frame](review-coverage.md#review-escalation) and record the user's decision before retrying. Accepting the repair also closes the obligation.
