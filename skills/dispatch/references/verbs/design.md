# Design

No current spec: author one first under [spec authoring](../spec-authoring.md#resolve-and-author).

Follow the [scope round](../grounding.md#scope-round) rule.

Apply the [shared](../templates/quality-bar.md#shared), [spec](../templates/quality-bar.md#spec) and [design](../templates/quality-bar.md#design) quality criteria when authoring. Resolve and read the [governing spec](../spec-stage.md#readers-and-document-layers). Author the strategy with the [design template](../templates/design.md): map REQs to components and ordered increments; record architecture choices as AD entries. Take items from the context maps under [map checks](../grounding.md#check-and-recover). Carry unchanged consumers and parallel implementations into `Architecture & Boundaries` and each increment's `Affected contracts`. Keep user intent in the spec's DEC log. Put tentative future-increment hints in the increment's `Grounding leads:`.

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the design; bind the spec and design and set the level before design review. Present the strategy, increment sequence and risks for user approval; record that decision with a design-only approval, never a plan approval tuple. Design-only delivery ends with the reviewed artifact and unresolved concerns.

## Implement an approved design

Deliver every increment in dependency order, finishing only when each lands. The session that runs an increment lands its own caller commit under [implement](implement.md); the `allIncrements` opt-in, recorded on that approval, authorizes the parent's increment plan approvals only, and the parent never asks the user to commit. The parent owns design and user records, decisions and plan approval. Carry earlier outcomes only through their walkthroughs. Resume with `status show --resume`; reconcile retained handles before repeating any step; retain work on refusal or interruption.

1. Run `status show --resume`; run `session seed-increment ... --brief` only for entries whose `action` names it, adding `--parent-model-effort <text>` only on hosts that do not [inherit model and effort](../platforms.md#child-orchestrators). Ready increments that `increment-ready` lists may run as parallel child orchestrators; `worktree deliver` serializes their caller commits.
2. Launch the [`briefPath`](../toolkit.md#session-seed-increment) that step 1 returned as a child orchestrator under [child orchestrators](../platforms.md#child-orchestrators), keep the handle and append `increment:launched`. A reply with `briefRefusal` and no `briefPath` means no brief: fix its `reason`, rerun the seed (it reuses the session) and launch nothing until a `briefPath` returns. Key every `increment` append `increment:<id>:<phase>:<attempt>`, attempt from 1. On `increment-unsafe`, wait until the named increments complete or block, then rerun `status show --resume`; retry a blocked increment the same way after the user decides. On `blocked`, run the increment in its session and append `increment:launched` with its `sessionDir` first, so incompatible increments wait; a later `completed` or `blocked` clears it. The child, or the parent after `blocked`, grounds one coherent plan under [design increments](../grounding.md#design-increments) and uses the same checkpoints.
3. At the plan checkpoint read outcome, changes, criteria, lint warnings and settled review. Adjudicate deviations from lint, review or child against settled intent and decisions. Before accepting or declining a deviation, obtain a user decision for any change of intent or settled decision, any disagreement or uncertainty about intent or trade-offs, or another [user gate](../decision-frame.md#user-gate-boundaries). Wait for that decision before ruling on or implementing the affected change. Accept non-intent design edits within settled intent, record them in both sessions and tell the user. Decline only when the increment can be met without the deviation, and give an in-scope route. Apply current approval tuple and edit-chain rules after amendments. Under the `allIncrements` opt-in, append the child's plan approval as `by: "orchestrator"` with `delegatedFrom` and the user's design quote; otherwise obtain user approval when its `plan-review` targets are not `0`, per [spec stage](../spec-stage.md#approval). Continue the same child after any gate clears.
4. After delivery, report and cleanup, read the result and walkthrough. Preserve recoverable state on refusal. After verifying walkthrough and landed commit, append `increment:completed` with both; on a blocked reply, `increment:blocked` with the reason. Wait for the landed state before opening the next integration.
5. After the last `increment:completed`, run the design's `## Final Integration` checks at HEAD. On a failed check, fix it under the owning increment's session or report the blocker. When every check passes, append `integrate:final-integration` with `head` (the HEAD you checked), `checks` (the commands you ran) and `outcome: "passed"`; then rerun `status show --resume` and run its `action`, if any.

At a deviation-request or gate-request, reply with the ruling, rationale, bounds, changed references and next action, or take the gate to the user and record their actual quote. On blocked, recover the same session or escalate under existing gates.

## Step reads

| Step | Reads |
| --- | --- |
| Spec, only when absent | [spec authoring](../spec-authoring.md#resolve-and-author) |
| Scope round | [scope round](../grounding.md#scope-round) |
| Author strategy | [design template](../templates/design.md) |
| Design quality | [design criteria](../templates/quality-bar.md#design) |
| Lifecycle | [artifact lifecycle](../spec-stage.md#artifact-lifecycle) |
| Review | [review rules](../review-rules.md) |
