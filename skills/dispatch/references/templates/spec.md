# Spec template

The spec is the governing requirements and intent document. Put selected architecture in the design and execution detail in the plan, as described in [document layers](../spec-stage.md#readers-and-document-layers).

````markdown
# <Spec title>

> **Status:** <draft | approved by user — "<quote>" (<date>)>

## At a Glance

- **What:** <plain-language change and why it matters>
- **Outcome:** <visible result for user or caller>

_Optional orientation visual, only when a fresh reader needs it:_

```mermaid
flowchart LR
  Today --> Change --> Outcome
```

Text summary: Today's behaviour changes to the intended outcome.

## Intent & Problem

_The problem, who has it, and the intended outcome._

## Background

_Optional when empty. Current state and the facts that constrain the solution._

## Requirements

### REQ-<n> — <title>

_What must be true._

- Acceptance: <observable check>

## Non-goals

- <excluded outcome>

## Open Questions

_Optional when empty._

- <question>

## Decisions

_Optional when empty; required once a DEC exists._

### DEC-<n> — <title>

- Choice: <chosen option; tag user-made choices `(user)`>
- Rationale: <why>

<details>
<summary>Options & audit</summary>

- Context: <why a choice was needed>
- Options:
  - <option: trade-off, limitation, risk>
  - <rejected option: trade-off, limitation, risk> (rejected: <why>)
- User quote: <verbatim quote when the user made the decision>

</details>

## Constraints

<details>
<summary>Spec constraints</summary>

- <limit the solution must respect>

</details>

## Discussion Record

_Optional when empty._

<details>
<summary>Discussion log</summary>

- <dated exchange that settled intent without a DEC>

</details>
````

## Field notes

- Layout and completeness: follow [authoring rules](../quality-bar.md#spec).
- Orientation: include current-system context needed to understand intent, with a visual when the [visual-aid guide](../artifact-readability.md) admits one.
- Location and identity: the spec lives at `<session>/<slug>.spec.md`, one per session. Its hash is the canonical hash that `lint run` reports; it ignores formatting-only differences, and Parent pins use that hash.
- Sections: use only the skeleton's headings, in its order, and no applicability tables. `At a Glance`, `Intent & Problem`, `Requirements`, `Non-goals` and `Constraints` are required, plus `Decisions` when it holds a DEC; add each other section only when it has content. A missing required section is `missing-section`, an out-of-order one a `section-order` warning.
- IDs: headings under Requirements are `### REQ-<n> — <title>`; under Decisions, `### DEC-<n> — <title>`. Each number appears once and keeps its meaning: when you remove one, leave the gap, because renumbering breaks every reference. Plan, criterion, increment, and finding IDs (`T<n>`, `SC<n>`, `I<nn>`, `R<n>`, `R<n>-F<nnn>`) are forbidden as headings there; prose may cite them.
- Each REQ has at least one `- Acceptance:` bullet.
- Summarizing drops no decision or constraint.
- Discussion Record: fold only dated, intent-settling exchanges that produced no DEC under `Discussion log`.
- Constraints: fold the body under `Spec constraints`; omitting the fold is an `unfolded-section` warning.
- Decisions: keep Choice and Rationale visible; fold Context, Options and User quote under `Options & audit`. Record each rejected option's reason inline as `(rejected: <why>)`, with no separate list. Keep a verbatim user quote in the DEC beside a `(user)` choice.
- Assumptions and open questions go where [spec authoring](../spec-authoring.md#resolve-and-author) puts them; assumptions carry the `(assumption)` tag.
- Acceptance bullets may use EARS form (`WHEN <trigger>, the system SHALL <response>`) where it improves verifiability. EARS is optional and unlinted.
