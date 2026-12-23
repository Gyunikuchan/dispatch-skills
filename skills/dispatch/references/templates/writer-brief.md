# Writer task {{task}}

Write only in `{{worktree}}` under this task's paths, to `{{reportPath}}`, and in `{{scratchDir}}` for temporary files; an assigned review fix writes only in its absolute integration worktree, listed paths and that scratch folder; host read tools may write only their own cache or index. Do not run the dispatch toolkit.

## Task instructions

Governing spec: `{{specPath}}` (governed hash {{specHash}}); {{specScope}}. These hashes are canonical; raw SHA-256 values differ.
{{design}}
Governing plan: `{{planPath}}` (governed hash {{planHash}}). Use the slice below; read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing, read the references that Shared plan context or Task scope requires (repo, worktree or plan base); reply `NEEDS_CONTEXT` if one is missing or unreadable. Start from the source ranges that the task names, group independent reads in one turn, and read further when the change needs it.

1. `Constraints:`, `Overlap:`, `Invariants:` and exact algorithms bind you (binding decisions sit there); decide routine choices yourself. You own the changed outcome and its Changes; report out-of-scope paths and wrong or infeasible plan details.
2. Apply Quality below; local coverage is optional feedback. Format only with worktree configuration (defaults reformat whole files); revert churn on untouched lines, reporting a concern.
3. Iterate on fast targeted tests. When edits settle, clean your production diff once against Quality, pruning needless guards and complexity and keeping intent, correctness, the simplicity floor, trust-boundary validation, scope, external contracts and `Shortcut:` records; the **testing** bullet decides which of your own tests stay.
4. Then run full modified test files, impacted consumers and every plan check except those that `### Constraints` leaves to the host; a later edit repeats them. End every command or process you started (background shells, watchers, servers) before any reply, a review-fix reply included, because the reply ends your launch.
5. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `{{reportPath}}`; a one-line summary; and `concerns: <n>`{{friction}}.

## Writer report

Report changed files, commands/results and concerns only to `{{reportPath}}`, listing each shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`; a shortcut never crosses the simplicity floor.

For a review fix, leave the original `{{reportPath}}` unchanged and reply inline with status, changed paths and check results{{friction}}.

## Shared plan context

{{shared}}

## Task scope

{{section}}

## Criteria

{{criteria}}

{{excerpts}}## Plan checks

{{contracts}}

## Quality

{{quality}}
