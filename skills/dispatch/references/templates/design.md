# Design template

Separate each box field with blank `>` lines so it renders as its own paragraph.

````markdown
# <Technical design>

> **Parent:** <`<spec path>` · sha256:<hex>>
>
> **Decide:** <reader decision, or none>
>
> **Risk:** <low|med|high> — <reason>
>
> **Increments:** <count>

## At a Glance

- **What:** <plain-language change and why it matters>
- **How it works:** <one-line explanation>

```mermaid
flowchart LR
  Caller --> Boundary --> Component
```

Text summary: The caller reaches the component through its owned boundary.

## Approach

_Strategy: REQ → component/increment mapping; cite REQ IDs, do not restate them._

- REQ-<n> → <component or increment>

## Alternatives & Decisions

_Architectural decisions, each titled `### AD-<n> — <title>`, with trade-offs, rationale, and rejected alternatives. Intent-level and user decisions live in the governing spec DEC log._

## Risks, Security & Operations

_Failure modes, security, observability, migration, rollout, rollback._

## Architecture & Boundaries

_Constraints, components, invariants and ownership boundaries; add architecture or flow diagrams here when the visual-aid bar admits them._

## Increment Dependency Graph

| ID  | Priority | Summary   | Prerequisites | Paths   |
| --- | -------: | --------- | ------------- | ------- |
| I01 |        1 | <summary> | none          | <paths> |

## Increment Details

### I01

- <Observable behaviour this increment implements and how it works.>

<details>

- Outcome: <observable result>
- Scope: <what this increment changes>
- Non-scope: <excluded>
- Observable behavior: <what callers observe>
- Affected contracts: <interfaces, schemas, or none>
- Validation: <completion proof>
- Rollback boundary: <what reverting restores>
- Parallel safety: <safe or unsafe beside which increments, and why>
- Grounding leads: <unverified leads or questions to verify during increment grounding; omit when none>

</details>

## Final Integration

_Cross-increment verification._

## Review Findings & Resolutions

_No reviews conducted yet._
````

## Field notes

- Layout: follow [authoring rules](quality-bar.md#spec); put `> [!NOTE]` and `> [!IMPORTANT]` callouts inside sections.

- Orientation: apply the [visual-aid bar](quality-bar.md#visual-aid-bar); show relevant existing structure and proposed boundaries.

- Risks and rollback: when material, explain reversibility, affected consumers and effects that persist after rollback.
- Box: exact labels in order; `Increments` equals the graph row count; never live status.
- Increment Details: one high-level H3 per graph ID. Put observable behaviour bullets before `<details>`; the `increment-behaviour` warning reports missing bullets and bullets that contain only a file count or placeholder. Keep required fields in the block and wrapper tags on separate lines with blank lines after the opening tag and before the closing tag.
- Grounding leads are optional. Record user preferences in the spec as a REQ, DEC or Constraint and architectural choices as AD entries. Phrase tentative hints for future increments as questions or leads. Omit unverified `path:line` citations.
- Review Findings & Resolutions: machine-managed under [review rules](../review-rules.md); excluded from governed content.

- Judge design quality against the selected shared and design criteria in the [quality bar](quality-bar.md#design). Keep the template section order: At a Glance, then approach and decisions, then architecture and increment detail. A present section out of order is a `section-order` defect. Group each component under a meaningful heading in Architecture & Boundaries, with its outcome, interface and ownership detail beneath it. Place section visuals here; state shared constraints once and keep exceptions beside affected contracts.
- Retain required sections and increment fields; omit optional empty subsections. Use no fixed word limit or second manually maintained summary.
