# Plan field notes

Notes that explain a lint code. Read when that lint code is reported.

- At a Glance: a table repeating Task Map IDs triggers `glance-restates-task-map`; link `## Task Map` instead.

- Keep the template section order: At a Glance, Background, Task Map and Key Interfaces & Data, then Proposed Changes, decisions and risk, Success Criteria, and last Constraints, Verification Plan and traceability. A present section out of order is a `section-order` warning; absent optional sections are ignored. Keep interfaces, ownership, prerequisites, failure behavior, compatibility, exact commands and criterion-to-check traceability. Use no fixed word limit or second human plan.

- Task behaviour: put one or more observable bullets first in the task, before its optional visual and the `Worker spec & file changes` block that holds `Constraints:` and `Overlap:`. The `task-behaviour` warning reports missing bullets and bullets containing only a file count or placeholder; place useful section visuals after the bullets under the [visual-aid guide](../artifact-readability.md).

- Diagram summary: a `mermaid` block whose next non-blank line is not `Text summary: <text>` is a `diagram-missing-summary` warning.

- Traceability: with a design-bound plan, `Increment ID and inherited contract` must contain each visible increment behaviour bullet and the `Rollback boundary` text verbatim, backticks ignored; a missing one is a `design-traceability` defect.

- Check: list only this criterion's tests. Select by literal behavior title with the project runner's filter (e.g. `npx jest tests/a.test.ts -t "<title>"`, `pytest tests/test_a.py -k "<name>"`) and fail on zero selected tests. A title-filtered Check does not cover its file; also run each filtered file unfiltered in another Check or under Automated Tests. A Check that names test-like paths but none of the criterion's runnable Tests is a `criterion-check-tests` warning; aggregate Checks such as `npm test` are exempt. A broad or slow required gate belongs in a criterion Check command. A Check command or test file name that contains a criterion or finding ID is a `plan-id-in-test-name` warning.

- Tests: the criterion's runnable test files plus every support file (helper, fixture, mock) it changes or needs, each also in its Changes. A support file (path under `fixtures/`, `helpers/` or `mocks/`) follows the same contract as any changed file: its task carries a `#### [NEW]` or `[MODIFY]` heading for it, and the criterion lists it in Changes; a Changes path with no heading is a `criterion-change-path` defect. A Tests path outside the criterion's Changes is a `criterion-tests-path` warning. Support files are not runnable tests, so `criterion-check-tests` ignores them.

- Task Map title: a title that differs from its `### T<n>` heading is a `task-map-title` warning; `lint run --fix` syncs the title from the heading.

- Automated Tests: `- Covered by criteria` states that the criterion Checks are the automated tests. A plan with that marker and no criterion Check gets an `automated-tests-unavailable` warning.

- Overlap: a write path repeated by tasks with no transitive prerequisite path is an `overlap` warning (case variants count as one path; references never count). Order the tasks, or justify each shared path with `Overlap:` on the task. A repeat inside one task is a `duplicate-change-path` defect.

- Criteria mapping: each criterion is listed by exactly one task, whose paths cover its Changes, or carries Integration when it spans tasks: a `check` criterion needs a Check, a `review` or `inspect` criterion needs none. A task-owned criterion needs Changes naming the task paths it proves; a task-owned criterion with Check alone is a `criterion-task-changes` defect. Ownership names who changes the outcome, not who runs the evidence: the orchestrator can execute a criterion's post-integration `Review:` check, while the task keeps its Changes and a review-only criterion still completes by user manual-complete and an `inspect` criterion by an orchestrator `inspection:SC<n>` ruling.

- Inspect and review: the orchestrator rules `met` on the tree it read, and a later repair makes that ruling stale; the critical-review lint applies to `review` only.

- Triggers: a cost, size or scope trigger names an orchestrator ruling and its report; write a user stop only for a [user-gate class](../decision-frame.md#user-gate-boundaries).
  - Example: if a task needs a second writer launch, the orchestrator rules split or retry and reports the ruling.
