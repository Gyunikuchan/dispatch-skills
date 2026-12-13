# Plan template

Reviewers read the plan file with no other context.

Keep deliverables at the root of `.scratch/dispatch-skills/<folder>/`, tool results in `.state/results/`, and records in `session.db`, retaining the session in the workspace.

Separate each box field with blank `>` lines so it renders as its own paragraph.

````markdown
# <Goal Description>

> **Parent:** <`<design path>` · I<nn> | `<spec path>` · sha256:<hex>>
>
> **Decide:** <reader decision, or none>
>
> **Risk:** <low|med|high> — <reason>
>
> **Scope:** <components or top-level paths>

## At a Glance

- **What:** <plain-language change and why it matters>
- **How it works:** <one-line explanation>

_Optional orientation visual, only when the visual-aid guide admits it:_

```mermaid
flowchart LR
  Context --> Tasks --> Verification
```

Text summary: Tasks apply the change, then verification checks the outcome.

## Background

_Optional: current behaviour a fresh reader needs, with `file:line` pointers._

## Task Map

| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T<n> | <Task title> | <One-line deliverable> | none | SC<n>[, SC<n>...] |

## Key Interfaces & Data

- <optional contract sketch, data shape or layout tree needed by every task>

## Proposed Changes

### T<n> — <Task title>

- <How behaviour changes and works for this task; not the Task Map outcome restated.>

```mermaid
flowchart LR
  Start --> Done
```

Text summary: Optional task-local view.

<details>
<summary>Worker spec & file changes</summary>

- Constraints: <optional task-specific constraints, including why each non-obvious prerequisite is needed>
- Overlap: <path> — <why this unordered task also writes the path>

- #### [NEW] <relative-path>
  - Purpose: Public interface and rationale.
  - Reuse: <existing equivalents searched and why not reused, or none found>

- #### [MODIFY] <relative-path>
  - Changes: Concrete symbol/signature and behavior changes.
  - Invariants: Preserved pre/post-conditions; exception: <file-specific exception>.

- #### [DELETE] <relative-path>
  - Changes: Deleted symbols and cleanup.

- #### [GENERATED] <relative-path>
  - Command: `<generator command>`
  - Inputs: <relative-path>[, <relative-path>...]

</details>

## Key Decisions & Assumptions

_Tactical decisions with rationale; cite spec DEC-<n> and design AD-<n> by ID. List tactical assumptions and defaults here; open user questions belong in the governing spec Open Questions._

## Out of Scope

_Plan-local exclusions and deferred follow-ups only._

## Rollback & Blast Radius

_Include inspected callers or consumers the plan leaves unchanged when they matter for review, plus migrations and rollback paths; omit when empty._

## Success Criteria

- [SC1] <checkable outcome>
  <details>
  <summary>Verification fields</summary>

  - Satisfies: REQ-<n>[, REQ-<n>...]
  - Changes: <relative-path>[, <relative-path>...]
  - Tests: <relative-path>[, <relative-path>...]
  - Check: `<command>`
  - Evidence: <check|inspect|review>
  - Parallel: <yes|no>
  - Review: <artifact: path; scenario: bounded inspection; pass: observable condition>
  - Enforcement infeasibility: <why deterministic enforcement is infeasible>
  - Integration: <why this criterion spans tasks>

  </details>

## Constraints

<details>
<summary>Shared worker constraints</summary>

- <shared limit every task must preserve>

</details>

## Verification Plan

### Manual Verification

- Manual steps, edge cases, and failure scenarios.

<details>
<summary>Automated test commands & seams</summary>

- Seams: <test entry point>[, <test entry point>...]

### Automated Tests

- `<one executable command>`
- Covered by criteria
- None: <reason>

</details>

## Technical-Design Traceability

<details>
<summary>Design traceability</summary>

- Approved revision: `sha256:<64 hex>`
- Increment ID and inherited contract: I<nn> — <inherited behaviour, invariants, rollback boundary>
- Prerequisite evidence: <prerequisite completion evidence>
- Acceptance mapping: <change / test → acceptance criterion>

</details>

## Review Findings & Resolutions

_No reviews conducted yet._
````

## Field notes

Notes that explain a lint code live in [plan field notes](plan-field-notes.md); read the note when that code is reported.

- Layout: follow [authoring rules](quality-bar.md#spec).

- Scope: name components or top-level paths, not per-criterion file lists; each criterion's files belong in its Changes and Tests.

- Out of Scope and Rollback & Blast Radius: keep Out of Scope to plan-local exclusions and deferred follow-ups; put affected consumers, reversibility and persistent effects in Rollback & Blast Radius when material, including inspected callers left unchanged.

- Omit optional empty prose sections. Retain required machine sections and conditional fields when applicable.

- Task Map titles should match the task headings; drift is a `task-map-title` warning that `lint run --fix` syncs. Put task-specific Constraints and Overlap in the matching task's `Worker spec & file changes` block. A [writer brief](writer-brief.md) embeds the task's `### T<n>` section and its criterion blocks verbatim, so every note under the task reaches the writer: `Constraints:`, `Overlap:`, `Invariants:`, `Changes:`, `Purpose:` and `Reuse:`. Put a mandatory file constraint or exception under `Invariants:`. Notes outside the slice remain in full-plan context.

- Shared range: At a Glance, Background, Task Map and optional Key Interfaces & Data precede Proposed Changes, while Constraints follows Success Criteria. A [writer brief](writer-brief.md) embeds a slice: `## At a Glance`, `## Key Interfaces & Data` and `## Constraints` verbatim, then the Task Map header and the rows of the task, its direct prerequisites and its direct dependents, with the task's Task scope, Criteria and Contract commands. Background, Key Decisions & Assumptions and Out of Scope stay out, so put a decision that binds writers in `Constraints` or the task's `Invariants:`. Writers read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or a shared producer/consumer interface outside the slice. Put context that all tasks need in the shared range and task-specific detail under the task. For document-writing tasks, name actionable authoring-reference paths in shared context or the assigned task, relative to the repository/worktree or explicitly to the governing plan; check each path before launch.

- Visual placement: put common orientation in the shared range, data shapes in Key Interfaces & Data, and task-local views after behaviour bullets. A task diagram's text summary is a `Text summary:` line and not a bullet. A depicted unchanged component is context, not a writer-owned path. A plan may include diagrams with or without a parent design; judge each visual with the [visual-aid guide](../artifact-readability.md).

- Format changes: when a task introduces a format, show its exact shape and producer/consumer contracts; when it changes one, show concrete proposed before and after shapes and affected contracts when useful. Label verification as planned until executed.

- Collapsed detail: fold worker and machine bodies under the labeled `<details>` blocks of the skeleton. Indent criterion wrappers and fields by two spaces; retain field names and file headings.

- Technical-Design Traceability: increment plans only.

- Task Map: author one table with columns ID, Title, Outcome, Prerequisites, Criteria. Use `none` when a task has no prerequisites. Separate multiple task or criterion IDs with commas. Escape literal pipes as `\|`, including inside inline code. Rows join task sections by ID, not position. `Outcome` is the one-line deliverable; the task's visible behaviour bullets say how behaviour changes. Keep Paths in task details and shared Constraints in the shared section. Toolkit lint and brief tools read the table as authored; only `lint run --fix` rewrites it, to sync titles. Map edits change the governed plan hash; only Review Findings & Resolutions are excluded.

- Review Findings & Resolutions: generated under [review rules](../review-rules.md); do not edit manually.

- Optional: Review is required for inspect and review; Parallel `yes` (default: sequential) asserts the Check commands never write the worktree and runs them beside adjacent such criteria.

- Tasks: every H4 belongs to one task. Under `## Proposed Changes`, use H3 only for `### T<n> — <title>` task headings; the parser reads every H3 there as a task. Author to the [plan standard](quality-bar.md#plan): it judges outcomes, task boundaries, which decisions the plan binds and shared-resource prerequisites.

- Evidence class: `check` when a command proves the outcome; `inspect` when the orchestrator proves it by reading named artifacts and appends an `inspection:SC<n>` ruling; `review` only for human judgement, which the user records with `manual-complete`. A `review` or `inspect` criterion needs no Check, with or without `Integration:`.

- Triggers: a cost, size or scope trigger names an orchestrator ruling and its report; write a user stop only for a [user-gate class](../decision-frame.md#user-gate-boundaries).
  - Example: if a diff passes 400 lines, the orchestrator rules keep or split and reports the ruling.

- Seams: existing public test entry points that criteria check through; the orchestrator chooses them from current tests and checks each criterion's Check against them.

- `[DELETE]`: may group comma-separated paths under one heading with one shared reason (`#### [DELETE] a.ts, b.ts`); `[NEW]`, `[MODIFY]` and `[GENERATED]` use one heading per path.

- Reuse: on `[NEW]` entries and on `[MODIFY]` entries that add an exported or shared symbol, helper, module, or type, apply the [quality bar's](quality-bar.md#shared) reuse order. Record the names searched and why none was reused, or write `none found`. Writer briefs embed `Reuse:` with the task section, so keep it to the names searched and put a reuse decision that binds the writer in `Changes:` or `Purpose:`.

- Affected checks: criterion Check selectors give fast feedback; list other fast affected-file checks under Automated Tests (lint rejects an exact repeat). Writers run affected checks per the [writer brief](writer-brief.md).

- Automated Tests: list fast commands. Each one that no criterion lists is a contract command: writers run it before they submit, and `check run` records it against the integrated tree. When criterion Checks already are the automated tests, write `- Covered by criteria`; it adds no contract command and needs at least one criterion Check.

- `[GENERATED]`: name the Command and Inputs needed to reproduce the output; a task producing an Input must be a (transitive) prerequisite. Run the generator before verification. Own each pinned output per the [quality bar](quality-bar.md#plan) `Pins:` bullet.

- Satisfies: name the governing spec REQ IDs on every criterion; missing or unknown references are warnings.
