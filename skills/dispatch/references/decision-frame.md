# Decision Frame

Investigate before asking so verified facts leave the user only the decision. Each user question or [ruling report](#ruling-report) has four parts: **conflict or blocker**, **verified facts**, **recommendation** or ruling with rationale, and **consequences**.

## User Gate Boundaries

- **Implementation approval:** when the level's `plan-review` targets are nonzero, one approval tuple (spec, plan, optional design) with a user verbatim quote, or `delegatedFrom` under `allIncrements` (`help approval` if no reply returns `record`).
- **Quotes:** waivers, manual completion, and `xhigh`/`max` selection need a user quote. Ask one waiver per plan command, showing failure and reason, since a waiver binds to no tree and excuses later failures. `manual-complete` needs criterion evidence on the current tree.
- **User-only choices:** changed intent or settled decisions, suspected user mistakes altering outcome, new external dependencies or runtime prerequisites, discarded accepted work, and lifting a verification issue the verifier lead upholds against the orchestrator's rejection (the orchestrator cannot judge its own build alone). Post-approval, making or adding an `inspect` criterion alters a settled decision.
- **Not a gate:** a reversible, smallest measured REQ deviation keeping the REQ's stated outcome is an orchestrator ruling: append `ruling` with subject `deviation:REQ-<n>` and leave spec text unchanged.
- **Edits:** a gate implying a spec or plan edit shows summary and new hash so one quote covers decision, `confirm`, and `approval`. An edit following stated intent with no unweighed trade-off or gate above is a cited, reported `non-intent` edit. Edits trading one ask against another, or with ambiguous intent, go to the user.

## Templates by trigger

Review ceiling, coverage, step-back `user`, and rejection escalations follow [review escalation](review-coverage.md#review-escalation).

Keep a `<...only>` line when its condition holds, else drop it. [Run level](spec-stage.md#run-level) gives the level reason.

### Spec confirmation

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
- Spec: <spec path>, SHA-256 <spec hash>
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

SHA-256: spec <hash>; plan <hash>; design <hash>
Sequence: <tasks/increments>
Verification: <commands>
```

### Other triggers

| Trigger | Present | Recommend and rule |
| --- | --- | --- |
| Intent finding | Claim, REQs/DECs, inspected source | Evidence rejection, intent change, or keep/undo unasked change; note scope and verification effects ([adjudicate](review-rules.md#adjudicate)) |
| Writer scope request | Paths, rationale, ownership, interface impact | Approve routine additive scope (edit plan, notify writers); escalate user gates with a bounded alternative |
| Red baseline | Failed commands, logs, root cause | Repair, retained known failure, or stop with confidence limits (known failures are neither passes nor waivers) |
| Failed task | Failed behavior, candidate, logs, cause | Bounded repair, clarified scope, retry, or stop; keep completed independent work |
| Optional findings | Bounded options, paths, benefits | Select with cost/risk; record the rest as follow-ups (selection authorizes adjacent work) |
| Concerns | Evidence, impact; limits vs open claims | Repair, bounded limit, or stop; escalate only material intent decisions |
| Verify: `NEEDS_APPROVAL` batch, or accepted issue open after three fix rounds | Risky actions, or issue with evidence and tried fixes | Approval limits, bounded alternative, or stop |

### Ruling report

Send in your next user update without waiting for a reply.

```markdown
Ruled: <decision>
Verified facts: <inspected evidence>
Ruling: <outcome, summary of changes, rationale>
Consequences: <trade-offs, how to reverse>
```
