# Writer task {{task}}

Write only in `{{worktree}}` under this task's paths, and to `{{reportPath}}`; an assigned review fix writes only in its absolute integration worktree and listed paths; host read tools may create or update only their own cache or index. Do not run the dispatch toolkit.

## Task instructions

Governing spec: `{{specPath}}` (governed hash {{specHash}}); {{specScope}}. These are canonical governed hashes; raw file SHA-256 values differ.
{{design}}
Governing plan: `{{planPath}}` (governed hash {{planHash}}). Use the slice below (shared sections and the Task Map rows of this task, its prerequisites and its dependents); read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing a document that agents read, read the authoring references that Shared plan context or Task scope names, resolved from the repo, the worktree or the plan base; reply `NEEDS_CONTEXT` if one is missing or unreadable.

1. `Constraints:`, `Overlap:`, `Invariants:` and stated exact algorithms bind you, and a decision that binds a writer sits there, never in Key Decisions; decide routine choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks. Report an out-of-scope path or a wrong or infeasible plan detail to the orchestrator, which owns plan edits.
2. Apply the Quality criteria below; local coverage is optional feedback. Run full modified test files and impacted consumers, then pass every Check and contract command. Format only with configuration found inside the worktree, since defaults reformat whole files; revert churn on untouched lines and report a concern.
3. After the checks pass, self-clean your production diff once (names, comments, safe DRY) against Quality, keeping scope, external contracts, `Shortcut:` records and exploratory tests.
4. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `{{reportPath}}`; a one-line summary; and `concerns: <n>`.

## Writer report

Report changed files, commands/results and concerns only to `{{reportPath}}`, listing each deliberate shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`; a shortcut never crosses the simplicity floor.

For a review fix, leave the original `{{reportPath}}` unchanged and reply inline with status, changed paths and check results.

## Shared plan context

{{shared}}

## Task scope

{{section}}

## Criteria

{{criteria}}

## Contract commands

{{contracts}}

## Quality

{{quality}}
