# Decision Frame

Investigate before consulting the user: verified facts leave the user only the decision. A user question or a [ruling report](#ruling-report) presents four parts: the **conflict or blocker** (the pending or ruled decision), **verified facts** (inspected code, tests or artifacts), a **recommendation** or ruling with technical rationale, and **consequences** (trade-offs and the effect of alternatives).

## User Gate Boundaries

Where the level's `plan-review` targets are not `0`, implementation approval is one approval tuple of spec, plan and optional design, by the user with a verbatim quote or, under `allIncrements`, a `delegatedFrom` record (`help approval`); waivers, manual completion and xhigh/max selection need a user quote.

Other user gates are choices only the user can make: what they asked for, the risk they carry, the work they accepted. They are changed intent or settled decisions, a suspected user mistake that changes the outcome, a new external dependency or runtime prerequisite, discarded accepted work, and a verification issue that the orchestrator rejects and the verifier lead upholds, since the orchestrator cannot judge its own build alone. After approval, changing a criterion's Evidence to `inspect` or adding an `inspect` criterion changes a settled decision.

A REQ deviation is an orchestrator ruling, not a gate, when it keeps the REQ's stated outcome, is the smallest measured fix and is reversible: append a `ruling` with subject `deviation:REQ-<n>`; edit no spec text. `focus` is replace-only (`help focus`, 0-5 bullets): re-record the full set and visual with the deviation, merging into the closest bullet at five.

- A gate that implies a spec or plan edit shows its summary and new hash, so one quote covers the decision, `confirm` and `approval`.
- An edit that follows from stated intent, with no unweighed trade-off and no gate above applying, is a cited, reported `non-intent` edit, since their words decided it.
- An edit that trades one user ask against another, or where intent reads more than one way, goes to the user.

## Templates by trigger

### Spec approval

Use the scope check for the next-stage recommendation; follow [spec confirmation](spec-stage.md#resolve-and-author) and [approval provenance](spec-stage.md#approval). Omit the `Delivery` line unless the run's verb is `implement`, because a level can skip plan approval.

```markdown
Approve the spec?

- Stated intent: <user-stated intent>
- Assumed intent: <assumptions>
- Core REQs: <requirements>
- Settled DECs: <decisions>
- Unresolved material questions: <questions or none>
- Recommendation: <`plan` or `design`, with rationale>
- Consequences: <trade-offs and effect of alternatives>
- Delivery: one local commit (one per increment for a design) on <branch>, never pushed

<details>
<summary>Metadata</summary>

Canonical path: <spec path>
SHA-256: <spec hash>

</details>
```

### Plan or design approval

Omit offer for plans.

```markdown
Approve <path> at <level>? <reason> ([run level](spec-stage.md#run-level))
Risk/options: <risk and alternatives>
Recommend <bounded unit> (<why>)
Strategy: <strategy>
Scope: <scope>
Delivery: one local commit (one per increment for a design) on <branch>, never pushed
Approve all increments?

<details>
<summary>Fields</summary>

SHA-256: spec <hash>; plan <hash>; design <hash>
Sequence: <tasks/increments>
Verification: <commands>
Record: <tuple> (`help approval`)

</details>
```

### Other triggers

| Trigger | Present | Recommend and rule |
| --- | --- | --- |
| Intent finding | Claim, governing REQs/DECs, inspected source | Settled-evidence rejection or specific intent change; explain scope and verification effects; follow [intent rulings](review-rules.md#adjudicate) |
| Writer scope request | Paths, rationale, verified ownership, interface impact | Approve routine additive scope: edit the plan, notify affected writers; at a user gate, escalate with a bounded alternative |
| Red baseline | Failed commands, logs, root cause | Repair, retained known failure or stop, with confidence limits; a known failure is not a pass or a criterion waiver |
| Failed task | Failed behavior, retained candidate, logs, verified cause | Bounded repair, clarified scope, retry or stop; preserve completed independent work; use `manual-complete` only with criterion evidence |
| Optional findings | Bounded options, paths, benefits | Which to select, with cost or risk; record the rest as follow-up; user selection authorizes adjacent work |
| Concerns | Evidence and impact; limitations apart from claims needing investigation | Repair, a bounded limitation or stop; escalate only material intent decisions |

### Ruling report

Send it in the next user update, not after a reply.

```markdown
Ruled: <decision>
Verified facts: <inspected evidence>
Ruling: <outcome, summary of changes, rationale>
Consequences: <trade-offs, how to reverse>
```

### Review escalation

Present the recurring findings, each prior accepted fix and why it failed (verified at source), inspected feasibility and uncertainty. Recommend keeping, relaxing or splitting the requirement with alternatives. Intent changes follow [spec operation](spec-stage.md#revision-protocol).

For a step-back outcome `user`, present the [step-back](review-rules.md#step-back-procedure) shared cause, why `patch`, `rewrite` and `re-author` leave the shared cause in place, and one recommended option.

For a `review-ceiling` refusal ([continuation rule](review-rules.md#rounds-and-convergence)), recommend exactly one option from the evidence:

- `re-author:` Re-author from current knowledge under a different approach, for 2 more rounds.
- `upgrade-review:` Raise the level, model or effort for 2 more rounds.
- `extend:` Grant 2 more rounds at the same level, model and effort; fits a converging review (fewer new MUST findings each round, no finding recurring after its fix).
- `relax-split:` Relax or split the failing requirement for 2 more rounds.
- `close:` Close the review at the current round, applying all remaining accepted MUST fixes and recording fixes outside the reviewed baseline as un-re-reviewed.
- `defer:` Defer remaining accepted MUST findings as follow-ups.

Offer `close:` and `defer:` only for plan and design reviews; they grant zero additional quality rounds. A pending MUST rejection still triggers a round, whose form `review run` sets.

Fill the refusal `skeleton` with their option, evidence and actual quote and record it (`help escalation`).
