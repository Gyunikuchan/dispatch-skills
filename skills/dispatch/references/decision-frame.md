# Decision Frame

Investigate before consulting the user. A user question or a [ruling report](#ruling-report) presents four parts:

1. **Conflict or blocker:** State the pending or ruled decision.
2. **Verified facts:** Cite inspected code, tests or artifacts.
3. **Recommendation:** Propose an action, or give the ruling, with technical rationale.
4. **Consequences:** Give trade-offs and the effect of alternatives.

## User Gate Boundaries

At medium and above, implementation approval is one approval tuple of spec hash, plan hash and optional design hash, recorded with `by: "user"` and a verbatim quote. Waivers, manual completion and selection of xhigh/max also require verbatim user quotes.

Other user gates are changed intent or settled decisions, a suspected user mistake that changes the outcome, a new external dependency or runtime prerequisite, and discarded accepted work. After approval, changing a criterion's Evidence to `inspect` or adding an `inspect` criterion changes a settled decision. The orchestrator [role](../SKILL.md#dispatch) lists the decisions it owns.

A REQ deviation is an orchestrator ruling, not a gate, when it keeps the REQ's stated outcome, is the smallest measured fix and is reversible: append a `ruling` with subject `deviation:REQ-<n>` and edit no spec text. `focus` is replace-only (0-5 bullets): re-record the full set with its visual plus a deviation bullet; at five, merge it into the closest bullet and keep detail in the ruling rationale.

A gate that implies a spec or plan edit summarizes the edit (exact text only when short) and shows the resulting hash, so one quote covers the decision, `confirm` and `approval`.

## Templates by trigger

### Spec approval

Use the scope check for the next-stage recommendation. Follow [spec confirmation](spec-stage.md#resolve-and-author) and [approval provenance](spec-stage.md#approval).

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
Record: <tuple> [approval](spec-stage.md#approval) · [tuple](toolkit.md#approval)

</details>
```

### Other triggers

| Trigger | Present | Recommend and rule |
| --- | --- | --- |
| Intent finding | Claim, governing REQs/DECs, inspected source | Settled-evidence rejection or specific intent change; explain scope and verification effects; follow [intent rulings](review-rules.md#intent-and-findings) |
| Writer scope request | Needed paths, rationale, verified ownership, interface impact | Approve routine additive scope: edit the plan, notify affected writers; escalate only when a user gate applies, with a bounded alternative |
| Red baseline | Exact failed commands, logs, root cause | Repair, retained known failure or stop, with confidence limits; a known failure is not a pass or a criterion waiver |
| Failed task | Failed behavior, retained candidate, logs, verified cause | Bounded repair, clarified scope, retry or stop; preserve completed independent work; use [manual completion](toolkit.md#manual-complete) only with criterion evidence |
| Optional findings | Bounded options, affected paths, benefits | Which to select, with cost or risk; record unselected work as follow-up; user selection authorizes adjacent work |
| Concerns | Evidence and impact; observed limitations apart from claims needing investigation | Repair, a bounded limitation or stop; escalate only material intent decisions |

### Ruling report

Send it in the next user update; do not wait for a reply.

```markdown
Ruled: <decision>
Verified facts: <inspected evidence>
Ruling: <outcome, summary of changes, rationale>
Consequences: <trade-offs, how to reverse>
```

### Review escalation

Present the recurring finding, prior accepted fixes, inspected feasibility and remaining uncertainty. Recommend keeping, relaxing or splitting the requirement, with concrete alternatives. Intent changes follow [spec operation](spec-stage.md#revision-protocol).

A step-back outcome `user` ([step-back procedure](review-rules.md#step-back-procedure)) enters here. Present the cause shared by the round's fix-induced findings and hot units and the outcomes considered, with why `patch`, `rewrite` and `re-author` do not remove it. Recommend one option.

A `review-ceiling` refusal is the ceiling branch of the [continuation rule](review-rules.md#review-provenance-and-applicability). Present the recurring findings, each prior accepted fix, and why that fix failed, verified against current artifacts. Recommend exactly one option from the evidence:

- Re-author the artifact from current knowledge under a different approach.
- Raise the level, or use a higher model or effort, for one more round.
- Relax or split the failing requirement.
- `close:` Close the review at the current round. Apply all remaining accepted MUST fixes and proceed with fixes outside the reviewed baseline recorded as un-re-reviewed. Offer this only for plan and design reviews.
- `defer:` Defer remaining accepted MUST findings as follow-ups. Offer this only for plan and design reviews.

Both options grant zero additional quality rounds. A pending MUST rejection still triggers a round, whose form the [confirmation-only predicate](review-rules.md#review-provenance-and-applicability) sets.

Record the user's decision with the refusal `skeleton`, filled with their option, evidence and actual quote. See the [escalation record](toolkit.md#escalation).
