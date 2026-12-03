# Plan

No current spec: run the [spec authoring sequence](../spec-authoring.md#resolve-and-author) (ground, refine, author, confirm) first.

Follow the [scope round](../grounding.md#scope-round) rule.

Apply the [shared](../templates/quality-bar.md#shared), [spec](../templates/quality-bar.md#spec), [plan](../templates/quality-bar.md#plan), [testing](../templates/quality-bar.md#testing) quality criteria when authoring. Resolve and read the [governing spec](../spec-stage.md#readers-and-document-layers), plus the governing design when present. Use the [plan template](../templates/plan.md). When lint reports a code, read its [field note](../templates/plan-field-notes.md). A standalone Parent pins the spec; an increment Parent pins its design increment. Before writing an increment plan, [ground the increment](../grounding.md#design-increments) with any `Grounding leads:`. Adopt, adapt or discard them without a design amendment. Criteria trace to REQs. Bind decisions per the plan standard and leave routine choices to writers; keep external-format and absence claims within the shared evidence rule.

Define task outcomes, a prerequisite graph, file ownership, criterion assignments and exact verification commands. Check producer/consumer interfaces before claiming independence. Put fast affected-file checks in Automated Tests and broad or slow gates in criterion Check commands. Choose existing public test seams; use `Seams: none` when none applies. When the phase context map exists, take items from the context maps; for an increment plan, also take increment-local items from its increment map. Apply [map checks](../grounding.md#check-and-recover) to these sources. Carry verified items: existing test seams and helpers into `Seams:`; unchanged consumers and callers into `Rollback & Blast Radius`; parallel implementations of each changed predicate or contract into the owning task's `Invariants:`. Copy an item only after confirming it at source.

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the plan; bind the complete spec/plan/design set, and review semantic gaps when lint reports only warnings.

When findings in one requirement or area recur after an accepted fix, follow the [step-back procedure](../review-rules.md#step-back-procedure).

## Step reads

| Step | Reads |
| --- | --- |
| Spec, only when absent | [spec authoring](../spec-authoring.md#resolve-and-author) |
| Scope round | [scope round](../grounding.md#scope-round) |
| Author plan | [plan template](../templates/plan.md) |
| Plan quality | [plan criteria](../templates/quality-bar.md#plan) |
| Lint code, only when reported | [field notes](../templates/plan-field-notes.md) |
| Lifecycle | [artifact lifecycle](../spec-stage.md#artifact-lifecycle) |
| Review | [review rules](../review-rules.md) |
