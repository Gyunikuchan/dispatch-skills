# ADR 0009: Shared quality bar and host-rule precedence

- **Status**: Accepted
- **Date**: 2026-10-15
- **Updated**: 2026-12-10
- **Audience**: Maintainers

## Context

Writers and reviewers need the same quality criteria before work starts. Reviewer-only rules create avoidable fix rounds. Unclear precedence also lets Dispatch defaults conflict with deliberate host conventions.

## Decision

Keep shared, code, plan and design criteria in one [quality bar](../../skills/dispatch/references/templates/quality-bar.md). Prompts and authoring guidance point to applicable criteria rather than maintaining separate copies.

Host rules govern first; the quality bar fills gaps. Host precedence does not expand approved scope or relax write, verification and safety boundaries. Writers report conflicts between host rules and their brief for adjudication. Reviewers assess work against applicable host rules instead of flagging each compliant instance against a Dispatch default.

Keep writer execution protocol in the [write brief](../../skills/dispatch/references/templates/writer-brief.md) and [implementation reference](../../skills/dispatch/references/verbs/implement.md). Keep repository test entrypoints and storage guidance in [AGENTS.md](../../AGENTS.md). The quality bar owns quality criteria, not execution machinery.

### Proportionality

The quality bar holds one `- Proportionality:` bullet, the single home of when defensive work earns its place: a guard, fallback, refusal, validation branch or test is warranted when a reachable caller or input triggers the state and the expected harm exceeds its cost in code, tests, states and reading. Why: each guard is permanent reading and maintenance cost and a new surface for review findings, so an unconditional "handle every failing state" rule grows the code it meant to harden. Keep validation at trust boundaries (attacker-controlled input there is reachable) and the simplicity-floor protections; omit handling for guarantees that internal callers, types or validated input already give, and for states no caller can reach, which fail loudly; never swallow a reachable failure. The reliability, fix and new-mechanism bars apply to reachable states, and the review prompts, writer brief and [fix-review-lite](../../skills/dispatch/references/templates/fix-review-lite-brief.md) brief render the bullet from the quality bar instead of restating it.

Evidence: across four recent sessions the orchestrator accepted 25 of about 35 `contrived` findings, and 15 of 16 "unhandled mechanism" claims on fixes were confirmed, so the unconditional new-mechanism bar fed a loop in which each fix added states the next round probed. Limits: the counts come from the ledgers of those four sessions, and judging reachability stays an agent judgement, so the text names the trigger path to check rather than a mechanical test. The bullet adds no check and removes no protection: the simplicity floor, `critical`-is-MUST and the rejected-MUST confirmation stay as they were ([ADR 0005](0005-review-rounds-policy.md) records the adjudication side).

## Consequences

Authors, writers and reviewers share one standard while host repositories retain their conventions. Applicable criteria add reading cost; fewer fix rounds are an intended benefit, not a measured result. Template assembly details belong to the toolkit implementation; this record owns standards and precedence.
