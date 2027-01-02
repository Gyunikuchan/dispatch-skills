# ADR 0010: Session artifacts, canonical intent, and layered governing documents

- **Status**: Accepted
- **Date**: 2026-10-16
- **Updated**: 2027-01-02
- **Absorbs**: ADR 0024 (fail-closed lint and traceability)
- **Audience**: Maintainers

## Context

Scattering temporary files across the repository or moving sessions to OS temp complicates recovery and creates competing authorities. Similarly, repeating intent and decisions across chat, designs, and plans causes layers to drift, while a single shared decision log would churn upstream spec hashes during tactical planning.

## Decision

### Session artifact governance

Keep human deliverables (`.spec.md`, `.design.md`, `.plan.md`, context maps, and the [HTML walkthrough](0027-portable-html-walkthrough.md)) and machine evidence (`session.db`, `.state/`) together in one authoritative workspace session folder (`.scratch/dispatch-skills/<session>/`), identified in the handoff and retained until deliberate cleanup. An existing resolved spec keeps its path rather than copying into the session.

### Layered governing documents

Governing documents follow a strict hierarchy where each downstream layer cites upstream IDs (`REQ-<n>`, `DEC-<n>`, `AD-<n>`) instead of copying their content:

| Layer | Owns | Upstream relationship |
| --- | --- | --- |
| **Spec** | Why/what, `REQ` acceptance, non-goals, constraints, user-made `DEC`s, discussion, and open questions | Canonical intent owner ([spec template](../../skills/dispatch/references/templates/spec.md)) |
| **Design** (optional) | Strategy, `REQ`-to-component mapping, architecture/boundaries, architectural decisions (`AD`), risk/operations, increment graph, and optional advisory `Grounding leads:` | Pins direct spec path and `sha256` `Parent:` |
| **Plan** | Code background, tactical decisions, Task Map, scoped file changes, criteria (`SC<n>` tracing to `REQ-<n>`), verification, and rollback ([ADR 0008](0008-task-based-plans-and-bounded-parallel-writers.md)) | Pins direct spec (or design increment `Parent:` with transitive spec resolution) |
| **Implementation & Walkthrough** | Code, routine writer choices, and post-execution record of delivered behavior, criterion evidence, deviations, and review resolutions; the walkthrough is a [page for people](0027-portable-html-walkthrough.md), not a source for agents | Follows plan scope and criteria |

### Identity, approval, and readers

- **Canonical hashing:** Artifact identity uses the formatting-tolerant canonical SHA-256 hash from [`lint run`](../../skills/dispatch/references/toolkit.md#lint-run) (excluding generated `Review Findings & Resolutions` sections).
- **Settlement and approval:** Settle governing intent before `design`, `plan`, `implement`, or `review` (the base layer and `delegate run` need no spec). Confirm new-spec intent at every level before planning. At every level whose `plan-review` targets entry is not `0`, implementation requires a user-quoted approval tuple binding spec, plan, and optional design hashes ([spec operation](../../skills/dispatch/references/spec-stage.md)).
- **Approval beside plan review:** A plan's approval is asked in the turn that starts its review and covers later non-intent edits, so accepted review fixes are reported without a wait; for a design, an increment plan or a host without background commands, approval still follows the review. Why: the user's wait and plan review ran one after the other in the sampled runs, and overlapping them risks no rework because writers still wait for the settled review ([ADR 0013](0013-toolkit-and-ledger.md)). The cost is that the user reads a draft that review may still change. Rejected: starting independent writers during review, and starting code review beside the full checks (both build or review on work that may still change).
- **Readers and review:** Authors and reviewers read the full governing spec so material decisions are never lost to summarization; writers read a small spec whole and a larger one in the sections their brief names, plus shared plan context and their assigned task ([ADR 0009](0009-quality-bar-and-context-packs.md), [review rules](../../skills/dispatch/references/review-rules.md#adjudicate), [ADR 0005](0005-review-rounds-policy.md)). The spec holds a paraphrase for quick reading and, folded, the user's quoted ask to check it against; reviewers get the intent from the spec alone, because a pasted copy was read twice. The quotes come from any stage and are those that the work can be checked against. Whether intent changed is not the test, because the host agent judges that from the same reading that the quote must check: a reason that a user gave during planning reached reviewers only as a paraphrase. A kept reason also covers what no requirement lists: one plan review used such a quote to catch an unasked label change. Rejected: quoting every message (most are assents that each reader pays for) and quoting later messages only when intent changes.
- **In-place revision:** Edit canonical artifacts in place and append a ledger `edit` record ([toolkit](../../skills/dispatch/references/toolkit.md#edit)). Non-intent edits extend an approved chain; intent edits require a recorded user quote, a new spec `confirm`, and a new approval tuple where applicable ([revision protocol](../../skills/dispatch/references/spec-stage.md#revision-protocol)).

### Fail-closed lint and traceability

Why: reviewers must not launch on broken artifacts, because a multi-reviewer round is spent on an artifact that cannot pass lint. [`lint run`](../../skills/dispatch/references/toolkit.md#lint-run) owns the codes.

- **Structural design defects refuse.** A structural defect in a design is an error, not a warning.
- **A design cites every governing REQ.**
- **A design-bound plan is checked against its increment only.** It answers for the REQs, paths and contracts of that increment, not for the whole spec.
- **Citations must resolve.** An invalid repo-relative `path:line` or `path:start-end` in governed prose fails `lint run` and `review run`.
- **`review run` refuses `lint-errors` before it takes a snapshot.**

Rejected: warning-only traceability at `review run` (it burns multi-reviewer rounds on broken artifacts).

## Consequences

Deliverables and evidence stay recoverable in one workspace session, and intent remains durable and hash-bound across layers without upstream hash churn during tactical edits. Full-spec reads and explicit ID tracing trade reading tokens for shared authority.
