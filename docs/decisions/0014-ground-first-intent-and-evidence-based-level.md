# ADR 0014: Ground-first intent and evidence-based level

- **Status**: Accepted
- **Date**: 2026-10-29
- **Updated**: 2026-12-03
- **Audience**: Maintainers

## Context

Dispatch recommended `plan` or `design` and selected a run level before it understood the problem. Explorers then repeated research already done to make those choices. A spec written from chat alone also lacked a structured round to expose assumptions and open user decisions before planning.

## Decision

The [base layer](../../skills/dispatch/SKILL.md#base-orchestrator-layer) grounds first on every run, with or without a verb: until grounding completes, the orchestrator gives no multi-file answer and proposes no solution, scope or option list. Standalone review is exempt. The level is re-assessed after grounding.

For every new spec, Dispatch grounds the domain from questions in the request and saves the pre-spec map as `<slug>.spec.context.md`. It invokes `grilling` when the host provides it, writes the spec once no decision is open, then confirms stated and assumed intent in grilling's final shared-understanding exchange, so grilling adds no separate confirmation round trip. It recommends `plan` or `design` from the grounded scope assessment in that confirmation. Before authoring a standalone plan or design, Dispatch grounds the confirmed scope in a second round using the spec and pre-spec map. The scope-round explorer writes `<slug>.plan.context.md` or `<slug>.design.context.md` and returns its path, lint status, counts and a delta of added, corrected and removed entries and new Surprises when the pre-spec map exists. An explicit verb stays unless the grounded scope assessment contradicts it. This applies to `review` when no spec exists.

For `plan`, `design` and `implement` runs that author a plan or design, Dispatch critiques the request after grounding so the critique uses verified facts. It checks problem, approach, scope, and cost/risk. The approach lens lays out two or three approach options with a recommendation, where one option is the simplest worth considering and each option states its trade-off, limitation and risk, because options give the user ideas and sharpen the solution. The other lenses present an alternative only when it is materially better on the lens and not worse on intent, so the critique adds no padding. Dispatch asks the user only decisions that grounding cannot answer and states other calls as assumptions in Confirm, so rounds stay few. When `grilling` is available, the critique opens refinement as its first-round premise question; without `grilling`, Confirm carries the critique. If the reply settles a presented alternative, Dispatch updates the canonical spec and its DEC with the user's actual quote, lints the spec, then records `confirm` against the resulting hash; the same reply decides and confirms the intent without an extra exchange.

Dispatch defines two explorer kinds (map and research). Each platform has one utility configuration entry with a required token limit. Each grounding phase uses one map explorer; independent topics use parallel research explorers. Explorers work solo by default and nest conditionally only when a job exceeds the platform token limit. Gaps route to a follow-up to the lead or a research explorer. Map replies carry only path, lint status and counts, with a delta for scope rounds that have a spec-phase baseline. Follow-ups answer inline with cited sources. General explorer routing outside grounding follows [ADR 0015](0015-native-subagent-routing.md). The operational sequence lives in the [spec stage reference](../../skills/dispatch/references/spec-stage.md).

An explicit run level stays in force. Otherwise, Dispatch proposes and records a level after it authors and lints the plan or design, before the first review. The review uses that level; the user confirms a proposed level with artifact approval after review. For a design, record the level before design review and carry it to increment plans. Review or implementation may raise it to `high` and record the change in the ledger, but it never decreases mid-run. `xhigh` and `max` remain user-selected. The level rubric and resolution order live in the [configuration guide](../../skills/dispatch/references/readme/configuration.md#understand-levels-and-pins).

Pre-spec grounding and the post-confirm Scope Round stay separate stages, as do Spec and Plan. Spec refinement introduces requirements and decisions whose repository impact needs rigorous code-level verification before planning, so the Scope Round never collapses into spec authoring. Carrying forward only verified unchanged baseline entries keeps the map complete while freeing the explorer budget for new requirements, local seams, callers and `Not covered` items.

The `brainstorming` skill was rejected as a whole because it repeats grounding, writes a foreign spec, and hands off to another planning flow. Dispatch adopts these upstream elements as spec-stage rules: approach options with a recommendation, text sketches, question admission, the open why question, the short path, grounded playback and the self-check. `grilling` adds clarification while Dispatch keeps canonical artifact ownership.

## Consequences

A standalone plan or design requires one additional explorer turn after confirmation; the scope round writes its phase-named map and sends only the delta to the orchestrator. Premise flaws surface before intent confirmation and plan or design authoring, not at plan or design review. Grounding gives the critique verified facts. Scope and assumptions are checked before planning, and the level follows the artifact that needs reviews. Explorer configuration no longer depends on the level, and the spec template no longer varies by level. Hosts without `grilling` use Confirm for the critique; `delegate run` and standalone `review` resolve the level from the invocation, then the session ledger, then `medium`.
