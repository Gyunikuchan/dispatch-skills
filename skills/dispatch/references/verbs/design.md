# Design

No current spec: author one first under [spec authoring](../spec-authoring.md#resolve-and-author).

Follow the [scope round](../grounding.md#phases) rule.

Read the [governing spec](../spec-stage.md#readers-and-document-layers), apply the [shared](../quality-bar.md#shared), [spec](../quality-bar.md#spec) and [design](../quality-bar.md#design) quality criteria, and use the [design template](../templates/design.md): map REQs to components and ordered increments, and record architecture choices as AD entries. Take items from the context maps under [map checks](../grounding.md#check-and-recover), and carry unchanged consumers and parallel implementations into `Architecture & Boundaries` and each increment's `Affected contracts`. Keep user intent in the spec's DEC log, and tentative future-increment hints in the increment's `Grounding leads:`.

Run the [artifact lifecycle](../spec-stage.md#artifact-lifecycle) on the design, binding the spec with it. Present the strategy, increment sequence, risks and the optional `allIncrements: true` opt-in for [design approval](../spec-stage.md#approval). Design-only delivery ends with the reviewed artifact and unresolved concerns.

## Implement an approved design

Deliver every increment in dependency order; the design is done only when each lands. The session that runs an increment lands its own caller commit under [implement](implement.md), so the parent never asks the user to commit. A child sees only its increment, so the parent owns design and user records, decisions and plan approval. Carry earlier outcomes only through each increment's plan and landed commit. Reconcile retained handles before repeating a step, and keep work on refusal or interruption.

1. Run `status show --resume`, then `session seed-increment ... --brief` only for entries whose `action` names it, adding `--parent-model-effort <text>` unless `hostRules` says that a child inherits the parent's model and effort.
2. Run each seeded increment, launching all that are ready in one turn as parallel child orchestrators, because `worktree deliver` serializes their caller commits.
   - **Launch** each `briefPath` under the launch rules of `hostRules`, keep the handle and append `increment:launched`. A model or effort mismatch that the host reports blocks the launch. A reply with `briefRefusal` and no `briefPath` means no brief: fix its `reason`, rerun the seed (it reuses the session) and launch nothing until a `briefPath` returns.
   - **Key** every `increment` append `increment:<id>:<phase>:<attempt>` (`launched`, `completed` or `blocked`; attempt from 1), so that the ledger tracks each attempt across retries and resumes.
   - **Unsafe:** on `increment-unsafe`, wait until the named increments complete or block, then rerun `status show --resume`. Retry a blocked increment the same way, after the user decides.
   - **Takeover:** run a `blocked` increment yourself when the user decides so or the child cannot launch subagents. It is a new attempt number: first append `increment:launched` with its `sessionDir`, so that incompatible increments wait until a later `completed` or `blocked`.
   - The child, or the parent after `blocked`, grounds one coherent plan under [phases](../grounding.md#phases) and uses the same checkpoints.
3. At the plan checkpoint read outcome, changes, criteria, lint warnings and settled review, then adjudicate ([adjudication](../review-rules.md#adjudicate)) each deviation from lint, review or child against settled intent and decisions.
   - A [user gate](../decision-frame.md#user-gate-boundaries), or any disagreement or uncertainty about intent or trade-offs, needs the user's decision first, because the child plans against the design as settled; wait for it before you rule on or implement the affected change.
   - Decline a deviation only when the increment can be met without it, and give an in-scope route.
   - Accept a non-intent design edit within settled intent after the edit checks of the revision protocol, record it in the design session and each active increment session (keeping their edit chains valid), and tell the user. Plan lint binds to the current design hash, so an unlanded increment with a plan then updates its `Approved revision` to that hash as a recorded non-intent plan edit.
   - For plan approval, follow [approval](../spec-stage.md#approval), its edit chain included after each amendment, then continue the same child after any gate clears.
4. After the child's delivery, report and cleanup, read the result and pass its walkthrough link to the user unread: the page is written for people, and reading it costs context. Preserve recoverable state on refusal. After you verify the landed commit and the plan, append `increment:completed` with both; on a blocked reply, `increment:blocked` with the reason. Wait for the landed state before you open the next integration.
5. After the last `increment:completed`, run the design's `## Final Integration` checks at HEAD. On a failed check, fix it under the owning increment's session or report the blocker. When every check passes, append `integrate:final-integration` with `head` (the HEAD you checked), `checks` (the commands you ran) and `outcome: "passed"`; then rerun `status show --resume` and run its `action`, if any.

At a deviation-request or gate-request, reply with the ruling, rationale, bounds, changed references and next action, or take the gate to the user and record their actual quote. On blocked, recover the same session or escalate under existing gates.
