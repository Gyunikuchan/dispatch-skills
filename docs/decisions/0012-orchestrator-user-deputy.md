# ADR 0012: Orchestrator as user deputy

- **Status**: Accepted
- **Date**: 2026-10-18
- **Updated**: 2026-12-31
- **Audience**: Maintainers

## Context

Unverified delegate claims and routine coordination decisions add work and review fatigue for the user. The orchestrator needs a clear boundary between facts that it adjudicates and decisions that need user authority.

One design invocation delivers every increment through parent and child orchestrators, so a plan approval per increment would stop the run at each one, and a child's deviation request needs a ruling.

## Decision

- **Deputy boundary:** The orchestrator acts as the user's executive deputy. It verifies claims against governing intent and actual artifacts, resolves technical trade-offs within approved scope and escalates material decisions. Delegate findings are evidence to assess, not votes. The [Decision Frame](../../skills/dispatch/references/decision-frame.md) owns the escalation form and the [user gates](../../skills/dispatch/references/decision-frame.md#user-gate-boundaries).
- **Authorization is the user's words:** Autonomous adjudication never authorizes an invented approval or a change to user intent.
- **Deviation ruling:** A REQ deviation that keeps the stated outcome, is the smallest measured fix and is reversible is an orchestrator ruling, not a spec edit and not a user gate ([user gates](../../skills/dispatch/references/decision-frame.md#user-gate-boundaries)).
- **Unasked changes go to the user:** A change that users or callers would notice and that no REQ or DEC needs is the user's to keep or undo ([adjudication](../../skills/dispatch/references/review-rules.md#adjudicate)). The earlier rule flagged only added behaviour, exempted refactors and removed what it found without a question. In one host repository, a commit about error messages also deleted saved data on a failed load; later refactors kept that, and the user found it months later. Only the user's words, a REQ or a DEC count as settled, because an agent finds its own change sensible. Rejected, as they add noise: a new finding tag, reopening plan decisions in code review, and exempting these findings from the severity rubric. The remaining gap: code review does not question behaviour that a plan adds and plan review misses.
- **All-increments opt-in:** At design approval the user may approve all increment plans at once ([approval](../../skills/dispatch/references/spec-stage.md#approval)). The trade: the per-increment plan gates give way to parent adjudication, with accepted deviations reported without blocking. The opt-in covers plan approval only.
- **Parent adjudicates deviations:** A deviation from the design increment is not a fault, and the parent rules on it ([design loop](../../skills/dispatch/references/verbs/design.md#implement-an-approved-design)). A deviation that the parent and every reviewer miss is implemented, because the toolkit checks paths, not behaviour.
- **The instruction is the control:** No toolkit or parent check can stop a child from recording a user decision, because parent and child share one file system. The child is instructed never to ask the user and never to append a `by: "user"` or approval record. A child that asks the user is visible in the final report and the Git log.
- **Scripts are a spine, not a cage:** Add a check only when it prevents a likely, costly fault that instructions and review cannot; prefer trust in an instructed agent. A check warns and lets the agent decide, and blocks only to protect a user gate or to prevent loss of work. For example, a plan path outside its increment warns for a plan pinned through `Parent:` and blocks for a plan bound to its design. Delivery refuses `commit-differs` when a hook changes the landed commit, because that content was not checked; hook edits outside the delivered paths stay undetected.

## Consequences

The user gets fewer routine questions and better evidence for material choices. The orchestrator carries the cost of investigation and adjudication.
