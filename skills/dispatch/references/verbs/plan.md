# Plan

No current spec: run the [spec authoring sequence](../spec-authoring.md#resolve-and-author) first.

Follow the [scope round](../grounding.md#phases) rule.

Apply the [shared](../templates/quality-bar.md#shared), [spec](../templates/quality-bar.md#spec) and [plan](../templates/quality-bar.md#plan) quality criteria when authoring. Resolve and read the [governing spec](../spec-stage.md#readers-and-document-layers), plus the governing design when present. Use the [plan template](../templates/plan.md). A standalone Parent pins the spec; an increment Parent pins its design increment. Ground the increment with any `Grounding leads:`; the plan owns tactics, so adopt, adapt or discard them without a design amendment. Criteria trace to REQs. Bind decisions per the plan standard.

A slow gate taxes every writer, so list fast affected-file checks first in Agent Details > Checks & Seams, and mark all-task gates integration-only in `### Constraints`. List no sub-check that a listed aggregate command already runs. A private seam breaks on refactor, so choose existing public test seams, or `Seams: none`, and check each command against them.

Declare `- Tier: utility` only on mechanical tasks (bulk updates, fixture conversions, generated-file or golden regeneration, doc sweeps); coupled logic or judgment keeps `coding`, since a Utility writer reasons less.

When the phase context map exists, take items from it and, for an increment plan, increment-local items from its increment map. A stale item misleads every task, so apply [map checks](../grounding.md#check-and-recover) to these sources. Carry verified items: existing test seams and helpers into `Seams:`; unchanged consumers and callers into `Rollback & Blast Radius`; parallel implementations of each changed predicate or contract into the owning task's `Invariants:`; test and fixture files that call each changed signature into the owning task.

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the plan; bind the complete spec/plan/design set, and review semantic gaps when lint reports only warnings.

## Step reads

| Step | Reads |
| --- | --- |
| Spec, only when absent | [spec authoring](../spec-authoring.md#resolve-and-author) |
| Scope round | [phases](../grounding.md#phases) |
| Author plan | [plan template](../templates/plan.md) |
| Plan quality | [plan criteria](../templates/quality-bar.md#plan) |
| Lifecycle | [artifact lifecycle](../spec-stage.md#artifact-lifecycle) |
| Review | [review rules](../review-rules.md) |
