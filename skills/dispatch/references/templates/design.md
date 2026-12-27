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

_Failure modes, security, observability, migration, rollout, rollback; when material, reversibility, affected consumers and effects that persist._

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
- Rollback boundary: <each contract that reverting restores, in backticks, or none>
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

- Parent: the `sha256:` value is the `hash` that `lint run` returns for the spec.
- Orientation: show existing structure and proposed boundaries under the [visual-aid guide](../artifact-readability.md). Group each component under its own heading in Architecture & Boundaries (outcome, interface, ownership), state shared constraints once, and keep exceptions beside affected contracts.
- Increment Dependency Graph: row order sets scheduling; write `Paths` as concise module or area prefixes (`src/billing/`), not file lists.
- Increment Details: visible behaviour bullets are the single home for each increment's outcome and behaviour. Increment plan reviewers see `Affected contracts` and `Rollback boundary` verbatim, so name each contract in backticks and let the plan summarize it; `Rollback boundary` may be `none`.
- Parallel relations: two increments run in parallel only when each lists the other in `Parallel with` (or holds `all`) and neither lists the other in `Conflicts with`. One side alone in either field, or `all` beside conflicts, fails lint (`parallel-contract`). Omitted reads as `none`.
- Grounding leads: phrase hints as questions or leads; omit unverified `path:line` citations.
- Final Integration: list the cross-increment commands to run at HEAD after the last increment lands.
- Review Findings & Resolutions: machine-managed under [review rules](../review-rules.md#rounds-and-convergence), excluded from governed content; one summary line and fold per round, open while a finding awaits a ruling.
