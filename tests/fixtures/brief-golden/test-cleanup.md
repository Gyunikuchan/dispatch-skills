# Test cleanup brief

Work only in `<worktree>`. Edit only cleanup-owned files: test paths (a `tests/`, `__tests__/` or `spec/` directory, a `*.test.*`, `*.spec.*` or `test_*` file) and every path a plan criterion lists under `Tests:`; leave production code (zero temporary production mutations), docs, and plan artifacts read-only, and report any other helper or fixture need as a concern. Run no dispatch toolkit.

## Objective

Delete, merge or downgrade each test in reach that does not earn its place under `## Quality`. Leave every other test untouched.

## Scope

1. Run `git diff <base>..HEAD` and `git diff --name-only <base>..HEAD` in `<worktree>` (base `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`).
2. Reach: every test in each diff-touched test file, plus tests that cover changed symbols or changed spec requirements. Search for those tests outside the touched files.
3. Read `<repo>/fixture.plan.md` whole; map deleted, merged, or downgraded tests to criteria via `Tests:` and `Check:`.

## Rules

- Judge each test in reach by `## Quality`, starting with `- Prune:`.
- Judge tests the diff adds or changes, and tests of changed symbols, first. When reach is too large to judge whole, stop after those, report `DONE` and list each unjudged file under concerns: a lane report with another status relaunches the lane with the same reach.
- When none of a criterion's tests earns its place, delete them all and list the criterion in `removed`, unless its `Check:` selects only one test: never remove or weaken that only test, and report a concern instead. Every other criterion keeps a running test: merges and renames keep every name its `Check:` selects.
- Run every read, search and sweep in `<worktree>`, not in another checkout or worktree, because those can hold a different tree.
- Run only edited test files after edits; fix tests you broke and revert deletions you cannot justify.
- Flag needed production fixes, test-only production helpers, or apparent pre-existing defects under concerns without silently altering production or expected test behavior.

## Quality

- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); they govern and never widen scope, write boundaries, verification or safety, and this bar fills their silences.
- Conflicts: report host-rule/brief conflicts as concerns or limits.
- Evidence: limit external-format claims to the inspected sample and state its limits. An absence claim needs direct host-supported evidence (index query, exhaustive listing) after you check the search's blind spots (ignored paths, dynamic dispatch), else mark it unverified.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **testing** — A durable test costs run time, tokens and upkeep on every change, so it stays only when it passes four gates:
  1. Contract: it observes behaviour (returns, errors, persisted state, effects) some consumer, internal included, relies on, traced to a REQ, DEC, doc or past defect.
  2. Defect: it names a plausible regression that is severe (contract, data, security, protocol) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived; exact for deterministic output, else a property or tolerance; fails on broken behaviour, survives refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.
- Shape: one case per equivalence class and boundary at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes proved by shared contract checks, state over call counts, exact values over type matchers, expensive setup amortized at the highest viable level (`Run > File > Test`), and FIRST tests. Add no browser/E2E harness to a repository without one; when setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
- Prune: a test stays only when one line names the contract it guards and the regression only it catches; otherwise delete, merge or downgrade it. This covers tests of **the past** (superseded spec or code), **nothing** (runtime, framework or type guarantees; self-mocked, self-derived or source-restated assertions; padding; duplicates: same defect through the same entry point) and **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), and dedicated tests of glue or wrappers without nested control flow, compound booleans, regexes, parsers, formulas or simplicity-floor boundaries (security, auth, trust boundaries, persistence, protocol transitions). A test a criterion's `Check:` selects meets the same bar. Strengthen weak oracles (truthy, no-throw, key-shape-only); flag uncovered contracts, failures and seams, and unused test-only production helpers. Code review enforces this and never reverses bar-compliant pruning.
- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.

## Report

Report status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; one-line summary; changed files; commands and results; concerns. List every removed test on its own line with its reason: `<test file> › <test name>: <deleted|merged into <name>|downgraded to <layer>> — <failed gate or prune class>`.

End with one fenced `json` block and nothing after:

```json
{"removed": [], "deleted": 0, "merged": 0}
```

- `removed`: criteria whose `Check:` your edits left running no test (`[]` if none). The toolkit skips their checks and keeps their pre-cleanup evidence, so a wrong entry hides a check; a missed one fails at `check run`.
- `deleted`/`merged`: non-negative integer counts.
