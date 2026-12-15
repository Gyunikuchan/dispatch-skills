# Writer task T1

Work inside `<worktree>` and the task's listed paths. Outside it, write only `<session>/.state/briefs/T1-1.report.md`; host read tools may create or update only their own cache or index. An assigned review fix writes only in its absolute integration worktree and listed paths; reply inline with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`, changed paths and check results. Preserve the original `<session>/.state/briefs/T1-1.report.md`.

Governing spec: `<repo>/fixture.spec.md` (governed hash sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b); read it whole. These are canonical governed hashes from the orchestrator; raw file SHA-256 values differ. Do not run the dispatch toolkit.

## Task instructions
Governing design: `<repo>/fixture.design.md` (governed hash sha256:370790fe0e3e79126dfb94b75e2007020d1d6b34b445c4289eff92d11ed3353a).
Governing plan: `<repo>/fixture.plan.md` (governed hash sha256:0d13be01f6b286bfdc95257a897815aa1a7410a6ea8e3ee60389147d2b04046a). Use the plan slice embedded below: shared sections and the Task Map rows of this task, its prerequisites and its dependents. Read the whole plan only when `Constraints:`, `Overlap:`, or `Invariants:` references another task or shared interface outside the slice; writer-binding decisions sit in `Constraints:` or `Invariants:`, not in Key Decisions.

For agent-consumed documents, read authoring references named in Shared plan context or Task scope (resolved from repo/worktree or plan base); report NEEDS_CONTEXT if missing or unreadable.

1. Treat plan `Constraints:`, `Overlap:`, `Invariants:` and stated exact algorithms as binding; decide routine implementation choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks.
2. After the checks pass, run one focused self-clean pass over your production diff (names, comments, safe DRY) against the Quality criteria below, preserving scope, external contracts, `Shortcut:` records, and `Writer focus` (leave test pruning, merging, and tier downgrades to post-integration test cleanup).
3. Apply the Quality criteria below (local coverage is optional feedback). Run full modified test files and impacted consumers before aggregate checks; pass every Check and contract command. Run a formatter only when the repository's own configuration resolves inside the worktree, since default settings reformat whole files; when a run rewrites untouched lines, revert that churn and report a concern. Report out-of-scope paths or wrong/infeasible plan details to the orchestrator; keep plan edits there.
4. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `<session>/.state/briefs/T1-1.report.md`; a one-line summary; and `concerns: <n>`.

## Shared plan context

## Task Map

| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T1 | First | First works | none | SC1 |
| T2 | Second | Second works | T1 | SC2 |

## Task scope

### T1 — First

- Constraints: Preserve the first invariant.

#### [NEW] src/first.ts

- Purpose: First implementation detail.

#### [NEW] tests/first.test.ts

- Purpose: Prove the first behaviour.

## Criteria

- [SC1] First works
  - Changes: src/first.ts, tests/first.test.ts
  - Tests: tests/first.test.ts
  - Check: `node first-check`
  - Evidence: check

## Contract commands

- `node contract-check`

## Writer report

Report changed files, commands/results and concerns only to `<session>/.state/briefs/T1-1.report.md`. List each deliberate shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`. A shortcut never crosses the simplicity floor.

## Quality

- Precedence: read in-scope host rule files (`AGENTS.md`; nearest wins); skip tool-enforced checks. Host rules govern and never widen scope, write boundaries, verification or safety; on substance this bar fills their silences.
- Form (naming, structure, idioms, error handling): host rules, then surrounding or similar code, then this bar; follow a defective convention in scope and report it once.
- Conflicts: report host-rule/brief conflicts under concerns or limits.
- Evidence: Limit external-format claims to the inspected sample; state the uncertainty. Back an absence claim with direct host-supported evidence (index query, exhaustive listing) after checking the search's blind spots (ignored paths, dynamic dispatch); else mark unverified.
- Altitude: check document layers (Spec owns intent, REQ acceptance, constraints and user DECs. Optional Design owns architectural strategy and ADs. Plan owns tactics, tasks, interfaces and verification. Implementation owns routine writer choices. Walkthrough owns delivered behavior, evidence, deviations and findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour and rationale, not by an ID or path that dies with its artifact.
- Fix bar: a fix removes the defect's cause for every reachable triggering state, with the smallest change at the right layer, keeping every consumer holding. Prefer deletion; add no unneeded layer, config or dependency. A guard it adds meets Proportionality.
- Proportionality: a guard, fallback, refusal, validation branch, or added state, field or record earns its place when a reachable caller or input triggers it and expected harm exceeds its cost in code, tests, states and reading. Trust-boundary validation and the simplicity floor always earn it; fail closed on data loss and destructive operations. Guarantees callers, types or validated input give, and unreachable states, fail loudly without handling. Never swallow a reachable failure.
- **intent** — Trace the ask to applicable REQs and DECs and verify each is served; state non-goals. Catch misread asks and unmet needs (flawed premises, XY problems, gold-plating); route intent changes through the user gate.
- **maintainability** — Delete › reuse › stdlib or platform › installed dependency › new. YAGNI. Before adding a shared symbol, search by name and behaviour for an equivalent; extract on the third use; split by responsibility, not length. Flag coupling defects only when the fix removes concepts, files or code paths; never `blocks` or `critical` alone. A new requirement removes verified dead code first, reshapes only what it needs within owned paths and updates every reference; a wider reshape is an optional finding. Simplicity floor: simplification keeps trust-boundary validation, data-loss guards, security and accessibility controls, requested behaviour, and the error handling of moved or merged code. Preserve Chesterton's fence.
- **correctness** — State invariants within and across increments; check domain validity (formulas, transitions, units, off-by-one) and runtime behavior.
- **reliability** — Check boundary and empty inputs, partial failures, crash consistency, idempotency and races, handled as Proportionality says.
- **security** — Map trust boundaries and least privilege; apply STRIDE at design and OWASP/CWE at code (injection, traversal, authz, object ownership, sensitive data in logs).
- **performance** — Check hot-path cost at the expected scale (N+1, unpaginated reads, unbounded queues); index new filter or sort columns; name the assumed load.
- **compatibility** — Check breaking changes for callers (Hyrum's law, semver), persisted and rendered formats, migrations with rollback, version skew, OS, shell, path and encoding portability.
- **usability** — Check WCAG accessibility, POLA, CLI/API ergonomics and actionable errors.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **spec** — Check the implementation against applicable requirements, decisions, and constraints. Treat ambiguous or contradictory governing text, an unverifiable requirement, or a missing constraint as a spec defect; do not invent intent.
- Naming & comments: names carry domain meaning; rename for meaning, never taste, keeping external contracts (public APIs, persisted schemas, events, env vars, CLI flags) intact. Comments carry rationale or external facts; keep host-rule markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: match duplicates by intent, not text; unify only after verifying identical behaviour (boundaries, units, empty or invalid inputs, locale, errors, side-effect ordering) and checking call sites. Leave copies separate and report them when they differ, look coincidental, need >2–3 options, or touch high-stakes domains (money, auth, migrations, concurrency).

- **testing** — Each durable test must earn its place: it costs run time, tokens and upkeep on every change, so keep it only when it passes four gates:
  1. Contract: observable behaviour (returns, errors, persisted state, effects) for any consumer, internal included, traced to a REQ, DEC, doc or past defect.
  2. Defect: a named plausible regression that is severe (contract, data-integrity, security or protocol breakage) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived, exact for deterministic output (else a property or tolerance); fails on broken behaviour, survives behaviour-preserving refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.
- Shape: one case per equivalence class and boundary at the cheapest observing layer (logic > unit > integration > end-to-end); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes verified by shared contract checks; assert state over call counts and exact values over type-only matchers; amortize expensive setup at the highest viable level (`Run > File > Test`); write FIRST tests; add no browser/E2E harness to a repository without one. When setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
- Writer focus: write exploratory tests freely; test cleanup prunes, merges and downgrades them after integration.
- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.
