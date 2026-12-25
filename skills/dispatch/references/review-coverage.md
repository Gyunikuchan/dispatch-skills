# Review coverage

Rules for a failed review slot or a native voice that changes the checkout; load this reference only then.

### Failed-slot coverage

A failed plan or design slot at the cap requires no extra round; its reduced coverage goes in the approval [Decision Frame](decision-frame.md), where the user decides. The rest of this section applies to `code-integration` only: the toolkit derives coverage from saved rounds and user records; it writes nothing.

- **Open:** a logical slot that fails in any round is open, including when every slot of the round failed and no findings file exists. A later failure reopens a closed slot.
- **Closed:** the slot, or its reserve or native substitute, completes a round at whole-target scope (`Full review` or `(coverage)`). A changed-path completion does not close it; a later round that omits the slot does not close it.
- **Rerun:** a slot that failed again in a whole-target attempt after its first failure. A passing rerun closes the slot.

The `decision` follows from the open slots:

| Decision | Condition | Delivery |
| --- | --- | --- |
| `none` | No open slot, no incomplete round | Continues |
| `rerun` | An open slot has no rerun, or a round is incomplete | Refuses |
| `majority` | Every open slot has a rerun and more than half of the saved target slots completed | Continues; the walkthrough page shows the reduced coverage |
| `user` | Every open slot has a rerun and half or fewer of the target slots completed | Refuses until the user decides |

**Rounds.** At `rerun`, run `review run` again: the toolkit admits a coverage round, free or continued, picks its slots and reviews the whole target, and its findings follow the normal ruling, `MUST` and final-round rules. At decision `user`, or on a `coverage-decision` refusal, no coverage round runs until the user decides. Delivery also refuses `coverage-required` when coverage state cannot be read; the message names the file.

**User decisions.** Present both options through the [review escalation Decision Frame](decision-frame.md#review-escalation): accept reduced coverage, or grant one more coverage round. Past the review ceiling no coverage round runs, so a slot at `rerun` or `user` settles only by `accept:`. Record each as a resolved `coverage:<review>:<key>` escalation by the user with a quote; the ledger refuses any other author. `accept: <slot>[, <slot>]*` covers the named open slots for failures recorded before it, at any time; a later failure reopens the slot. `grant: <reason>` stays usable until a coverage round consumes it.

### Repository changes from native voices

A native voice of the host platform shares the checkout, so `review run` reports what changed during the round as `repositoryChanges`, and `status show` lists every report the rules below leave open.

Inspect each changed path and check affected findings against current code: a voice's clean result is unproven for changed paths inside the review scope. When you can explain the change, record the explanation in a `note` ledger record with key `repository-changes:<review>:<round>:<reportSeq>` and continue with the kept work. An unavailable check leaves clean results unproven in the same way and is closed with the same key. To rerun the affected voices instead, record the rerun decision with key `repository-rerun:<review>:<round>:<reportSeq>` (by user with a quote), then run `review run`. When you cannot explain the change, stop before delivery or approval and put the paths to the user with a [Decision Frame](decision-frame.md).
