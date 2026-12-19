# Design

Use `design` when a change crosses components, has migration or rollback concerns, or needs several ordered increments.

Dispatch first grounds the request, settles the governing spec and asks you to confirm its exact contents before strategy authoring at every level. You also approve the design before implementation, unless your `plan-review` target for the level is `0` (the sample sets `low` to `0`); then it is shown at handoff. The spec owns intent and your decisions. The design owns architecture and delivery increments and maps spec requirements to both. Increment plans own tactics, and implementation writers choose routine code mechanics. See [document layers](concepts.md#spec-design-and-plan).

If a review question changes intent, your host updates the spec and returns to design authoring or revision. Approve the revised design before its dependent increment plans resume; completed work and review history remain available.

Optional, advisory `Grounding leads:` carry tentative hints for planners to verify during increment grounding.

## What happens

Dispatch helps shape a design and delivery outline, with reviews selected by your configuration. You review the resulting design and settle its decisions before asking Dispatch to implement it.

### Flow at a glance

```mermaid
flowchart TD
    User(["👤 Outcome + constraints"]) --> Ground["🔍 Ground the codebase<br/>(explorers)"]
    Ground --> Spec["📄 Spec<br/>✋ you confirm"]
    Spec --> Draft["🗺️ Design"]
    Draft --> Increments["🧩 Ordered increment graph"]
    Increments --> Lint["🔍 Design lint"]
    Lint --> Review["⚡ Multi-platform design review"]
    Review --> Fix["🔧 Verified fixes"]
    Fix --> Settled{"🔄 Settled?"}
    Settled -->|Findings remain| Review
    Settled -->|Decision needed| User
    Settled -->|Yes| Gate{"✋ You approve the design<br/>(unless config skips it)"}
    Gate --> Next["▶️ implement: design path"]
```

## How to use it

Describe the outcome and the important constraints. For example:

```text
/dispatch design: Migrate billing from mutable balances to a ledger
/dispatch implement: <approved design path>
```

The first command develops and reviews the design. After you approve it, pass its path to `implement` to deliver the increments in order.

## Deliver the increments

After you approve the design, `implement` runs each increment in its own retained session. Your host agent works from `status show --resume` on the design session, which lists the increments that are ready, active, blocked or missing:

1. **Seed:** `session seed-increment` creates the increment session, carrying over the design session's spec, level and your spec confirmation. After an interruption it reuses the session it already made.
2. **Brief:** The same `session seed-increment --brief` call writes the child orchestrator's brief from the design session and the design, so the host fills in no values by hand (a host that does not inherit the parent's model and effort adds `--parent-model-effort`). If the brief cannot render, the seed still holds and the reply says why; rerun the call to retry.
3. **Track:** The host records each increment as launched, completed (with its landed commit and walkthrough) or blocked in the design ledger, so a resumed run knows where it stopped. A blocked increment waits for your decision and never holds back the others.
4. **Final integration:** After the last increment completes, the host runs the design's `## Final Integration` checks at HEAD and records the passing `final-integration` result. Until then `status show --resume` reports `final-integration-pending`; with diagnostics on, the design report then covers every completed increment session.

Increments that do not depend on each other run in parallel only when each one's `Parallel with` field admits the other and neither lists the other in `Conflicts with`; an increment whose field is unreadable waits for it, and an omitted `Conflicts with` reads as `none`. Delivery serializes the caller commits. The all-increments opt-in on your design approval lets the host approve each increment plan for you; it covers nothing else. See [`status show`](../toolkit.md#status-show) for the exact safety rule and resume routes, and [Troubleshooting](troubleshooting.md#find-and-resume-a-retained-session) if a run stops.

## Choose between design and plan

Use [plan](plan.md) when the change can be delivered and verified as one coherent unit. Use design when the work needs an ordered delivery outline.
