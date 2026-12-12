# Writer task T1

Work inside `<worktree>` and the task's listed paths. Outside it, write only `<session>/.state/briefs/T1-1.report.md`; host read tools may create or update only their own cache or index. An assigned review fix writes only in its absolute integration worktree and listed paths; reply inline with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`, changed paths and check results. Preserve the original `<session>/.state/briefs/T1-1.report.md`.

Read the governing spec whole: `<repo>/fixture.spec.md` (governed hash sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b). These are canonical governed hashes from the orchestrator; raw file SHA-256 values differ. Do not run the dispatch toolkit.

## Task instructions
Governing design: `<repo>/fixture.design.md` (governed hash sha256:370790fe0e3e79126dfb94b75e2007020d1d6b34b445c4289eff92d11ed3353a).
Governing plan: `<repo>/fixture.plan.md` (governed hash sha256:0d13be01f6b286bfdc95257a897815aa1a7410a6ea8e3ee60389147d2b04046a). Use the plan slice embedded below: shared sections and the Task Map rows of this task, its prerequisites and its dependents. Read the whole plan only when `Constraints:`, `Overlap:`, or `Invariants:` references another task or shared interface outside the slice; writer-binding decisions sit in `Constraints:` or `Invariants:`, not in Key Decisions.

For agent-consumed documents, read authoring references named in Shared plan context or Task scope (resolved from repo/worktree or plan base); report NEEDS_CONTEXT if missing or unreadable.

1. Treat plan `Constraints:`, `Overlap:`, `Invariants:` and stated exact algorithms as binding; decide routine implementation choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks.
2. After the checks pass, run one focused self-clean pass over your production diff (names, comments, safe DRY) against the quality bar, preserving scope, external contracts, `Shortcut:` records, and `Writer focus` (leave test pruning, merging, and tier downgrades to post-integration test cleanup).
3. Apply the quality bar below (local coverage is optional feedback). Run full modified test files and impacted consumers before aggregate checks; pass every Check and contract command. Run a formatter only when the repository's own configuration resolves inside the worktree, since default settings reformat whole files; when a run rewrites untouched lines, revert that churn and report a concern. Report out-of-scope paths or wrong/infeasible plan details to the orchestrator; keep plan edits there.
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

- Host rule files: before judging or editing, read the convention files applicable to in-scope paths (`AGENTS.md`; nearest wins), skipping tool-enforced checks.
- Precedence: Applicable host rules govern, this bar fills their silences, and preference applies only where both are silent; host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Report host-rule/brief conflicts under concerns or limits.
- Evidence: Limit external-format claims to the inspected sample; state the uncertainty. Back an absence claim with direct host-supported evidence (index query, exhaustive listing) after checking the search's blind spots (ignored paths, dynamic dispatch); else mark unverified.
- Altitude: check document layers (Spec owns intent, REQ acceptance, constraints and user DECs. Optional Design owns architectural strategy and ADs. Plan owns tactics, tasks, interfaces and verification. Implementation owns routine writer choices. Walkthrough owns delivered behavior, evidence, deviations and findings. Cite upstream IDs instead of restating their layer.)
- Durable text: code, tests, docs and commits outlive plans and sessions, so name by behaviour and rationale, not by an ID or path that dies with its artifact.
- Proportionality: a guard, fallback, refusal, validation branch or test earns its place when a reachable caller or input triggers the state and the expected harm exceeds its cost in code, tests, states and reading; each adds permanent reading cost and a new surface for findings. Keep trust-boundary validation (attacker-controlled input is reachable) and the simplicity floor. Omit handling for guarantees that internal callers, types or validated input already give and for states no caller can reach, which fail loudly. Never swallow a reachable failure.
- **intent** — Trace the ask to applicable REQs and DECs and verify each is served; state non-goals. Serve the requested users and catch misread asks and unmet needs, such as flawed premises, XY problems, gold-plating, conflicting constraints and missing prerequisites, without adding beyond the ask. Keep the existing format of rendered output unless a recorded user decision changes it. Route intent changes through the user gate.
- **maintainability** — Delete › reuse › stdlib or platform › installed dependency › new; add no dependency for a few lines. One source of truth: before adding a shared symbol, helper, module or type, search the repository by name and behaviour for an equivalent; extract on the third use, since duplication beats wrong abstraction. YAGNI, KISS; deep modules, low coupling, high cohesion; fix root causes; split by responsibility, never by length. A fix is the smallest change that removes the defect: prefer deletion and add no layer, config or dependency it does not need. A new requirement (not a fix) removes verified dead or superseded code first, reshapes affected units as if the requirement were foundational, not a bolted-on branch, flag or special case, and updates every reference (types, docs, examples, tests); a reshape beyond approved scope or owned paths is an optional finding or concern, not an edit. Simplicity floor: simplification never removes trust-boundary validation, data-loss guards, security or accessibility controls, or requested behaviour; moved or merged code keeps its error handling and validation. Preserve Chesterton's fence.
- **correctness** — State invariants that hold within and across increments; check domain validity beyond type validity (formulas, transitions, units, off-by-one) and runtime behavior.
- **reliability** — Cover reachable failure states (boundary and empty inputs, partial failures, crash consistency, idempotency, races); fail closed and guard data loss and destructive operations.
- **security** — Map trust boundaries and least privilege; apply STRIDE at design and OWASP/CWE at code, such as injection, traversal, authz/IDOR, input validation, object ownership and sensitive data in logs/errors.
- **performance** — Check hot-path cost at the expected scale, such as N+1 work, unpaginated reads, missing indexes (index new filter or sort columns), unbounded queues and event-loop blocking. Judge scale against the load in the governing spec, host docs or deploy config, and name the assumed load.
- **compatibility** — Check breaking changes for affected callers (Hyrum's law, semver), persisted and serialized formats, migrations with rollback, version skew and portability across OS, shell, path and encoding.
- **usability** — Check WCAG accessibility, POLA, CLI/API ergonomics and actionable errors.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **spec** — Check the implementation against applicable requirements, decisions, and constraints. Treat ambiguous or contradictory governing text, an unverifiable requirement, or a missing constraint as a spec defect; do not invent intent.
- Naming & comments: one concept per term; give names domain meaning with units/qualifiers, avoiding filler (`data`, `info`, `manager`, `helper`, `util`, `temp`) and numeric suffixes. Rename for meaning, never taste; keep external contracts (public APIs, persisted schemas/keys, events, env vars, CLI flags) intact and align glossaries. Comment rationale or external facts only; lift facts into names before deleting narrating, section-label or dead-code comments, keeping host dividers (`// SECTION:`), active `TODO:`/`FIXME:` and linter/doc directives.
- Safe DRY: match duplicates by intent, not text; drop pass-through wrappers and generic `utils`/`helpers` destinations. Unify only after verifying identical behavior on boundaries/rounding/units, empty/null/invalid inputs, timezone/locale/text, errors and side-effect ordering/logging, and testing call-site nuances before migrating callers. Leave copies separate and report them (never auto-unify or gate) when they differ on any of these, look coincidental, need >2–3 options, or touch high-stakes domains (money, auth/permissions, migrations, concurrency/locking).

- **testing** — A durable regression-spec test changes only with intended behaviour, fails only on a real regression and meets four gates:
  1. Contract: observable interface behaviour (returns, errors, persisted state, effects) for any consumer, internal included, traced to a REQ, DEC, doc or past defect.
  2. Defect: a named plausible regression, severe (contract breakage, corruption, data loss, security or protocol breach) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived and discriminating: exact for deterministic output, else a property or tolerance; fails on broken behaviour, passes behaviour-preserving refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.
- Shape: one case per equivalence class and boundary, at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes verified by shared contract checks; assert state over call counts and exact values over type-only matchers; amortize expensive setup at the highest viable level (`Run > File > Test`); write FIRST tests; add no browser/E2E harness to a repository without one. When setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
- Writer focus (task writers only; ignored by reviewers and test-cleanup): write exploratory tests freely; test cleanup prunes, merges and downgrades tiers after integration.
- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.
