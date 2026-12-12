# Test cleanup brief

Work only in `<worktree>`. Edit only cleanup-owned files: test paths (a `tests/`, `__tests__/` or `spec/` directory, a `*.test.*`, `*.spec.*` or `test_*` file) and every path a plan criterion lists under `Tests:`; leave production code (zero temporary production mutations), docs, and plan artifacts read-only, and report any other helper or fixture need as a concern. Run no dispatch toolkit.

## Objective

Prune stale, redundant, and over-tiered tests under the rules below.

## Scope

1. Run `git diff <base>..HEAD` and `git diff --name-only <base>..HEAD` in `<worktree>` (base `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`).
2. Sweep diff-touched test files, overlapping tests, and untouched test files for changed symbols or modified spec requirements to delete or update stale tests; keep unrelated tests untouched.
3. Read `<repo>/fixture.plan.md` whole; map deleted, merged, or downgraded tests to criteria via `Tests:` and `Check:`.

## Rules

- Apply `## Quality` below (executing `- Prune:` and ignoring `- Writer focus`) to in-scope tests.
- Delete or downgrade a test only when its coverage survives: cite the surviving test path and contract oracle, or the prune reason for a `- Prune:` `the past`/`nothing` prune. A downgrade must leave every retained criterion's `Check:` running a test, through replacement paths a non-removed `Check:` or `contract` command already runs. Keep uncited or uncertain tests intact and flag them, and any downgrade that would empty a `Check:`, under concerns.
- Merges/renames keep every name a retained criterion `Check` selects.
- Run only edited test files after edits; fix tests you broke and revert unjustified deletions.
- Flag needed production fixes, test-only production helpers, or apparent pre-existing defects under concerns without silently altering production or expected test behavior.

## Quality

- Host rule files: before judging or editing, read the convention files applicable to in-scope paths (`AGENTS.md`; nearest wins), skipping tool-enforced checks.
- Precedence: Applicable host rules govern, this bar fills their silences, and preference applies only where both are silent; host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Report host-rule/brief conflicts under concerns or limits.
- Evidence: Limit external-format claims to the inspected sample; state the uncertainty. Back an absence claim with direct host-supported evidence (index query, exhaustive listing) after checking the search's blind spots (ignored paths, dynamic dispatch); else mark unverified.
- Altitude: check document layers (Spec owns intent, REQ acceptance, constraints and user DECs. Optional Design owns architectural strategy and ADs. Plan owns tactics, tasks, interfaces and verification. Implementation owns routine writer choices. Walkthrough owns delivered behavior, evidence, deviations and findings. Cite upstream IDs instead of restating their layer.)
- Durable text: code, tests, docs and commits outlive plans and sessions, so name by behaviour and rationale, not by an ID or path that dies with its artifact.
- **correctness** — State invariants that hold within and across increments; check domain validity beyond type validity (formulas, transitions, units, off-by-one) and runtime behavior.
- **reliability** — Cover reachable failure states (boundary and empty inputs, partial failures, crash consistency, idempotency, races); fail closed and guard data loss and destructive operations.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **testing** — A durable regression-spec test changes only with intended behaviour, fails only on a real regression and meets four gates:
  1. Contract: observable interface behaviour (returns, errors, persisted state, effects) for any consumer, internal included, traced to a REQ, DEC, doc or past defect.
  2. Defect: a named plausible regression, severe (contract breakage, corruption, data loss, security or protocol breach) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived and discriminating: exact for deterministic output, else a property or tolerance; fails on broken behaviour, passes behaviour-preserving refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.
- Shape: one case per equivalence class and boundary, at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes verified by shared contract checks; assert state over call counts and exact values over type-only matchers; amortize expensive setup at the highest viable level (`Run > File > Test`); write FIRST tests; add no browser/E2E harness to a repository without one. When setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
- Prune: default-delete or downgrade unless a test positively passes all four gates at the cheapest layer (keep on doubt only if an undocumented external contract loses sole proof). Delete or merge tests of **the past** (superseded spec or code), **nothing** (runtime, framework or type guarantees; self-mocked, self-derived or source-restated assertions; padding; duplicates) and **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), and dedicated tests for glue or wrappers without nested control flow, compound booleans, regexes, parsers, formulas or simplicity-floor boundaries (security, auth, trust boundaries, persistence, protocol transitions). Rewrite weak oracles (truthy, no-throw, key-shape-only) on retained contracts; flag uncovered contracts, failures and seams for coverage and unused test-only production helpers for removal. Code review enforces this and never reverses bar-compliant pruning.
- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.

## Report

Report status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; one-line summary; changed files (cite coverage-preserving edits as `<removed/downgraded test> -> <surviving test path>: <contract oracle>`, and no-coverage `the past`/`nothing` prunes as `<removed test> -> <prune reason>`); swept symbols and requirements; commands and results; concerns.

End with one fenced `json` block and nothing after:

```json
{"removed": [], "deleted": 0, "merged": 0}
```

- `removed`: criteria whose `Check:` your edits left running no test (`[]` if none). The toolkit skips their checks and keeps their pre-cleanup evidence, so a wrong entry hides a check; a missed one fails at `check run`.
- `deleted`/`merged`: non-negative integer counts.
