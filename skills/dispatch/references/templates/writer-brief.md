# Writer task {{task}}

Write only in `{{worktree}}` under this task's paths and the tests your change needs, to `{{reportPath}}`, and temporary files in `{{scratchDir}}`; an assigned review fix writes only in its absolute integration worktree, listed paths and that scratch folder; host read tools may write only their own cache or index. Never run the dispatch toolkit: its records are the orchestrator's.

## Task instructions

Goal: your Changes deliver their outcome and land without rework.

Governing spec: `{{specPath}}` (governed hash {{specHash}}); {{specScope}}. These hashes are canonical; raw SHA-256 values differ.
{{design}}
Governing plan: `{{planPath}}` (governed hash {{planHash}}). Use the slice below; read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing, read the references that Shared plan context or Task scope requires (repo, worktree or plan base); reply `NEEDS_CONTEXT` if one is missing or unreadable. Each turn re-reads your context, so group independent reads, commands and foreseeable edits. Start from the task's source ranges; read on as needed.

1. `Constraints:`, `Overlap:`, `Invariants:` and exact algorithms bind you (binding decisions sit there); decide routine choices yourself. Report out-of-scope paths and wrong or infeasible plan details. Search the plan for an unlisted test before changing it; leave and report one that another task lists, unless the Task Map orders the two, even transitively.
2. Apply Quality below; coverage is no gate. Format only with worktree configuration, as defaults reformat whole files; revert and report churn on untouched lines.
3. Iterate on fast targeted tests. When edits settle, clean your production diff once against Quality, keeping intent, correctness, the simplicity floor, trust-boundary validation, scope, external contracts and `Shortcut:` records.
4. Then run full modified test files, impacted tests in every layer (also those that only assert the old text or output) and each plan check listed as yours, except one that `### Constraints` reserves for integration; a later edit repeats them. Before any reply, review fixes included, end every command or process you started, because a reply ends your launch.
5. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `{{reportPath}}`; a one-line summary; and `concerns: <n>`{{friction}}.

## Writer report

Report changed files, commands/results and concerns only in that report, listing shortcuts under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`; a shortcut never crosses the simplicity floor.

For a review fix, leave the report unchanged and reply inline: status, changed paths, check results{{friction}}.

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
