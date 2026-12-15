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

- <limit the solution must respect>

## Discussion Record

_Optional when empty._

<details>
<summary>Discussion log</summary>

- <dated exchange that settled intent without a DEC>

</details>
````

## Field notes

- Layout: follow [authoring rules](quality-bar.md#spec).
- Orientation: include current-system context needed to understand intent, with a visual when the [visual-aid guide](../artifact-readability.md) admits one. Keep selected architecture in design and delivery evidence in the walkthrough.
- Location and identity: the spec lives at `<session>/<slug>.spec.md`, one per session. Its hash is the canonical hash that `lint run` reports; it ignores formatting-only differences, and Parent pins use that hash.
- Required sections: every spec includes `At a Glance`, `Intent & Problem`, `Requirements`, `Non-goals` and `Constraints`, plus `Decisions` when it holds a DEC. `Background`, `Open Questions`, `Decisions` (with no DEC) and `Discussion Record` may be absent when empty. Keep the headings present in the order above. A missing required section is reported as `missing-section`; an out-of-order section is a `section-order` defect.
- IDs: headings under Requirements are `### REQ-<n> — <title>`; under Decisions, `### DEC-<n> — <title>`. Numbering starts at 1 with no gaps or duplicates. Plan, criterion, increment, and finding IDs (`T<n>`, `SC<n>`, `I<nn>`, `R<n>`, `R<n>-F<nnn>`) are forbidden as headings there; prose may cite them.
- Each REQ has at least one `- Acceptance:` bullet.
- Summarizing drops no decision or constraint: keep every settled decision and constraint when you shorten the spec.
- Discussion Record: fold only dated, intent-settling exchanges that produced no DEC under `Discussion log`. Omit the section when no qualifying exchange exists.
- Decisions: keep Choice and Rationale visible; fold Context, Options and User quote under `Options & audit`. Record each rejected option's reason inline as `(rejected: <why>)`, with no separate list. Present options as bullets or one table, never both. Keep a verbatim user quote in the DEC beside a `(user)` choice.
- Before `AUTHORED`, assess behavior, interfaces and data, failure and recovery, quality requirements, assumptions, and dependencies. Include only applicable content in existing sections; do not add headings or applicability tables.
- Record spec-level assumptions under Constraints with the `(assumption)` tag. List a material unconfirmed assumption under Open Questions, adding the section if absent.
- Acceptance bullets may use EARS form (`WHEN <trigger>, the system SHALL <response>`) where it improves verifiability. EARS is optional and unlinted.
- Judge the draft with the [quality bar's spec section](quality-bar.md#spec).
