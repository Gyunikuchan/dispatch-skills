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

_Strategy: REQ → increment mapping; cite REQ IDs, do not restate them. Bullets name their increments (`I01–I04` for a range); an increment no bullet names needs a REQ in its `Scope`._

- REQ-<n> → <strategy> in `I<nn>`

## Architecture & Boundaries

_Constraints, components, invariants and ownership boundaries; add architecture or flow diagrams here when the visual-aid guide admits them._

## Alternatives & Decisions

_Architectural decisions, each titled `### AD-<n> — <title>`, with trade-offs, rationale, and rejected alternatives. Intent-level and user decisions live in the governing spec DEC log._

## Risks, Security & Operations

_Failure modes, security, observability, migration, rollout, rollback._

## Increment Dependency Graph

| ID  | Summary   | Prerequisites | Paths               |
| --- | --------- | ------------- | ------------------- |
| I01 | <summary> | none          | <module/area paths> |

## Increment Details

### I01

- <Observable behaviour this increment implements and how it works.>

<details>
<summary>Increment contract</summary>

- Scope: <what this increment changes>
- Non-scope: <excluded>
- Affected contracts: <each changed interface or schema in backticks, or none>
- Validation: <completion proof>
- Rollback boundary: <each contract that reverting restores, in backticks>
- Parallel with: <all, none, or bare increment IDs such as I02, I03>
- Conflicts with: <none, or bare increment IDs such as I02, I03>
- Grounding leads: <leads or questions for increment grounding; omit when none>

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
- Increment Dependency Graph: row order sets scheduling; write `Paths` as concise module or area prefixes (`skills/dispatch/references/`), not file lists.
- Increment Details: one high-level H3 per graph ID. The visible behaviour bullets are the single home for the increment's outcome and behaviour; the `increment-behaviour` warning reports missing bullets and bullets that contain only a file count or placeholder. Keep the required contract fields in the `Increment contract` block. A child plan must restate every backticked contract of `Rollback boundary` and `Affected contracts`. Two increments run in parallel only when each lists the other in `Parallel with` (or holds `all`) and neither lists the other in `Conflicts with`.
- Grounding leads are optional. Record user preferences in the spec as a REQ, DEC or Constraint and architectural choices as AD entries. Phrase tentative hints for future increments as questions or leads. Omit unverified `path:line` citations.
- Review Findings & Resolutions: machine-managed under [review rules](../review-rules.md); excluded from governed content.

- Judge design quality against the shared and design criteria in the [quality bar](quality-bar.md#design). Keep the template section order: At a Glance, Approach, Architecture & Boundaries, Alternatives & Decisions, Risks, Security & Operations, then increment detail. A present section out of order is a `section-order` defect. Group each component under a meaningful heading in Architecture & Boundaries, with its outcome, interface and ownership detail beneath it. Place section visuals here; state shared constraints once and keep exceptions beside affected contracts.
- Retain required sections and increment fields; omit optional empty subsections.
