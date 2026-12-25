# Plan

No current spec: run the [spec authoring sequence](../spec-authoring.md#resolve-and-author) first.

Follow the [scope round](../grounding.md#phases) rule.

Apply the [shared](../quality-bar.md#shared), [spec](../quality-bar.md#spec) and [plan](../quality-bar.md#plan) quality criteria when authoring. Resolve and read the [governing spec](../spec-stage.md#readers-and-document-layers), plus the governing design when present. Use the [plan template](../templates/plan.md). A standalone Parent pins the spec; an increment Parent pins its design increment. Ground the increment with any `Grounding leads:`; the plan owns tactics, so adopt, adapt or discard them without a design amendment. Criteria trace to REQs. State the binding decisions as the plan standard asks.

A slow gate taxes every writer and a private seam breaks on refactor, so prove behaviour at existing public test seams, or state `Seams: none`. In the command list, put the fast checks that each writer can run first, then the gates that need every task, and mark each of those integration-only in `### Constraints`: writers skip it and `check run` still proves it. List no sub-check that a listed aggregate command already runs, because `check run` would run it twice.

Declare `- Tier: utility` on a well-specified, self-contained task: Changes settle every interface and decision; checks can catch a miss. Coupled logic and open judgment keep `coding` (a Utility writer reasons less). A failure costs one escalation.

When the phase context map exists, take items from it and, for an increment plan, increment-local items from its increment map. A stale item misleads every task, so apply [map checks](../grounding.md#check-and-recover) to these sources. A writer sees only its slice of the plan, so carry each verified item to where it reaches whoever would break or check it: existing test seams and helpers into `Seams:`; unchanged consumers and callers into `Rollback & Blast Radius`; parallel implementations of each changed predicate or contract into the owning task's `Invariants:`. Each file that a changed signature breaks, tests and fixtures included, or that links to a path or heading that the plan moves, renames or removes, needs an owning task, or it fails only at integration.

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the plan; bind the complete spec/plan/design set, and review the semantic gaps that its `lintWarnings` name. Together with plan review ([review rules](../review-rules.md)), start the baseline `check run` where the host has background commands, and request plan approval unless [approval](../spec-stage.md#approval) puts review first. A setup command that Constraints names runs first, in the checkout that `check run --open` returns.
