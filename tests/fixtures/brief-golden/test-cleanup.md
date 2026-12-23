# Test cleanup brief

Work only in `<worktree>`, except that temporary files, helper scripts included, go in `<session>/.state/scratch`. Edit only cleanup-owned files in that worktree: test paths (`tests/`, `spec/` or `CartTests/` style directories; `test_cart.*`, `cart_test.*`, `cart.spec.*` or `CartTests.*` style files) and every path under the plan's `Test paths:`; leave production code (zero temporary production mutations), docs, and plan artifacts read-only, and report any other helper or fixture need as a concern. Run no dispatch toolkit.

## Objective

Delete, merge or downgrade each test in reach that does not earn its place under `## Quality`. Leave every other test untouched.

## Scope

1. Run `git diff <base>..HEAD` and `git diff --name-only <base>..HEAD` in `<worktree>` (base `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`).
2. Reach: every test in each diff-touched test file, plus tests that cover changed symbols or changed spec requirements. Search for those tests outside the touched files.
3. Read `<repo>/fixture.plan.md` whole; learn which tests each plan check runs.

## Rules

- Judge each test in reach by `## Quality`, starting with `- Prune:`.
- Judge tests the diff adds or changes, and tests of changed symbols, first. When reach is too large to judge whole, stop after those, report `DONE` and list each unjudged file under concerns.
- Every plan check must still find its tests after the edit, because it runs again on the result: merges and renames keep every name a plan check selects, and the only test of a check stays. Report a check that should lose its tests as a concern.
- Run every read, search and sweep in `<worktree>`, not in another checkout or worktree, because those can hold a different tree.
- Run only edited test files after edits; fix tests you broke and revert deletions you cannot justify.
- Flag needed production fixes, test-only production helpers, or apparent pre-existing defects under concerns without silently altering production or expected test behavior.

## Quality

- Precedence: read in-scope host rules (`AGENTS.md`, nearest wins); host-fitted, they govern but never widen scope or write boundaries, or weaken verification or safety. This bar fills gaps.
- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.
- Evidence: false claims mislead: limit external-format claims to inspected samples; name limits. Absence needs direct evidence covering blind spots (ignored paths, dynamic dispatch), else `unverified`; unsettled claims are `not proved`.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **testing** — A durable test costs run time, tokens and upkeep on every change, so it stays only through four gates:
  1. Contract: it observes behaviour (returns, errors, persisted state, effects) some consumer, internal included, relies on, traced to a REQ, DEC, doc or past defect.
  2. Defect: it names a plausible regression that is severe (contract, data, security, protocol) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived (exact, else a property or tolerance); fails on broken behaviour, survives refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.
- Shape: each layer up costs more on every run, so test one case per equivalence class and boundary at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario. Prefer typed boundary fakes proved by shared contract checks, and state over call counts; amortize setup at the highest level. Add no browser/E2E harness to a repository lacking one; if setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
- Prune: the burden is on the test: without one line of gate evidence, delete, merge or downgrade it. Failure classes: tests of **the past** (superseded spec or code), **nothing** (runtime, framework or type guarantees; self-mocked, self-derived or source-restated assertions; padding; duplicates: same defect, same entry point) and **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), plus dedicated tests of glue or wrappers without nested control flow, compound booleans, regexes, parsers, formulas or simplicity-floor, auth, persistence or protocol boundaries. A test a plan check selects meets the same bar. Strengthen weak oracles; flag uncovered contracts, failures and seams, and unused test-only production helpers. Code review enforces this and never reverses bar-compliant pruning.
- Naming: behaviour outlives code, so name tests, describe blocks, files, comments, headers and fixtures for it.

## Report

Report status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; one-line summary; changed files; commands and results; concerns. List every removed test on its own line with its reason: `<test file> › <test name>: <deleted|merged into <name>|downgraded to <layer>> — <failed gate or prune class>`.

End with one fenced `json` block and nothing after:

```json
{"deleted": 0, "merged": 0}
```

- `deleted`/`merged`: non-negative integer counts.
