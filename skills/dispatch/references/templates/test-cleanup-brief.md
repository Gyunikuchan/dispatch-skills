# Test cleanup brief

Work only in `{{integrationPath}}`. Edit only cleanup-owned files: test paths (a `tests/`, `__tests__/` or `spec/` directory, a `*.test.*`, `*.spec.*` or `test_*` file) and every path a plan criterion lists under `Tests:`; leave production code (zero temporary production mutations), docs, and plan artifacts read-only, and report any other helper or fixture need as a concern. Run no dispatch toolkit.

## Objective

Prune stale, redundant, and over-tiered tests under the rules below.

## Scope

1. Run `git diff <base>..HEAD` and `git diff --name-only <base>..HEAD` in `{{integrationPath}}` (base `{{base}}`).
<!-- mode: single -->
2. Sweep diff-touched test files, overlapping tests, and untouched test files for changed symbols or modified spec requirements to delete or update stale tests; keep unrelated tests untouched.
<!-- /mode: single -->
<!-- mode: diff -->
2. You clean one file-disjoint lane of a larger diff: edit only {{lanePaths}}. Sweep those files and the tests that overlap them for changed symbols or modified spec requirements to delete or update stale tests; keep unrelated tests untouched. Report a shared helper outside your paths as a concern, because another lane or the sweep owns it.
<!-- /mode: diff -->
<!-- mode: sweep -->
2. The diff lanes are done and wrote these reports: {{laneReports}}. Read them as leads, not as truth. Sweep every cleanup-owned path for references the lanes left stale (a deleted helper, a renamed fixture, a merged test that a retained `Check:` names) and repair them; you may edit any cleanup-owned path.
<!-- /mode: sweep -->
3. Read `{{planPath}}` whole; map deleted, merged, or downgraded tests to criteria via `Tests:` and `Check:`.

## Rules

- Apply `## Quality` below (executing `- Prune:` and ignoring `- Writer focus`) to in-scope tests.
- Delete or downgrade a test only when its coverage survives: cite the surviving test path and contract oracle, or the prune reason for a `- Prune:` `the past`/`nothing` prune. A downgrade must leave every retained criterion's `Check:` running a test, through replacement paths a non-removed `Check:` or `contract` command already runs. Keep uncited or uncertain tests intact and flag them, and any downgrade that would empty a `Check:`, under concerns.
- Merges/renames keep every name a retained criterion `Check` selects.
- Run only edited test files after edits; fix tests you broke and revert unjustified deletions.
- Flag needed production fixes, test-only production helpers, or apparent pre-existing defects under concerns without silently altering production or expected test behavior.

## Quality

{{quality}}

## Report

<!-- mode: lane -->
Write your whole report to `{{reportPath}}` and reply with only its status. The file's first line is exactly `Status: DONE`, `Status: BLOCKED` or `Status: NEEDS_CONTEXT`; the toolkit ignores a report with any other first line.

<!-- /mode: lane -->
Report status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; one-line summary; changed files (cite coverage-preserving edits as `<removed/downgraded test> -> <surviving test path>: <contract oracle>`, and no-coverage `the past`/`nothing` prunes as `<removed test> -> <prune reason>`); swept symbols and requirements; commands and results; concerns.

End with one fenced `json` block and nothing after:

```json
{"removed": [], "deleted": 0, "merged": 0}
```

<!-- mode: single -->
- `removed`: criteria whose `Check:` your edits left running no test (`[]` if none). The toolkit skips their checks and keeps their pre-cleanup evidence, so a wrong entry hides a check; a missed one fails at `check run`.
<!-- /mode: single -->
<!-- mode: diff -->
- `removed`: criteria whose `Check:` your edits left running no test (`[]` if none); the sweep decides the final list from these leads.
<!-- /mode: diff -->
<!-- mode: sweep -->
- `removed`: the authoritative list: criteria whose `Check:` the final tree, with every lane's edits, leaves running no test (`[]` if none). Derive it from the plan and the final tree, not from the lane reports. The toolkit skips their checks and keeps their pre-cleanup evidence, so a wrong entry hides a check; a missed one fails at `check run`.
<!-- /mode: sweep -->
- `deleted`/`merged`: non-negative integer counts.
