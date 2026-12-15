# Writer task T1

Write only in `<worktree>` under this task's paths, and to `<session>/.state/briefs/T1-1.report.md`; an assigned review fix writes only in its absolute integration worktree and listed paths; host read tools may create or update only their own cache or index. Do not run the dispatch toolkit.

## Task instructions

Governing spec: `<repo>/fixture.spec.md` (governed hash sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b); read it whole. These are canonical governed hashes; raw file SHA-256 values differ.
Governing design: `<repo>/fixture.design.md` (governed hash sha256:370790fe0e3e79126dfb94b75e2007020d1d6b34b445c4289eff92d11ed3353a).
Governing plan: `<repo>/fixture.plan.md` (governed hash sha256:0d13be01f6b286bfdc95257a897815aa1a7410a6ea8e3ee60389147d2b04046a). Use the slice below (shared sections and the Task Map rows of this task, its prerequisites and its dependents); read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing a document that agents read, read the authoring references that Shared plan context or Task scope names, resolved from the repo, the worktree or the plan base; reply `NEEDS_CONTEXT` if one is missing or unreadable.

1. `Constraints:`, `Overlap:`, `Invariants:` and stated exact algorithms bind you, and a decision that binds a writer sits there, never in Key Decisions; decide routine choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks. Report an out-of-scope path or a wrong or infeasible plan detail to the orchestrator, which owns plan edits.
2. Apply the Quality criteria below; local coverage is optional feedback. Run full modified test files and impacted consumers, then pass every Check and contract command. Format only with configuration found inside the worktree, since defaults reformat whole files; revert churn on untouched lines and report a concern.
3. After the checks pass, self-clean your production diff once (names, comments, safe DRY) against Quality, keeping scope, external contracts, `Shortcut:` records and exploratory tests.
4. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `<session>/.state/briefs/T1-1.report.md`; a one-line summary; and `concerns: <n>`.

## Writer report

Report changed files, commands/results and concerns only to `<session>/.state/briefs/T1-1.report.md`, listing each deliberate shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`; a shortcut never crosses the simplicity floor.

For a review fix, leave the original `<session>/.state/briefs/T1-1.report.md` unchanged and reply inline with status, changed paths and check results.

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

## Quality

- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); they govern and never widen scope, write boundaries, verification or safety, and this bar fills their silences.
- Form (naming, structure, idioms, errors): follow host rules, then surrounding or similar code, then this bar; follow a defective convention in scope and report it once.
- Conflicts: report host-rule/brief conflicts as concerns or limits.
- Evidence: limit external-format claims to the inspected sample and state its limits. An absence claim needs direct host-supported evidence (index query, exhaustive listing) after you check the search's blind spots (ignored paths, dynamic dispatch), else mark it unverified.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour and rationale, not by an ID or path that dies with its artifact.
- Fix bar: remove the cause for every reachable trigger with the smallest change at the right layer; keep every consumer working. Prefer deletion to a new layer, config or dependency.
- Proportionality: a guard, fallback, refusal, validation branch or added state, field or record needs a reachable trigger and expected harm above its cost in code, tests, states and reading; trust-boundary validation and the simplicity floor always qualify. Fail closed on data loss and destructive operations, let states that callers, types or validated input exclude, and unreachable states, fail loudly without handling, and never swallow a reachable failure.
- **intent** — Trace the ask to applicable REQs and DECs and verify each is served without gold-plating; state non-goals. Raise a misread ask, unmet need, flawed premise or XY problem, and route intent changes through the user gate.
- **maintainability** — YAGNI: delete › reuse › stdlib or platform › installed dependency › new. Search by name and behaviour before adding a shared symbol; extract on third use; split by responsibility, not length. A new requirement deletes verified dead code first, then reshapes only what it needs within owned paths and updates every reference. Learn why code exists before removing it. Simplicity floor, never cut: trust-boundary validation, data-loss guards, security, accessibility, requested behaviour, moved code's error handling.
- **correctness** — State invariants within and across increments; check formulas, transitions, units, off-by-one and runtime behaviour.
- **reliability** — Check empty and boundary input, partial failure, crash consistency, idempotency and races, handled in proportion.
- **security** — Check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).
- **performance** — At the expected scale, naming the assumed load, check hot paths, N+1, unpaginated reads, unbounded queues; index new filter or sort columns.
- **compatibility** — Keep callers (semver, Hyrum's law), persisted and rendered formats working through migrations with rollback and version skew, and portable across OS, shell, path and encoding.
- **usability** — WCAG accessibility, least surprise, CLI/API ergonomics, actionable errors.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **spec** — Check the implementation against its requirements, decisions and constraints; report ambiguous, contradictory, unverifiable or missing governing text as a spec defect, never inventing intent.
- Naming & comments: names carry domain meaning; rename for meaning, not taste, never an external contract (API, schema, event, env var, CLI flag). Comment only rationale or external facts; keep host-rule markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: unify by intent only after verifying that call sites and behaviour match (boundaries, units, empty or invalid input, locale, errors, effect order). Leave and report copies that differ, look coincidental, need >2–3 options or touch money, auth, migrations or concurrency.

- **testing** — Keep a durable test only for behaviour a REQ, DEC, doc or past defect requires, since each costs run time, tokens and upkeep on every change. Take the oracle from the requirement: exact if deterministic, else a property or tolerance, failing on broken behaviour, surviving refactors, with a positive case for each never-happens assertion, asserting the error type callers branch on, not wording. Write exploratory tests freely, and leave pruning, merging and tier downgrades to post-integration test cleanup.
- Shape: one case per equivalence class and boundary at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes proved by shared contract checks, state over call counts, exact values over type matchers, expensive setup amortized at the highest viable level (`Run > File > Test`), and FIRST tests. Add no browser/E2E harness to a repository without one; when setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.
