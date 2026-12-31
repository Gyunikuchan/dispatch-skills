# Design

## 1. Spec & scope grounding

No current spec: author one first under [spec authoring](../spec-authoring.md#resolve-and-author).

Follow the [scope round](../grounding.md#phases) rule.

## 2. Author design

Read the [governing spec](../spec-stage.md#readers-and-document-layers), apply the [shared](../quality-bar.md#shared), [spec](../quality-bar.md#spec) and [design](../quality-bar.md#design) quality criteria, and use the [design template](../templates/design.md): map REQs to components and ordered increments, and record architecture choices as AD entries. Take items from the context maps under [map checks](../grounding.md#check-and-recover), and carry unchanged consumers and parallel implementations into `Architecture & Boundaries` and each increment's `Affected contracts`. Keep user intent in the spec's DEC log, and tentative future-increment hints in the increment's `Grounding leads:`.

## 3. Review & approve

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the design, binding the spec with it. Present the strategy, increment sequence, risks and the optional `allIncrements: true` opt-in for [design approval](../spec-stage.md#approval). Design-only delivery ends with the reviewed artifact and unresolved concerns.

When implementing an approved design, follow [design implement](design-implement.md).
