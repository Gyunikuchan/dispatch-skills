# Writer task T1

Write only in `<worktree>` under this task's paths, and to `<session>/.state/briefs/T1-1.report.md`; an assigned review fix writes only in its absolute integration worktree and listed paths; host read tools may write only their own cache or index. Do not run the dispatch toolkit.

## Task instructions

Governing spec: `<repo>/fixture.spec.md` (governed hash sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b); read it whole. These hashes are canonical; raw SHA-256 values differ.
Governing design: `<repo>/fixture.design.md` (governed hash sha256:370790fe0e3e79126dfb94b75e2007020d1d6b34b445c4289eff92d11ed3353a).
Governing plan: `<repo>/fixture.plan.md` (governed hash sha256:856441fa280a30d0ba3d05cc9b739b094b0e07e9da4de93d755c46f8b804b22a). Use the slice below; read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing a document that agents read, read the authoring references that Shared plan context or Task scope names (repo, worktree or plan base); reply `NEEDS_CONTEXT` if one is missing or unreadable.

1. `Constraints:`, `Overlap:`, `Invariants:` and exact algorithms bind you (binding decisions sit there, never in Key Decisions); decide routine choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks and owns plan edits, so report out-of-scope paths and wrong or infeasible plan details to it.
2. Apply Quality below; local coverage is optional feedback. Run full modified test files and impacted consumers, then pass every Check and contract command. Format only with worktree configuration (defaults reformat whole files); revert churn on untouched lines, reporting a concern.
3. After the checks pass, self-clean your production diff once against Quality, pruning needless guards and complexity and keeping intent, correctness, the simplicity floor, trust-boundary validation, scope, external contracts, `Shortcut:` records and exploratory tests; rerun step 2 checks after edits.
4. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `<session>/.state/briefs/T1-1.report.md`; a one-line summary; and `concerns: <n>`.

## Writer report

Report changed files, commands/results and concerns only to `<session>/.state/briefs/T1-1.report.md`, listing each shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`; a shortcut never crosses the simplicity floor.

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

- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); fitted to the host, they govern and never widen scope, write boundaries, verification or safety. This bar fills gaps.
- Form: consistency cuts reading cost: follow host rules, then nearby code, then this bar; local convention is no defect. Follow a defective in-scope convention, reporting it once with other instances.
- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.
- Evidence: false claims mislead, so limit external-format claims to the inspected sample, stating limits. Absence needs direct evidence (index query, listing) covering blind spots (ignored paths, dynamic dispatch), else mark unverified.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour, not by an ID or path that dies with its artifact.
- Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.
- Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its cost in code, tests and reading. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Unreachable states (excluded by callers, types or validation) fail loudly without handling; never swallow a reachable failure.
- **intent** — The ask, functional correctness and the simplicity floor are never traded for brevity: dropped or broken behaviour ships a defect. Verify each applicable REQ and DEC is served; state non-goals. Flag gold-plating (consumer-boundary behaviour no REQ asks for, never internal helpers or refactors). Report a misread ask, unmet need, XY problem or intent change.
- **maintainability** — Agents and developers read and change code more than they write it, so favour fewer moving parts, clean code and clear names. Simplicity order: delete › reuse (search by name and behaviour) › stdlib or platform › installed dependency › new; extract on third use. A new requirement first deletes verified dead code, then reshapes only what it needs within owned paths, updating every reference. Learn why code exists before removing it; split by responsibility, not length.
- **correctness** — Wrong results fail the ask: state invariants in and across increments; check formulas, transitions, units, runtime behaviour.
- **reliability** — Failures must not corrupt state: check empty and boundary input, partial failure, crash consistency, idempotency and races.
- **security** — Attackers exploit what goes unchecked: check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).
- **performance** — Cost grows with load: name the assumed load; check hot paths, N+1, unpaginated reads; index new filter or sort columns.
- **compatibility** — Callers outlive a change: keep callers (semver, Hyrum's law), persisted and rendered formats working through migrations with rollback and version skew, and portable across OS, shell, path and encoding.
- **usability** — Users misuse what surprises or excludes them: WCAG accessibility, CLI/API ergonomics, actionable errors.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **spec** — Check the implementation against its requirements, decisions and constraints; report ambiguous, contradictory, unverifiable or missing governing text as a spec defect; never invent intent, which ships unasked behaviour.
- Naming & comments: names carry domain meaning; rename for meaning, not taste, never an external contract (API, schema, env var, CLI flag). Comment only rationale or external facts; keep host-rule markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: unify by intent only after verifying that call sites and behaviour match, since a wrong merge couples unrelated change. Leave and report copies that differ, look coincidental, need >2–3 options or touch money, auth, migrations or concurrency.

- **testing** — A durable test costs upkeep on every change, so keep one only for behaviour a REQ, DEC, doc or past defect requires, with an oracle from the requirement (exact, else a property or tolerance) that fails on broken behaviour and survives refactors, a positive case for each never-happens assertion and the error type callers branch on, not wording. Write exploratory tests freely; leave pruning, merging and downgrades to post-integration test cleanup.
- Shape: each layer up costs more on every run, so test one case per equivalence class and boundary at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario. Prefer typed boundary fakes proved by shared contract checks, and state over call counts; amortize setup at the highest level. Add no browser/E2E harness to a repository lacking one; if setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
- Naming: behaviour outlives code, so name tests, describe blocks, files, comments, headers and fixtures for it.
