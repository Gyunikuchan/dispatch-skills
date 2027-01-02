# Design

## 1. Spec & scope grounding

No current spec: author one first under [spec authoring](../spec-authoring.md#resolve-and-author). Follow the [scope round](../grounding.md#phases).

## 2. Author design

Read the [governing spec](../spec-stage.md#readers-and-document-layers), apply [shared](../quality-bar.md#shared), [spec](../quality-bar.md#spec) and [design](../quality-bar.md#design), and use the [design template](../templates/design.md): map REQs to components and ordered increments, and record architecture choices as AD entries. Pull context under [map checks](../grounding.md#check-and-recover); carry unchanged consumers and parallel implementations into `Architecture & Boundaries` and each increment's `Affected contracts`. Keep user intent in the spec's DEC log and tentative hints in `Grounding leads:`.

## 3. Review & approve

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the design, binding the spec with it. Finish design review before requesting [design approval](../spec-stage.md#approval) (increments are planned from it); present strategy, increment sequence, risks and optional `allIncrements: true`. Design-only delivery ends with the reviewed artifact and unresolved concerns.

When implementing an approved design, follow [design implement](design-implement.md).
