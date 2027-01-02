# Review coverage

### Failed-slot coverage

Applies to `code-integration` only; the toolkit derives coverage read-only from saved rounds and user records.

- **Open:** a logical slot that fails in any round (including when every slot failed and no findings file exists). A later failure reopens a closed slot.
- **Closed:** the slot, its reserve, or its native substitute completes a whole-target round (`Full review` or `(coverage)`). Changed-path completions and rounds omitting the slot do not close it.
- **Rerun:** a slot that failed again at whole-target scope has a rerun; a passing attempt closes it instead.

| Decision | Condition | Delivery |
| --- | --- | --- |
| `none` | No open slot, no incomplete round | Continues |
| `rerun` | Open slot has no rerun, or round incomplete | Refuses |
| `majority` | Every open slot has a rerun; over half of target slots completed | Continues; walkthrough shows reduced coverage |
| `user` | Every open slot has a rerun; half or fewer completed | Refuses until the user decides |

**Rounds.** At `rerun`, run `review run` again at whole-target scope and follow [review rules](review-rules.md). At `user` or `coverage-decision`, pause until the user decides. Delivery refuses `coverage-required` when coverage state cannot be read; the message names the file.

**User decisions.** Present both options via [review escalation](#review-escalation): accept reduced coverage, or grant one more coverage round. Past the ceiling no coverage round runs, so `rerun`/`user` settles only by `accept:`. Record a resolved `coverage:<review>:<key>` escalation with the user's quote (the ledger refuses any other author). `accept: <slot>[, <slot>]*` covers failures recorded before it; later failures reopen the slot. `grant: <reason>` holds until one coverage round consumes it.

### Repository changes from native voices

Native voices share the checkout, so `review run` reports `repositoryChanges` and `status show` lists open reports.

Inspect each changed path and check affected findings against current code: clean results are unproven for changed paths in scope. Record an explanation (or unavailable check) in a `note` keyed `repository-changes:<review>:<round>:<reportSeq>` to continue. To rerun affected voices, record `repository-rerun:<review>:<round>:<reportSeq>` (by user with a quote), then run `review run`. Unexplained changes pause delivery or approval with a [Decision Frame](decision-frame.md).

## Review escalation

Present each case as a [Decision Frame](decision-frame.md).

For recurring findings, show each prior accepted fix, why it failed at source, inspected feasibility, and uncertainty; recommend keeping, relaxing, or splitting with alternatives.

For step-back `user`, present the [step-back](review-fixes.md#step-back-procedure) shared cause, why `patch`, `rewrite`, and `re-author` leave it standing, and one recommended option.

For `rejection:<review>:<finding>` ([confirmation](review-rules.md#rejections-and-confirmation)), recommend one: accept the repair, keep the rejection with evidence, or accept the valid part and state what is omitted.

For `review-ceiling` ([rounds](review-rules.md#rounds-and-convergence)), recommend one option from evidence. The first four grant 2 more rounds; `close:` and `defer:` grant none and apply only to plan and design reviews:

- `re-author:` Re-author under a different approach.
- `upgrade-review:` Raise level, model, or effort.
- `extend:` Keep level, model, and effort (fits a converging review with fewer new MUST findings and none recurring).
- `relax-split:` Relax or split the failing requirement.
- `close:` Close at the current round, applying accepted MUST fixes and noting fixes outside the reviewed baseline as un-re-reviewed.
- `defer:` Defer remaining accepted MUST findings as follow-ups.

The user may skip the round before the ceiling too. Record a resolved escalation `ceiling:<review>:<ceiling>` with their quote, a `close:` or `defer:` summary, and key `<id>:resolved-<asOfSeq>` (from the current budget in `status show`; `asOfSeq` advances per record). Record only after the user sees the findings covered, since it covers no later ones.

A pending MUST rejection still triggers a round, whose form `review run` sets.
