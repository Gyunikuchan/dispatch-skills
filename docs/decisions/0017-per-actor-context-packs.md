# ADR 0017: Per-actor context packs with byte budgets

- **Status**: Accepted
- **Date**: 2026-11-08
- **Updated**: 2026-12-07
- **Audience**: Maintainers

## Context

Each actor needs a focused context pack containing only the rules for its task. Fragile exact-string replacements, unchecked template placeholders, and reviewers re-reading the rendered `Review Findings & Resolutions` section alongside `### Settled in earlier rounds` risked silent drift and duplicate context.

## Decision

- **Audience-tagged quality bar:** Each actor-facing quality rule has one canonical home in [`quality-bar.md`](../../skills/dispatch/references/templates/quality-bar.md) and declares its audience via `<!-- for: ... -->` tags (`code`, `plan`, `design`, `writer`, `cleanup`, `explorer`, `verifier`, `all`, plus `author` for human/orchestrator file readers). Selection validates expected tag counts fail-closed so an unknown consumer, unknown tag, or count mismatch throws rather than emitting unfiltered text.
- **One orchestrator-side home per rule:** A normative orchestrator rule has one home: the reference its actor loads at the step where it applies. Toolkit behaviour lives in `toolkit.md`, gates in `decision-frame.md`, roles in the `SKILL.md` role table, and verb steps in that verb's guide. Other orchestrator sites link to that home. A template or quality-bar section the toolkit renders into a brief or prompt is that actor's own home, so it stays self-contained.
- **Single-source review tags and stripped inputs:** Review tags come from one per-kind allowlist (`REVIEW_TAGS_BY_KIND` in `domain/report.ts`), checked against rendered quality families plus `standards` and `adjacent`. Plan and design reviewers read governed text from `.state/reviews/<review>/round-<n>.input.md` with `Review Findings & Resolutions` stripped so `### Settled in earlier rounds` is the single source of prior rulings.
- **Self-contained rendered briefs:** The toolkit renders writer, explorer, `fix-review-lite`, `test-cleanup`, and [runtime verifier](../../skills/dispatch/references/templates/verifier-brief.md) briefs under `.state/briefs/` after validating all required placeholders, with no unresolved relative links.
- **Writer plan slice:** A writer brief embeds `## At a Glance`, `## Key Interfaces & Data` and `## Constraints` of the governed plan verbatim, then the Task Map header and the authored rows of the task, its direct prerequisites and its direct dependents (`writerPlanContext` in `domain/plan-parse.ts`). Background, Key Decisions & Assumptions and Out of Scope hold planner rationale and stay out, so a plan states a writer-binding decision in `Constraints` or the task's `Invariants:` ([plan template](../../skills/dispatch/references/templates/plan.md)). The brief sends a writer to the whole plan only when a constraint, overlap or invariant names something outside the slice.
- **Lean writer bar:** The `writer` quality projection drops the review-time `operability` family (deployment and observability; a writer owns no runtime surface). It keeps `intent`, the one writer-facing rule against gold-plating and format change, `performance` and `usability`, which a writer can prevent, and every other family. Review projections do not change.
- **Verifier test scope:** `brief verifier` takes `testEdits`, a JSON boolean that defaults to `false`; any other value, the strings `"true"` and `"false"` included, refuses `invalid-input`. The call value is a ceiling: a lane gets test scope only when the call and its assignment lane are both `true`, and the single-verifier brief takes the call value. The tool never reads focus text for test permission. A slot with `testEdits: false` renders an explicit no-test-edits sentence that overrides any focus text and drops the `testing` quality section; `true` keeps the test write scope and the testing bar. [`verify.md`](../../skills/dispatch/references/verbs/verify.md) step 3 maps cases to the call value. Windows shell rules reach the verifier brief through the `verifier` role of `renderDispatchRules`; only the `windows.md` encoding block carries that tag.
- **Step reads and byte budgets:** Each verb guide declares a `| Step | Reads |` table with one relative link per step so the orchestrator loads only the current step's reference (e.g., [review-fixes.md](../../skills/dispatch/references/review-fixes.md) loads only when accepted fixes run). The [structural targets test](../../tests/integration/structural-targets.test.ts) enforces per-step, `SKILL.md`, and per-actor pack byte budgets, and [`path-bytes.ts`](../../scripts/path-bytes.ts) tracks representative must-load reads and link declarations across verbs.
- **Ceilings as consolidation hints:** Structural ceilings require cutting or consolidating first; a genuine new behavior or rule that every branch needs may raise a ceiling without user authorization when the reason is recorded beside the ceiling and reported in the handoff (duplicates never justify a raise).

## Consequences

Delegate and subagent packs render deterministically from one canonical rule source under fail-closed byte budgets, and reviewers never re-read duplicate findings history.
