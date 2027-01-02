# Writer task {{task}}

Write only in `{{worktree}}` under this task's paths and the tests your change needs, to `{{reportPath}}`, and temporary files in `{{scratchDir}}`; an assigned review fix writes only in its absolute integration worktree, listed paths and that scratch folder; host read tools may write only their own cache or index. Never run the dispatch toolkit: its records are the orchestrator's.

## Task instructions

Goal: your Changes deliver their outcome and land without rework.

Governing spec: `{{specPath}}` (governed hash {{specHash}}); {{specScope}}. These hashes are canonical; raw SHA-256 values differ.
{{design}}
Governing plan: `{{planPath}}` (governed hash {{planHash}}). Use the slice below; read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing, read references required by Shared plan context or Task scope; reply `NEEDS_CONTEXT` if missing or unreadable. Batch independent reads and edits; start from source ranges.

1. `Constraints:`, `Overlap:`, `Invariants:` and exact algorithms bind you; decide routine choices yourself. Report out-of-scope paths and infeasible plan details. Check the plan before editing an unlisted test; leave and report one owned by an unordered task.
2. Apply Quality below (coverage is no gate). Format only with worktree config; revert untouched-line churn.
3. Iterate on targeted tests, then run one final diff pass against Quality.
4. Run full modified test files, impacted tests across layers (including text assertions) and your plan checks (excluding integration-only ones); re-run after any edit. Stop every process you started before replying.
5. Ordinary task: reply only with status (`DONE`, `BLOCKED`, `NEEDS_CONTEXT`), `{{reportPath}}`, a one-line summary, and `concerns: <n>`{{friction}}.

## Writer report

Put changed files, commands/results and concerns in the report only; list shortcuts as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>` (never below the simplicity floor).

Review fix: leave the report unchanged and reply inline with status, changed paths, and check results{{friction}}.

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
