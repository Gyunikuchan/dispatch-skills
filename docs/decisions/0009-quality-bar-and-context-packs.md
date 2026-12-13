# ADR 0009: Shared quality bar, host-rule precedence and per-actor context packs

- **Status**: Accepted
- **Date**: 2026-10-15
- **Updated**: 2026-12-13
- **Audience**: Maintainers
- **Absorbs**: ADR 0017 (per-actor context packs with byte budgets)

## Context

Writers and reviewers need the same quality criteria before work starts; reviewer-only rules create avoidable fix rounds. Unclear precedence lets Dispatch defaults conflict with deliberate host conventions.

Each actor also needs a focused context pack that holds only the rules for its task. Fragile exact-string replacements, unchecked template placeholders, and reviewers re-reading the rendered `Review Findings & Resolutions` section beside `### Settled in earlier rounds` risked silent drift and duplicate context.

## Decision

### One quality bar, host rules first

Keep shared, code, plan and design criteria in one [quality bar](../../skills/dispatch/references/templates/quality-bar.md). Prompts and authoring guidance point to the applicable criteria rather than keep separate copies.

The bar's `- Precedence:` and `- Form` bullets state one order per kind of rule. Substance (correctness, robustness, security, the simplicity floor) follows host rules, then the bar. Form (naming style, structure, idioms, error-handling pattern) follows host rules, then established surrounding or similar code, then the bar. Why: the bar's defaults for form would otherwise override local style, which breaks consistency in the host repository and contradicts the reviewer rule that a pattern matching local convention is no finding. A writer follows a defective convention within scope and reports it once. Host precedence does not expand approved scope or relax write, verification and safety boundaries. Writers report conflicts between host rules and their brief for adjudication. Reviewers assess work against applicable host rules instead of flagging each compliant instance against a Dispatch default.

Keep the writer execution protocol in the [writer brief](../../skills/dispatch/references/templates/writer-brief.md) and [implementation reference](../../skills/dispatch/references/verbs/implement.md), and repository test entrypoints and storage guidance in [AGENTS.md](../../AGENTS.md). The quality bar owns quality criteria, not execution machinery.

### Proportionality

The quality bar holds one `- Proportionality:` bullet, the single home of when defensive work earns its place; it absorbed the former New-mechanism bar and the reliability family's unconditional "cover reachable failure states, fail closed" rule, so no other bullet requires failure handling without the harm-versus-cost test: a guard, fallback, refusal or validation branch is warranted when a reachable caller or input triggers the state and the expected harm exceeds its cost in code, tests, states and reading; test retention follows the [testing bar](../../skills/dispatch/references/templates/quality-bar.md#testing). Why: each guard is permanent reading and maintenance cost and a new surface for review findings, so an unconditional "handle every failing state" rule grows the code it meant to harden. Keep validation at trust boundaries (attacker-controlled input there is reachable) and the simplicity-floor protections; omit handling for guarantees that internal callers, types or validated input already give, and for states no caller can reach, which fail loudly; never swallow a reachable failure. The `reliability` lens and the `Fix bar` apply the bullet to reachable states, and the review prompts, writer brief and [fix-review-lite](../../skills/dispatch/references/templates/fix-review-lite-brief.md) brief render the bullet from the quality bar instead of restating it.

Evidence: across four sessions the orchestrator accepted 25 of about 35 `contrived` findings, and 15 of 16 "unhandled mechanism" claims on fixes were confirmed, so the unconditional new-mechanism bar fed a loop in which each fix added states the next round probed. Limits: the counts come from the ledgers of those four sessions, and reachability stays an agent judgement, so the text names the trigger path to check rather than a mechanical test. The bullet adds no check and removes no protection: the simplicity floor, `critical`-is-MUST and the rejected-MUST confirmation stay ([ADR 0005](0005-review-rounds-policy.md) records the adjudication side).

### One testing home with a burden on keeping

The quality bar's `#testing` section is the single home of test retention and prune rules, and opens with its why: each durable test must earn its place, because it costs run time, tokens and upkeep on every change. A test stays only when one line names the contract it guards and the regression only it catches; otherwise the cleanup worker deletes, merges or downgrades it and cites no surviving test. Why: a keep-on-doubt rule that demanded survivor citations left cleanup deleting nothing in 18 of 20 retained runs, and it contradicted the bar's own prune rule. Tests a criterion's `Check:` selects meet the same bar; when none earns its place, cleanup deletes them and lists the criterion in `removed`, which the toolkit already gates on clean passing pre-cleanup evidence and a changed declared `Tests:` path.

The [test-cleanup brief](../../skills/dispatch/references/templates/test-cleanup-brief.md) points to the bar and states only the reach per mode: every test in each diff-touched test file plus tests of changed symbols or requirements, with a lane holding its own paths and the sweep the rest. Each worker judges tests the diff adds or changes and tests of changed symbols first; when reach is too large to judge whole, it stops after those and reports `DONE` with each unjudged file as a concern, because the toolkit relaunches a lane whose report has another status with the same reach. Its quality slice drops the bullets cleanup does not use. Each reply lists every removed test with its reason, and the code-review task summary of an integration names the cleanup commit, so reviewers judge each removed test from the commit itself instead of a separate log with its own lifecycle. [`optimise-tests`](../../.agents/skills/optimise-tests/SKILL.md) and the docs point to the bar instead of restating it.

### Per-actor context packs

- **Audience-tagged quality bar:** Each actor-facing quality rule has one canonical home in the quality bar and declares its audience with `<!-- for: ... -->` tags (`code`, `plan`, `design`, `writer`, `cleanup`, `explorer`, `verifier`, `all`, plus `author` for human and orchestrator readers). Selection validates expected tag counts fail-closed, so an unknown consumer, unknown tag or count mismatch throws rather than emitting unfiltered text.
- **One orchestrator-side home per rule:** A normative orchestrator rule lives in the reference its actor loads at the step where it applies: toolkit behaviour in `toolkit.md`, gates in `decision-frame.md`, roles in the `SKILL.md` role table, verb steps in that verb's guide. Other sites link to that home. A template or quality-bar section the toolkit renders into a brief or prompt is that actor's own home, so it stays self-contained.
- **Single-source review tags and stripped inputs:** Review tags come from one per-kind allowlist (`REVIEW_TAGS_BY_KIND` in `domain/report.ts`), checked against rendered quality families plus `standards` and `adjacent`. Plan and design reviewers read governed text from `.state/reviews/<review>/round-<n>.input.md` with `Review Findings & Resolutions` stripped, so `### Settled in earlier rounds` is the single source of prior rulings.
- **Self-contained rendered briefs:** The toolkit renders writer, explorer, `fix-review-lite`, `test-cleanup` and [runtime verifier](../../skills/dispatch/references/templates/verifier-brief.md) briefs under `.state/briefs/` after it validates all required placeholders, with no unresolved relative links.
- **Writer plan slice:** A writer brief embeds `## At a Glance`, `## Key Interfaces & Data` and `## Constraints` of the governed plan verbatim, then the Task Map header and the rows of the task, its direct prerequisites and its direct dependents (`writerPlanContext` in `domain/plan-views.ts`). Background, Key Decisions & Assumptions and Out of Scope hold planner rationale and stay out, so a plan states a writer-binding decision in `Constraints` or the task's `Invariants:` ([plan template](../../skills/dispatch/references/templates/plan.md)). The brief sends a writer to the whole plan only when a constraint, overlap or invariant names something outside the slice.
- **Lean writer bar:** The `writer` projection drops the review-time `operability` family (deployment and observability; a writer owns no runtime surface). It keeps `intent`, `performance`, `usability` and every other family. Review projections do not change.
- **Verifier test scope:** `brief verifier` takes `testEdits`, a JSON boolean that defaults to `false`; any other value, the strings `"true"` and `"false"` included, refuses `invalid-input`. The call value is a ceiling: a lane gets test scope only when the call and its assignment lane are both `true`, and the single-verifier brief takes the call value. The tool never reads focus text for test permission. `testEdits: false` renders an explicit no-test-edits sentence that overrides any focus text and drops the `testing` section; `true` keeps the test write scope and the testing bar. [`verify.md`](../../skills/dispatch/references/verbs/verify.md) step 3 maps cases to the call value. Windows shell rules reach the verifier brief through the `verifier` role of `renderDispatchRules`; only the `windows.md` encoding block carries that tag.

### Step reads and byte budgets

Each verb guide declares a `| Step | Reads |` table with one relative link per step, so the orchestrator loads only the current step's reference (for example, [review-fixes.md](../../skills/dispatch/references/review-fixes.md) loads only when accepted fixes run). The [structural targets test](../../tests/integration/structural-targets.test.ts) enforces per-step and `SKILL.md` byte budgets. [`path-bytes.ts`](../../scripts/path-bytes.ts) tracks representative must-load reads and link declarations across verbs, and its `--report` holds the only per-actor pack ceilings (`PACK_CEILINGS`), measured on packs rendered through the production toolkit.

Structural ceilings require cutting or consolidating first. A genuine new behaviour or rule that every branch needs may raise a ceiling without user authorization when the reason is recorded beside the ceiling and reported in the handoff; duplicates never justify a raise.

## Consequences

- Authors, writers and reviewers share one standard while host repositories keep their conventions. Applicable criteria add reading cost; fewer fix rounds are an intended benefit, not a measured result.
- Subagent and platform delegate packs render deterministically from one canonical rule source under fail-closed byte budgets, and reviewers never re-read duplicate findings history.
- Template assembly details belong to the toolkit implementation; this record owns standards, precedence and pack boundaries.
