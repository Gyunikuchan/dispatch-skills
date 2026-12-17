# Writer task {{task}}

Write only in `{{worktree}}` under this task's paths, and to `{{reportPath}}`; an assigned review fix writes only in its absolute integration worktree and listed paths; host read tools may write only their own cache or index. Do not run the dispatch toolkit.

## Task instructions

Governing spec: `{{specPath}}` (governed hash {{specHash}}); {{specScope}}. These hashes are canonical; raw SHA-256 values differ.
{{design}}
Governing plan: `{{planPath}}` (governed hash {{planHash}}). Use the slice below; read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing a document that agents read, read the authoring references that Shared plan context or Task scope names (repo, worktree or plan base); reply `NEEDS_CONTEXT` if one is missing or unreadable.

1. `Constraints:`, `Overlap:`, `Invariants:` and exact algorithms bind you (binding decisions sit there, never in Key Decisions); decide routine choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks and owns plan edits, so report out-of-scope paths and wrong or infeasible plan details to it.
2. Apply Quality below; local coverage is optional feedback. Run full modified test files and impacted consumers, then pass every Check and contract command. Format only with worktree configuration (defaults reformat whole files); revert churn on untouched lines, reporting a concern.
3. After the checks pass, self-clean your production diff once against Quality, pruning needless guards and complexity and keeping intent, correctness, the simplicity floor, trust-boundary validation, scope, external contracts, `Shortcut:` records and exploratory tests; rerun step 2 checks after edits.
4. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `{{reportPath}}`; a one-line summary; and `concerns: <n>`.

## Writer report

Report changed files, commands/results and concerns only to `{{reportPath}}`, listing each shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`; a shortcut never crosses the simplicity floor.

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
