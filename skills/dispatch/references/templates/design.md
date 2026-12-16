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

_Constraints, components, invariants and ownership boundaries; add diagrams when the visual-aid guide admits them._

## Alternatives & Decisions

_Architectural decisions only; intent-level and user decisions live in the governing spec DEC log._

### AD-<n> — <title>

- **Decision:** <chosen approach>
- **Rationale:** <why>

<details>
<summary>Trade-offs & rejected alternatives</summary>

- <trade-off, or rejected alternative and why>

</details>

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

- Layout and orientation: follow the [authoring rules](quality-bar.md#spec) and [visual-aid guide](../artifact-readability.md); show existing structure and proposed boundaries.
- Risks and rollback: when material, explain reversibility, affected consumers and effects that persist.
- Box: exact labels in order; `Increments` equals the graph row count; never live status.
- Increment Dependency Graph: row order sets scheduling; write `Paths` as concise module or area prefixes (`skills/dispatch/references/`), not file lists.
- Increment Details: one high-level H3 per graph ID. The visible behaviour bullets are the single home for the increment's outcome and behaviour; the `increment-behaviour` warning reports missing bullets and bullets with only a file count or placeholder. Keep contract fields in the `Increment contract` block. A child plan must restate every backticked contract of `Rollback boundary` and `Affected contracts`. Two increments run in parallel only when each lists the other in `Parallel with` (or holds `all`) and neither lists the other in `Conflicts with`.
- Grounding leads are optional: record user preferences in the spec (REQ, DEC or Constraint) and architectural choices as ADs. Phrase tentative hints as questions or leads; omit unverified `path:line` citations.
- Alternatives & Decisions: keep each AD's **Decision** and **Rationale** visible; fold trade-offs and rejected alternatives. A missing AD fold, or contract fields outside theirs, is `unfolded-section`.
- Review Findings & Resolutions: machine-managed under [review rules](../review-rules.md), excluded from governed content; one summary line and fold per round, open while a finding awaits a ruling.
- Judge design quality against the [quality bar](quality-bar.md#design). A present section out of the template order is a `section-order` defect. Group each component under its own heading in Architecture & Boundaries, with outcome, interface and ownership beneath. State shared constraints once; keep exceptions beside affected contracts.
