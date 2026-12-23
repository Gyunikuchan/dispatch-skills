# Plan

Use `plan` when the change can be delivered and verified as one coherent unit.

Dispatch first grounds the request, settles a governing spec and asks you to confirm its exact contents before plan authoring at every level. You also approve the resulting plan before implementation, unless your `plan-review` target for the level is `0` (the sample sets `low` to `0`); then Dispatch proceeds after spec confirmation and shows the plan at handoff. A standalone plan pins that spec version; an increment plan names its governing design increment, and the design pins the spec. Each success criterion names the spec requirements it proves. See [document layers](concepts.md#spec-design-and-plan).

If intent changes during standalone planning, the host updates the spec and returns to plan authoring. A stale increment plan needs design revision first. Approve the new spec contents where required before authoring continues; older approval does not cover a changed version.

## What happens

Dispatch helps identify the outcomes, affected files, prerequisites, and verification steps, then runs the plan review and fix rounds enabled by your level's `plan-review` policy. A level with zero `targets` or `rounds` skips plan review; only zero `targets` also skips your approval. Dispatch asks for your approval while the review still runs and starts the plan's checks as a baseline. The plan may still receive review fixes after you approve: fixes that keep your intent are reported to you, and any other change asks again. Read the settled plan and its verification commands, then run `implement` to begin.

### Flow at a glance

```mermaid
flowchart TD
    User(["👤 One coherent change"]) --> Ground["🔍 Ground the codebase<br/>(explorers)"]
    Ground --> Spec["📄 Spec<br/>✋ you confirm"]
    Spec --> Plan["📝 Plan: tasks, outcomes,<br/>files, criteria, checks"]
    Plan --> Graph["🧩 Task prerequisite graph"]
    Graph --> Lint["🔍 Plan lint"]
    Lint --> Review["⚡ Multi-platform plan review"]
    Lint --> Gate{"✋ You approve the plan<br/>(unless config skips it)"}
    Review --> Fix["🔧 Verified fixes"]
    Fix --> Settled{"🔄 Settled?"}
    Settled -->|Findings remain| Review
    Settled -->|Decision needed| User
    Settled -->|Yes| Next["▶️ implement: plan path"]
    Gate --> Next
```

## How to use it

Describe the behavior you want, its constraints, and how you will know it is complete.

```text
/dispatch plan: Add idempotency keys to webhook delivery
/dispatch review: <path/to/change.plan.md>
/dispatch implement: <settled plan path>
```

The separate review command is an optional additional pass; `.plan.md` lets Dispatch infer that the target is a plan. For work that needs ordered delivery increments, use [design](design.md) instead.
