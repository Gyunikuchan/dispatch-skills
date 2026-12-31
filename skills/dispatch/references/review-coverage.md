# Review coverage

### Failed-slot coverage

These rules cover `code-integration` only: the toolkit derives coverage from saved rounds and user records; it writes nothing.

- **Open:** a logical slot that fails in any round is open, including when every slot of the round failed and no findings file exists. A later failure reopens a closed slot.
- **Closed:** the slot, or its reserve or native substitute, completes a round at whole-target scope (`Full review` or `(coverage)`). A changed-path completion does not close it; a later round that omits the slot does not close it.
- **Rerun:** a slot that failed again in a whole-target attempt has a rerun. An attempt that passes closes the slot instead.

The `decision` follows from the open slots:

| Decision | Condition | Delivery |
| --- | --- | --- |
| `none` | No open slot, no incomplete round | Continues |
| `rerun` | An open slot has no rerun, or a round is incomplete | Refuses |
| `majority` | Every open slot has a rerun and more than half of the saved target slots completed | Continues; the walkthrough page shows the reduced coverage |
| `user` | Every open slot has a rerun and half or fewer of the target slots completed | Refuses until the user decides |

**Rounds.** At `rerun`, run `review run` again: the coverage round reviews the whole target, and its findings follow the [review rules](review-rules.md). At decision `user`, or on a `coverage-decision` refusal, no coverage round runs until the user decides. Delivery also refuses `coverage-required` when coverage state cannot be read; the message names the file.

**User decisions.** Present both options through the [review escalation Decision Frame](#review-escalation): accept reduced coverage, or grant one more coverage round. Past the review ceiling no coverage round runs, so a slot at `rerun` or `user` settles only by `accept:`. Record each as a resolved `coverage:<review>:<key>` escalation by the user with a quote; the ledger refuses any other author. `accept: <slot>[, <slot>]*` covers the named open slots for failures recorded before it, at any time; a later failure reopens the slot. `grant: <reason>` stays usable until a coverage round consumes it.

### Repository changes from native voices

A native voice of the host platform shares the checkout, so `review run` reports what changed during the round as `repositoryChanges`, and `status show` lists every report the rules below leave open.

Inspect each changed path and check affected findings against current code: a voice's clean result is unproven for changed paths inside the review scope. When you can explain the change, record the explanation in a `note` ledger record with key `repository-changes:<review>:<round>:<reportSeq>` and continue with the kept work. An unavailable check leaves clean results unproven in the same way and is closed with the same key. To rerun the affected voices instead, record the rerun decision with key `repository-rerun:<review>:<round>:<reportSeq>` (by user with a quote), then run `review run`. When you cannot explain the change, stop before delivery or approval and put the paths to the user with a [Decision Frame](decision-frame.md).

## Review escalation

Present each case as a [Decision Frame](decision-frame.md).

Present the recurring findings, each prior accepted fix and why it failed (verified at source), inspected feasibility and uncertainty. Recommend keeping, relaxing or splitting the requirement with alternatives.

For a step-back outcome `user`, present the [step-back](review-fixes.md#step-back-procedure) shared cause, why `patch`, `rewrite` and `re-author` leave it in place, and one recommended option.

For a `rejection:<review>:<finding>` escalation ([confirmation](review-rules.md#rejections-and-confirmation)), recommend one: accept the repair, keep the rejection with its evidence, or accept the valid part and state what is omitted.

For a `review-ceiling` refusal ([continuation rule](review-rules.md#rounds-and-convergence)), recommend exactly one option from the evidence. The first four each grant 2 more rounds; `close:` and `defer:` grant none and apply to plan and design reviews only:

- `re-author:` Re-author from current knowledge under a different approach.
- `upgrade-review:` Raise the level, model or effort.
- `extend:` Keep the same level, model and effort; fits a converging review (fewer new MUST findings per round, none recurring after its fix).
- `relax-split:` Relax or split the failing requirement.
- `close:` Close the review at the current round, applying all remaining accepted MUST fixes and recording fixes outside the reviewed baseline as un-re-reviewed.
- `defer:` Defer remaining accepted MUST findings as follow-ups.

The user may skip the round before the ceiling too. Record it as a resolved escalation `ceiling:<review>:<ceiling>` with their quote, a `close:` or `defer:` summary and key `<id>:resolved-<asOfSeq>`, taking `ceiling` and `asOfSeq` from the current budget in `status show`; `asOfSeq` moves with each record, so a repeated decision gets a new key. Record it after the user saw the findings it covers, as it covers no later ones.

A pending MUST rejection still triggers a round, whose form `review run` sets.
