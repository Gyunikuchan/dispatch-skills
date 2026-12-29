# Decision Frame

Investigate before consulting the user: verified facts leave the user only the decision. A user question or [ruling report](#ruling-report) has four parts: the **conflict or blocker**, **verified facts**, a **recommendation** or ruling with technical rationale, and **consequences**.

## User Gate Boundaries

- **Implementation approval:** where the level's `plan-review` targets are not `0`, one approval tuple of spec, plan and optional design, given by the user with a verbatim quote or, under `allIncrements`, a `delegatedFrom` record (`help approval` when no reply returns the approval `record`).
- **Quotes:** waivers, manual completion and xhigh or max selection need a user quote. Ask one waiver per plan command, showing its failure and reason, because a waiver binds to no tree and so excuses every later failure. A `manual-complete` needs criterion evidence on the current tree.
- **Choices only the user can make:** changed intent or settled decisions, a suspected user mistake that changes the outcome, a new external dependency or runtime prerequisite, discarded accepted work, and lifting a verification issue that the verifier lead upholds against the orchestrator's rejection, since the orchestrator cannot judge its own build alone. After approval, making a criterion `inspect` or adding an `inspect` one changes a settled decision.
- **Not a gate:** a REQ deviation that keeps the REQ's stated outcome, is the smallest measured fix and is reversible is an orchestrator ruling: append a `ruling` with subject `deviation:REQ-<n>` and edit no spec text.
- **Edits:** a gate that implies a spec or plan edit shows its summary and new hash, so that one quote covers the decision, `confirm` and `approval`. An edit that follows from stated intent, with no unweighed trade-off and no gate above applying, is a cited, reported `non-intent` edit, since their words decided it. An edit that trades one user ask against another, or where intent reads more than one way, goes to the user.

## Templates by trigger

Keep a line marked `<...only>` when its condition holds, else drop it. `Delivery` states the commit that approval leads to, and a standalone `plan` delivers nothing. [Run level](spec-stage.md#run-level) gives the level reason.

### Spec confirmation

Follow [spec authoring](spec-authoring.md#resolve-and-author).

```markdown
Confirm the spec?

- Stated intent: <user-stated intent>
- Assumed intent: <assumptions>
- Core REQs: <requirements>
- Settled DECs: <decisions>
- Strongest case against <after a critique only>: <evidence that the work is not needed, and why it does not win>
- Unresolved material questions: <questions or none>
- Recommendation: <`plan` or `design`, with rationale>
- Consequences: <trade-offs and effect of alternatives>
- Delivery <design or `implement` run only>: one local commit (one per increment for a design) on <branch>, never pushed

<details>
<summary>Metadata</summary>

Canonical path: <spec path>
SHA-256: <spec hash>

</details>
```

### Plan or design approval

```markdown
Approve <path> at <level>? <reason>
Risk/options: <risk and alternatives>
Recommend <bounded unit> (<why>)
Review: <settled, none at this level, or, for a plan only, running (accepted non-intent fixes are reported, not re-approved)>; <any failed reviewer slots and the coverage left>
Strategy: <strategy>
Scope: <scope>
Delivery <design or `implement` run only>: one local commit (one per increment for a design) on <branch>, never pushed
Approve all increments? <design only>

<details>
<summary>Fields</summary>

SHA-256: spec <hash>; plan <hash>; design <hash>
Sequence: <tasks/increments>
Verification: <commands>
Record: <tuple>

</details>
```

### Other triggers

| Trigger | Present | Recommend and rule |
| --- | --- | --- |
| Intent finding | Claim, governing REQs/DECs, inspected source | Settled-evidence rejection or specific intent change; explain scope and verification effects; follow [intent rulings](review-rules.md#adjudicate) |
| Writer scope request | Paths, rationale, verified ownership, interface impact | Approve routine additive scope: edit the plan, notify affected writers; at a user gate, escalate with a bounded alternative |
| Red baseline | Failed commands, logs, root cause | Repair, retained known failure or stop, with confidence limits; a known failure is not a pass or a waiver |
| Failed task | Failed behavior, retained candidate, logs, verified cause | Bounded repair, clarified scope, retry or stop; preserve completed independent work |
| Optional findings | Bounded options, paths, benefits | Which to select, with cost or risk; record the rest as follow-up; user selection authorizes adjacent work |
| Concerns | Evidence and impact; limitations apart from claims needing investigation | Repair, a bounded limitation or stop; escalate only material intent decisions |
| Verify: `NEEDS_APPROVAL` batch, or accepted issue open after three fix rounds | The risky actions, or the issue with its evidence and tried fixes | Approval limits, a bounded alternative or stop |

### Ruling report

Send it in your next user update, without waiting for a reply.

```markdown
Ruled: <decision>
Verified facts: <inspected evidence>
Ruling: <outcome, summary of changes, rationale>
Consequences: <trade-offs, how to reverse>
```

### Review escalation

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
