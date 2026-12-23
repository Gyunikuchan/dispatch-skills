# Plan

No current spec: run the [spec authoring sequence](../spec-authoring.md#resolve-and-author) first.

Follow the [scope round](../grounding.md#phases) rule.

Apply the [shared](../quality-bar.md#shared), [spec](../quality-bar.md#spec) and [plan](../quality-bar.md#plan) quality criteria when authoring. Resolve and read the [governing spec](../spec-stage.md#readers-and-document-layers), plus the governing design when present. Use the [plan template](../templates/plan.md). A standalone Parent pins the spec; an increment Parent pins its design increment. Ground the increment with any `Grounding leads:`; the plan owns tactics, so adopt, adapt or discard them without a design amendment. Criteria trace to REQs. Bind decisions per the plan standard.

A slow gate taxes every writer, so list fast affected-file checks first in Agent Details > Checks & Seams, and mark all-task gates integration-only in `### Constraints`. List no sub-check that a listed aggregate command already runs. A private seam breaks on refactor, so choose existing public test seams, or `Seams: none`, and check each command against them.

Declare `- Tier: utility` on a well-specified, self-contained task: Changes settle every interface and decision; checks can catch a miss. Coupled logic and open judgment keep `coding` (a Utility writer reasons less). A failure costs one escalation.

When the phase context map exists, take items from it and, for an increment plan, increment-local items from its increment map. A stale item misleads every task, so apply [map checks](../grounding.md#check-and-recover) to these sources. Carry verified items: existing test seams and helpers into `Seams:`; unchanged consumers and callers into `Rollback & Blast Radius`; parallel implementations of each changed predicate or contract into the owning task's `Invariants:`; test and fixture files that call each changed signature into the owning task.

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the plan; bind the complete spec/plan/design set, and review the semantic gaps that its `lintWarnings` name. Together with plan review, start the baseline `check run` where the host has background commands, and request plan approval unless [approval](../spec-stage.md#approval) puts review first. A setup command that Constraints names runs first, in the checkout that `check run --open` returns.

## Step reads

| Step | Reads |
| --- | --- |
| Spec, only when absent | [spec authoring](../spec-authoring.md#resolve-and-author) |
| Scope round | [phases](../grounding.md#phases) |
| Author plan | [plan template](../templates/plan.md) |
| Plan quality | [plan criteria](../quality-bar.md#plan) |
| Lifecycle | [artifact lifecycle](../spec-stage.md#artifact-lifecycle) |
| Review | [review rules](../review-rules.md) |
