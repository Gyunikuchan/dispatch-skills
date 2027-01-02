# Plan

## 1. Spec and scope grounding

No current spec: run [spec authoring](../spec-authoring.md#resolve-and-author) first. Follow the [scope round](../grounding.md#phases).

## 2. Author plan

A writer sees only its slice, so the plan settles what it cannot. Read the [governing spec](../spec-stage.md#readers-and-document-layers) and any design, apply [shared](../quality-bar.md#shared), [spec](../quality-bar.md#spec) and [plan](../quality-bar.md#plan), and use the [plan template](../templates/plan.md). Standalone `Parent` pins the spec; increment `Parent` pins its design increment. Ground increments with `Grounding leads:`; tactics belong to the plan, so adopt, adapt or discard leads without a design amendment. Trace criteria to REQs and record binding decisions as the plan bar asks.

- **Checks:** prove behaviour at existing public test seams (private seams break on refactor), or state `Seams: none`. List writer-runnable fast checks first—including prose checks when tasks edit prose—even if a later aggregate repeats them, since integration faults cost far more. List integration-only gates last, omitting any already run by another listed gate.
- **Tier:** set `- Tier: utility` only when Changes settle every interface/decision and checks catch misses; coupled logic or open judgment keeps `coding` (a `utility` failure costs an escalation).
- **Reach:** pull verified items from the phase (and increment) map under [map checks](../grounding.md#check-and-recover) and search readers of changed shared shapes. Place seams/helpers in `Seams:`, unchanged consumers in `Rollback & Blast Radius`, and parallel implementations of changed predicates/contracts in the owning task's `Invariants:`. Give every file broken by a changed signature (shared fixtures included) or linking a moved/renamed/removed path or heading an owning task, or integration fails.

## 3. Review, baseline, and approve

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the plan, binding spec, plan and design together. Per [approval](../spec-stage.md#approval), where the host supports background commands, overlap `review run`, background baseline `check run` (run any `Constraints` setup command first in the `check run --open` checkout), and plan approval in one turn; otherwise finish review first. When the level's `plan-review` targets are `0`, skip approval (and review) and report the governing artifacts.
