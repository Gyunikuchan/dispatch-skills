# Architecture Decision Records

Active ADRs record long-term rationale for maintainers. Operational rules live in `skills/dispatch/references/`.

## Governance & Workflow

| ADR | Title | Scope |
| --- | --- | --- |
| [0001](0001-strict-dispatch-config-format.md) | Strict dispatch config format | Config schema, fallback rules, and strict validation. |
| [0008](0008-task-based-plans-and-bounded-parallel-writers.md) | Task-based plans and bounded parallel writers | Task outcomes, bounded writer authority, and parallel writer limits. |
| [0010](0010-canonical-session-intent.md) | Session artifacts, canonical intent, and layered governing documents | Session layout, layered specs/designs/plans, and approval traceability. |
| [0012](0012-orchestrator-user-deputy.md) | Orchestrator as user deputy | Boundary between orchestrator rulings and user gates. |
| [0014](0014-ground-first-intent-and-evidence-based-level.md) | Ground-first intent and evidence-based level | Grounding before recommendations, level selection, and specs. |
| [0015](0015-subagent-routing-and-dispatch-rules.md) | Subagent routing and single-sourced dispatch rules | Capability tiers, where implement cost goes, role-tagged dispatch rules, explorer nesting, and native voices. |
| [0023](0023-terminology-and-platform-alignment.md) | Terminology and platform alignment | Canonical glossary terms across docs, flags, payloads, and modules. |
| [0028](0028-increments-run-in-the-orchestrator.md) | Design increments run in the orchestrator | Why child orchestrators were removed, with the measurements and rejected fixes. |

## Reviews & Quality Bar

| ADR | Title | Scope |
| --- | --- | --- |
| [0005](0005-review-rounds-policy.md) | Review rounds, context, and confirmation policy | Spec-first reviews, round caps, adjudication, lite review, and step-back. |
| [0009](0009-quality-bar-and-context-packs.md) | Shared quality bar, host-rule precedence and per-actor context packs | Shared criteria, proportionality, testing rules, and byte budgets. |

## Toolkit & Storage

| ADR | Title | Scope |
| --- | --- | --- |
| [0013](0013-toolkit-and-ledger.md) | Deterministic toolkit, append-only ledger, and advisory step hints | Toolkit CLI, generated contracts, ledger authority, worktrees, and delivery. |
| [0025](0025-session-database.md) | Per-session SQLite store | Atomic SQLite storage, transactions, and session leases. |

## Runners & Verification

| ADR | Title | Scope |
| --- | --- | --- |
| [0018](0018-verification-stage-order-and-naming.md) | Verification stage order and naming | Check runs, runtime verification order, and pre-delivery gates. |
| [0021](0021-provider-runner-lifecycle.md) | Provider runner lifecycle | Resume/failover, wrap-up stops, and OpenCode private launches. |
| [0026](0026-e2e-budget-and-verified-fakes.md) | E2E wall budget and verified fakes | E2E runtime budget and contract tests for fakes. |

## Diagnostics & Walkthroughs

| ADR | Title | Scope |
| --- | --- | --- |
| [0019](0019-diagnostics-and-cost-estimates.md) | Diagnostics report, cost estimates and diagnostics.json | Cost pricing tiers, usage reconciliation, and `diagnostics.json`. |
| [0027](0027-portable-html-walkthrough.md) | Portable HTML walkthrough for human reviewers | Self-contained HTML walkthrough, recorded proof, and post-delivery updates. |

## Absorbed ADRs

Numbering is non-contiguous because later records absorbed these ADRs (per their `- **Absorbs**:` headers):

- **0017** (per-actor context packs with byte budgets) -> [0009](0009-quality-bar-and-context-packs.md)
- **0020** (`diagnostics.json`) -> [0019](0019-diagnostics-and-cost-estimates.md)
- **0022** (single-sourced delegation brief) -> [0015](0015-subagent-routing-and-dispatch-rules.md)
- **0024** -> split across [0009](0009-quality-bar-and-context-packs.md) (principle-guide contracts), [0010](0010-canonical-session-intent.md) (fail-closed lint and traceability), [0013](0013-toolkit-and-ledger.md) (increment records, plan normalization, contract-or-cache, shared pure modules), and [0018](0018-verification-stage-order-and-naming.md) (verification re-check, pre-delivery gates, evidence-backed proof)
