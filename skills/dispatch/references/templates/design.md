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

## Architecture & Boundaries

_Constraints, components, invariants and ownership boundaries; add architecture or flow diagrams here when the visual-aid guide admits them._

## Alternatives & Decisions

_Architectural decisions, each titled `### AD-<n> — <title>`, with trade-offs, rationale, and rejected alternatives. Intent-level and user decisions live in the governing spec DEC log._

## Risks, Security & Operations

_Failure modes, security, observability, migration, rollout, rollback._

## Increment Dependency Graph

| ID  | Priority | Summary   | Prerequisites | Paths               |
| --- | -------: | --------- | ------------- | ------------------- |
| I01 |        1 | <summary> | none          | <module/area paths> |

## Increment Details

### I01

- <Observable behaviour this increment implements and how it works.>

<details>
<summary>Increment contract</summary>

- Scope: <what this increment changes>
- Non-scope: <excluded>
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

- Layout: follow [authoring rules](quality-bar.md#spec).

- Orientation: show relevant existing structure and proposed boundaries; apply the [visual-aid guide](../artifact-readability.md).

- Risks and rollback: when material, explain reversibility, affected consumers and effects that persist after rollback.
- Box: exact labels in order; `Increments` equals the graph row count; never live status.
- Increment Dependency Graph: write `Paths` as concise module or area prefixes (`skills/dispatch/references/`), not file lists.
- Increment Details: one high-level H3 per graph ID. The visible behaviour bullets are the single home for the increment's outcome and behaviour; the `increment-behaviour` warning reports missing bullets and bullets that contain only a file count or placeholder. Keep the required contract fields in the `Increment contract` block.
- Grounding leads are optional. Record user preferences in the spec as a REQ, DEC or Constraint and architectural choices as AD entries. Phrase tentative hints for future increments as questions or leads. Omit unverified `path:line` citations.
- Review Findings & Resolutions: machine-managed under [review rules](../review-rules.md); excluded from governed content.

- Judge design quality against the selected shared and design criteria in the [quality bar](quality-bar.md#design). Keep the template section order: At a Glance, Approach, Architecture & Boundaries, Alternatives & Decisions, Risks, Security & Operations, then increment detail. A present section out of order is a `section-order` defect. Group each component under a meaningful heading in Architecture & Boundaries, with its outcome, interface and ownership detail beneath it. Place section visuals here; state shared constraints once and keep exceptions beside affected contracts.
- Retain required sections and increment fields; omit optional empty subsections. Use no fixed word limit or second manually maintained summary.
