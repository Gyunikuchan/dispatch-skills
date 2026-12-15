# Writer task {{task}}

Work inside `{{worktree}}` and the task's listed paths. Outside it, write only `{{reportPath}}`; host read tools may create or update only their own cache or index. An assigned review fix writes only in its absolute integration worktree and listed paths; reply inline with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`, changed paths and check results. Preserve the original `{{reportPath}}`.

Governing spec: `{{specPath}}` (governed hash {{specHash}}); {{specScope}}. These are canonical governed hashes from the orchestrator; raw file SHA-256 values differ. Do not run the dispatch toolkit.

## Task instructions
{{design}}
Governing plan: `{{planPath}}` (governed hash {{planHash}}). Use the plan slice embedded below: shared sections and the Task Map rows of this task, its prerequisites and its dependents. Read the whole plan only when `Constraints:`, `Overlap:`, or `Invariants:` references another task or shared interface outside the slice; writer-binding decisions sit in `Constraints:` or `Invariants:`, not in Key Decisions.

For agent-consumed documents, read authoring references named in Shared plan context or Task scope (resolved from repo/worktree or plan base); report NEEDS_CONTEXT if missing or unreadable.

1. Treat plan `Constraints:`, `Overlap:`, `Invariants:` and stated exact algorithms as binding; decide routine implementation choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks.
2. After the checks pass, run one focused self-clean pass over your production diff (names, comments, safe DRY) against the Quality criteria below, preserving scope, external contracts, `Shortcut:` records, and `Writer focus` (leave test pruning, merging, and tier downgrades to post-integration test cleanup).
3. Apply the Quality criteria below (local coverage is optional feedback). Run full modified test files and impacted consumers before aggregate checks; pass every Check and contract command. Run a formatter only when the repository's own configuration resolves inside the worktree, since default settings reformat whole files; when a run rewrites untouched lines, revert that churn and report a concern. Report out-of-scope paths or wrong/infeasible plan details to the orchestrator; keep plan edits there.
4. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `{{reportPath}}`; a one-line summary; and `concerns: <n>`.

## Shared plan context

{{shared}}

## Task scope

{{section}}

## Criteria

{{criteria}}

## Contract commands

{{contracts}}

## Writer report

Report changed files, commands/results and concerns only to `{{reportPath}}`. List each deliberate shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`. A shortcut never crosses the simplicity floor.

## Quality

{{quality}}
