# Test cleanup brief

Work only in `{{integrationPath}}`. Edit only cleanup-owned files: test paths (`tests/`, `spec/` or `CartTests/` style directories; `test_cart.*`, `cart_test.*`, `cart.spec.*` or `CartTests.*` style files) and every path a plan criterion lists under `Tests:`; leave production code (zero temporary production mutations), docs, and plan artifacts read-only, and report any other helper or fixture need as a concern. Run no dispatch toolkit.

## Objective

Delete, merge or downgrade each test in reach that does not earn its place under `## Quality`. Leave every other test untouched.

## Scope

1. Run `git diff <base>..HEAD` and `git diff --name-only <base>..HEAD` in `{{integrationPath}}` (base `{{base}}`).
<!-- mode: single -->
2. Reach: every test in each diff-touched test file, plus tests that cover changed symbols or changed spec requirements. Search for those tests outside the touched files.
<!-- /mode: single -->
<!-- mode: diff -->
2. You clean one file-disjoint lane of a larger diff: edit only {{lanePaths}}. Reach: every test in those files, plus tests there that cover changed symbols or changed spec requirements. Report a shared helper outside your paths as a concern, because another lane or the sweep owns it.
<!-- /mode: diff -->
<!-- mode: sweep -->
2. The diff lanes are done and wrote these reports: {{laneReports}}. Read them as leads, not as truth. Reach: tests outside every lane's paths that cover changed symbols or changed spec requirements. Repair references the lanes left stale (a deleted helper, a renamed fixture, a merged test that a retained `Check:` names); you may edit any cleanup-owned path.
<!-- /mode: sweep -->
3. Read `{{planPath}}` whole; map deleted, merged, or downgraded tests to criteria via `Tests:` and `Check:`.

## Rules

- Judge each test in reach by `## Quality`, starting with `- Prune:`.
- Judge tests the diff adds or changes, and tests of changed symbols, first. When reach is too large to judge whole, stop after those, report `DONE` and list each unjudged file under concerns: a lane report with another status relaunches the lane with the same reach.
- When none of a criterion's tests earns its place, delete them all and list the criterion in `removed`, unless its `Check:` selects only one test: never remove or weaken that only test, and report a concern instead. Every other criterion keeps a running test: merges and renames keep every name its `Check:` selects.
- Run every read, search and sweep in `{{integrationPath}}`, not in another checkout or worktree, because those can hold a different tree.
- Run only edited test files after edits; fix tests you broke and revert deletions you cannot justify.
- Flag needed production fixes, test-only production helpers, or apparent pre-existing defects under concerns without silently altering production or expected test behavior.

## Quality

{{quality}}

## Report

<!-- mode: lane -->
Write your whole report to `{{reportPath}}` and reply with only its status. The file's first line is exactly `Status: DONE`, `Status: BLOCKED` or `Status: NEEDS_CONTEXT`; the toolkit ignores a report with any other first line.

<!-- /mode: lane -->
Report status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; one-line summary; changed files; commands and results; concerns. List every removed test on its own line with its reason: `<test file> › <test name>: <deleted|merged into <name>|downgraded to <layer>> — <failed gate or prune class>`.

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
- `deleted`/`merged` (sweep): count only the sweep's own edits, because the lane reports already count theirs.
<!-- /mode: sweep -->
- `deleted`/`merged`: non-negative integer counts.
