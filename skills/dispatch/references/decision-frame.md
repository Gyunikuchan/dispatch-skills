# Decision Frame

Investigate before consulting the user. A user question or a [ruling report](#ruling-report) presents four parts: the **conflict or blocker** (the pending or ruled decision), **verified facts** (inspected code, tests or artifacts), a **recommendation** or ruling with technical rationale, and **consequences** (trade-offs and the effect of alternatives).

## User Gate Boundaries

At medium and above, implementation approval is one approval tuple of spec, plan and optional design hash, recorded with `by: "user"` and a verbatim quote; waivers, manual completion and xhigh/max selection also need one.

Other user gates are changed intent or settled decisions, a suspected user mistake that changes the outcome, a new external dependency or runtime prerequisite, and discarded accepted work. After approval, changing a criterion's Evidence to `inspect` or adding an `inspect` criterion changes a settled decision.

A REQ deviation is an orchestrator ruling, not a gate, when it keeps the REQ's stated outcome, is the smallest measured fix and is reversible: append a `ruling` with subject `deviation:REQ-<n>`; edit no spec text. `focus` is replace-only ([0-5 bullets](toolkit.md#focus)): re-record the full set and visual with the deviation, merging into the closest bullet at five.

A gate that implies a spec or plan edit shows its summary and resulting hash, so one quote covers the decision, `confirm` and `approval`. Unless a gate above applies, an edit that follows from intent the user stated, with no trade-off they have not weighed, is a cited, reported `non-intent` edit, since their words already decided it. Example: a rule that a category is never filtered implies an exemption. Ask when an edit trades one user ask against another (a byte cap) or the intent reads more than one way.

## Templates by trigger

### Spec approval

Use the scope check for the next-stage recommendation; follow [spec confirmation](spec-stage.md#resolve-and-author) and [approval provenance](spec-stage.md#approval).

```markdown
Approve the spec?

- Stated intent: <user-stated intent>
- Assumed intent: <assumptions>
- Core REQs: <requirements>
- Settled DECs: <decisions>
- Unresolved material questions: <questions or none>
- Recommendation: <`plan` or `design`, with rationale>
- Consequences: <trade-offs and effect of alternatives>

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
Approve all increments?

<details>
<summary>Fields</summary>

SHA-256: spec <hash>; plan <hash>; design <hash>
Sequence: <tasks/increments>
Verification: <commands>
Record: <tuple> [tuple](toolkit.md#approval)

</details>
```

### Other triggers

| Trigger | Present | Recommend and rule |
| --- | --- | --- |
| Intent finding | Claim, governing REQs/DECs, inspected source | Settled-evidence rejection or specific intent change; explain scope and verification effects; follow [intent rulings](review-rules.md#adjudicate) |
| Writer scope request | Paths, rationale, verified ownership, interface impact | Approve routine additive scope: edit the plan, notify affected writers; at a user gate, escalate with a bounded alternative |
| Red baseline | Failed commands, logs, root cause | Repair, retained known failure or stop, with confidence limits; a known failure is not a pass or a criterion waiver |
| Failed task | Failed behavior, retained candidate, logs, verified cause | Bounded repair, clarified scope, retry or stop; preserve completed independent work; use [manual completion](toolkit.md#manual-complete) only with criterion evidence |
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

A step-back outcome `user` ([step-back procedure](review-rules.md#step-back-procedure)) enters here: present the cause shared by the round's fix-induced findings and hot units, why `patch`, `rewrite` and `re-author` do not remove it, and one recommended option.

A `review-ceiling` refusal is the [continuation rule's](review-rules.md#rounds-and-convergence) ceiling branch. Recommend exactly one option from the evidence:

- Re-author from current knowledge under a different approach.
- Raise the level, model or effort for one more round.
- Relax or split the failing requirement.
- `close:` Close the review at the current round, applying all remaining accepted MUST fixes and recording fixes outside the reviewed baseline as un-re-reviewed.
- `defer:` Defer remaining accepted MUST findings as follow-ups.

Offer `close:` and `defer:` only for plan and design reviews; they grant zero additional quality rounds. A pending MUST rejection still triggers a round, whose form the [confirmation-only predicate](toolkit.md#review-run) sets.

Record the decision with the refusal `skeleton`, filled with their option, evidence and actual quote ([escalation record](toolkit.md#escalation)).
