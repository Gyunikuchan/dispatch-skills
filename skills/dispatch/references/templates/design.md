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
- Grounding leads: <leads or questions for increment grounding; omit when none>

</details>

## Final Integration

_Cross-increment verification._

## Review Findings & Resolutions

_No reviews conducted yet._
````

## Field notes

- `Parent`: use the spec's `lint run` hash for `sha256:`.
- `Architecture & Boundaries`: group components under their own headings (outcome, interface, ownership) so boundaries stay easy to review; judge visuals under the [visual-aid guide](../artifact-readability.md).
- `Increment Dependency Graph`: row order sets scheduling; write `Paths` as concise module prefixes (`src/billing/`).
- `Increment Details`: keep `Affected contracts` and `Rollback boundary` exact with backticked names because increment plan reviewers see them verbatim (`Rollback boundary` may be `none`).
- `Grounding leads`: phrase as questions or leads; omit unverified `path:line` citations.
- `Final Integration`: list cross-increment commands to run at HEAD after the last increment lands.
- `Review Findings & Resolutions`: machine-managed under [review rules](../review-rules.md#rounds-and-convergence); never edit.
