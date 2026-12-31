# Plan

## 1. Spec and scope grounding

No current spec: run the [spec authoring sequence](../spec-authoring.md#resolve-and-author) first.

Follow the [scope round](../grounding.md#phases) rule.

## 2. Author plan

A writer sees only its slice, so the plan settles what it cannot. Read the [governing spec](../spec-stage.md#readers-and-document-layers), and any governing design, apply the [shared](../quality-bar.md#shared), [spec](../quality-bar.md#spec) and [plan](../quality-bar.md#plan) quality criteria, and use the [plan template](../templates/plan.md). A standalone Parent pins the spec; an increment Parent pins its design increment. Ground the increment with any `Grounding leads:`; the plan owns tactics, so adopt, adapt or discard them without a design amendment. Criteria trace to REQs. State the binding decisions as the plan standard asks.

- **Checks:** a private seam breaks on refactor, so prove behaviour at existing public test seams, or state `Seams: none`. List first the fast checks that each writer can run, with the repository's prose checks when tasks change prose, even those that a later aggregate repeats, because an integration fault costs far more than the repeat. Then list the gates that need every task, each marked integration-only, and no gate that another listed one already runs.
- **Tier:** declare `- Tier: utility` on a well-specified, self-contained task: Changes settle every interface and decision, and checks can catch a miss. Coupled logic and open judgment keep `coding`, since a Utility writer reasons less and a failure costs one escalation.
- **Reach:** pull context from the phase map (and the increment map for an increment plan) under [map checks](../grounding.md#check-and-recover), and search for the readers of each changed shared shape. Carry each verified item to whoever would break or check it: existing test seams and helpers into `Seams:`; unchanged consumers and callers into `Rollback & Blast Radius`; parallel implementations of each changed predicate or contract into the owning task's `Invariants:`. Every file broken by a changed signature (shared fixtures too; writers repair tests they break), or linking to a moved, renamed or removed path or heading, needs an owning task, or it fails only at integration.

## 3. Review, baseline, and approve

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the plan, binding spec, plan and design together. Start the baseline `check run` together with plan review if the host has background commands; a Constraints setup command runs first, in the checkout that `check run --open` returns. Then request plan approval per [approval](../spec-stage.md#approval); when the level's `plan-review` targets are `0`, skip it and report the governing artifacts.
