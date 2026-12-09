# Test cleanup brief

Work only in `<worktree>`. Edit only test files (tests, fixtures, helpers); leave production code (zero temporary production mutations), docs, and plan artifacts read-only. Run no dispatch toolkit.

## Objective

Prune stale, redundant, and over-tiered tests under the rules below.

## Scope

1. Run `git diff <base>..HEAD` and `git diff --name-only <base>..HEAD` in `<worktree>` (base `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`).
2. Sweep diff-touched test files, overlapping tests, and untouched test files for changed symbols or modified spec requirements to delete or update stale tests; keep unrelated tests untouched.
3. Read `<repo>/fixture.plan.md` whole; map deleted, merged, or downgraded tests to criteria via `Tests:` and `Check:`.

## Rules

- Apply `## Quality` below (executing `- Prune:` and ignoring `- Writer focus`) to in-scope tests.
- Before a coverage-preserving deletion or downgrade, cite the exact surviving test path and contract oracle (cite the prune reason instead only for `- Prune:` `the past`/`nothing` prunes with no surviving coverage); downgrade an over-tiered test only when every retained criterion's `Check:` still runs at least one test and every replacement test path is already executed by an existing non-removed `Check:` or `contract` command. Keep uncited or uncertain tests intact and flag them (including `Check:`-pinned downgrades leaving a `Check:` empty) under concerns.
- Merges/renames keep every name a retained criterion `Check` selects.
- Run only edited test files after edits; fix tests you broke and revert unjustified deletions.
- Flag needed production fixes, test-only production helpers, or apparent pre-existing defects under concerns without silently altering production or expected test behavior.

## Quality

- Host rule files: before judging or editing, find every file that sets conventions for in-scope paths (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`, `CODING_STANDARDS.md`, linked style guides, in-scope nested copies; nearest wins); read applicable rules, skipping linter/formatter/type-checker-enforced checks.
- Precedence: Applicable host rule files govern first. This bar supplements host rules where they are silent and yields where they conflict. Preference applies only where both are silent. Host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Report host-rule/brief conflicts under concerns or limits.
- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, or exhaustive listing); else mark it unverified.
- Altitude: check document layers (Spec owns intent, REQ acceptance, constraints and user DECs. Optional Design owns architectural strategy and ADs. Plan owns tactics, tasks, interfaces and verification. Implementation owns routine writer choices. Walkthrough owns delivered behavior, evidence, deviations and findings. Cite upstream IDs instead of restating their layer.)
- Durable text: code, tests, docs and commits outlive plans and sessions, so name and explain by behaviour and rationale, not by an ID or path that dies with its artifact.
- **correctness** — State system-wide invariants that hold within and across increments; check domain-valid formulas/algorithms, pre/postconditions, invariants, type-valid but domain-invalid states, valid transitions/reachable states, off-by-one errors, units/signs/scales, runtime behavior, and type validity.
- **reliability** — Cover edge/boundary/empty/zero inputs, unhandled branches, partial failures and updates, atomicity/crash consistency, idempotency, races/TOCTOU, floating promises, fail-closed behavior, data loss, and destructive-operation guards.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **testing** — Proof tests drive TDD and fail RED for the right reason. A durable regression-spec test changes only with intended behaviour, fails only on a real regression, and meets four gates:
  1. Contract: observable unit interface behaviour (returns, errors, persisted state, payloads, required/prohibited effects, invariants) for any consumer, internal included, traced to a REQ, DEC, doc or past defect.
  2. Defect: named plausible regression—severe (contract breakage, state corruption, data loss, security-boundary violation, broken protocol transition) or non-obvious (past defect or review-missed surprise).
  3. Oracle: requirement-derived and discriminating—exact for deterministic output, else a property, invariant, relation or tolerance; fails on broken behaviour, passes behaviour-preserving refactors; pair each never-happens assertion with a case where it happens, and assert the error type callers branch on, not its wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or state transitions.
- Shape: one case per equivalence class and boundary; push failures down the fastest-first ladder (pure logic > unit/service > integration/route/component > end-to-end/browser); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes verified by shared contract/round-trip checks, asserting state over call counts, exact literal values, and format-pattern assertions over type-only matchers. Amortize expensive setup at the highest viable level (`Run > File > Test`); prefer FIRST tests with diagnostic failures; never add a browser/E2E harness to a repository without one. When setup or mocks outweigh regression risk, use closest executable or review evidence and record the limit.
- Prune: default-delete or downgrade unless a test positively passes all four gates at the cheapest layer (keep on doubt only if an undocumented external contract loses sole proof). Downgrade over-tiered tests. Delete or merge: **the past** (stale tests for removed/moved/superseded spec or code); **nothing** (runtime/framework/type guarantees, self-mocked/self-derived/source-restated assertions, padding, duplicates); **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording); and dedicated tests for straight-line/lightly-branching glue or wrappers lacking nested control flow, compound booleans, regexes, parsers, math/date formulas, or simplicity-floor boundaries (security, auth, trust boundaries, persistence/atomicity, protocol transitions). Rewrite weak oracles (truthy, no-throw, key-shape-only without values) on retained contracts; flag uncovered contracts, failures, and seams for coverage, plus unused test-only production helpers for removal. Code review enforces this and never reverses bar-compliant pruning/downgrades.
- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.

## Report

Report status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; one-line summary; changed files (cite coverage-preserving edits as `<removed/downgraded test> -> <surviving test path>: <contract oracle>`, and no-coverage `the past`/`nothing` prunes as `<removed test> -> <prune reason>`); swept symbols and requirements; commands and results; concerns.

End with one fenced `json` block and nothing after:

```json
{"removed": ["SC1"], "deleted": 0, "merged": 0}
```

- `removed`: criterion IDs whose Check runs no test, original or replacement, after edits (`[]` if none).
- `deleted`/`merged`: non-negative integer counts.
