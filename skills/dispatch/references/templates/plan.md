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

_Affected consumers, inspected callers left unchanged, reversibility, persistent effects, migrations and rollback paths, when material; omit when empty._

## Success Criteria

- [SC1] <checkable outcome> (REQ-<n> · <check|inspect|review>)

<details>
<summary>Verification fields (<n>)</summary>

- [SC1]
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

## Verification Plan

### Manual Verification

- Manual steps, edge cases, and failure scenarios.

## Agent Details

<details>
<summary>Worker constraints, automated tests & design traceability</summary>

### Constraints

- <shared limit every task must preserve>

### Automated Tests & Seams

- Seams: <test entry point>[, <test entry point>...]
- `<one executable command>`
- Covered by criteria
- None: <reason>

### Technical-Design Traceability

- Approved revision: `sha256:<64 hex>`
- Increment ID and inherited contract: I<nn> — <inherited behaviour, invariants, rollback boundary>
- Prerequisite evidence: <prerequisite completion evidence>
- Acceptance mapping: <change / test → acceptance criterion>

</details>

## Review Findings & Resolutions

_No reviews conducted yet._
````

## Field notes

Codes in backticks are lint codes; each is a warning unless called a defect.

- Layout: follow [authoring rules](quality-bar.md#spec) and the skeleton's section order (`section-order`). Omit empty optional sections; keep required machine sections and exact commands. Write no second human plan; set no word limit. Fold worker and machine bodies under labeled `<details>` blocks, tags on their own lines; a designated fold left out (task worker spec, criterion fields, `## Agent Details`) is an `unfolded-section` warning.

- At a Glance: a table that repeats Task Map IDs is `glance-restates-task-map`; link `## Task Map` instead.

- Task Map: one table with the skeleton's columns. Use `none` for no prerequisites, commas between IDs and `\|` for a literal pipe, also inside inline code. `Outcome` is the one-line deliverable; keep Paths in task details. Titles match the `### T<n>` headings (`task-map-title`; `lint run --fix` syncs them). Map edits change the governed plan hash; only Review Findings & Resolutions are excluded.

- Shared range: a [writer brief](writer-brief.md) embeds `## At a Glance`, `## Key Interfaces & Data` and `### Constraints` verbatim, the Task Map rows of the task, its direct prerequisites and dependents, then the task's `### T<n>` section, criteria and contract commands. Background, Key Decisions & Assumptions and Out of Scope stay out: put shared context in the embedded range and a binding decision in `### Constraints` or the task's `Invariants:`. Writers read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or a shared interface outside the slice. A document-writing task names its authoring-reference paths.

- Tasks: under `## Proposed Changes`, use H3 only for `### T<n> — <title>`, because the parser reads every H3 there as a task; every H4 belongs to one task. Author to the [plan standard](quality-bar.md#plan).

- Task behaviour: start each task with one or more observable bullets that say how behaviour changes. Missing bullets, or ones with only a file count or placeholder, are `task-behaviour`.

- Worker block: put task-specific `Constraints:` and `Overlap:` here, and a mandatory file constraint or exception under `Invariants:`.

- Overlap: a write path repeated by tasks with no transitive prerequisite path is `overlap` (case variants count as one path; references never count). Order the tasks, or justify each shared path with `Overlap:`. A repeat inside one task is a `duplicate-change-path` defect.

- File headings: `[DELETE]` may group comma-separated paths with one shared reason (`#### [DELETE] a.ts, b.ts`); the others use one heading per path. `[GENERATED]` names the Command and Inputs that reproduce the output; a task producing an Input is a (transitive) prerequisite. Run the generator before verification. Own each pinned output per the [quality bar](quality-bar.md#plan) `Pins:` bullet.

- Reuse: on `[NEW]` entries and on `[MODIFY]` entries that add an exported or shared symbol, helper, module or type, apply the [quality bar's](quality-bar.md#shared) reuse order. Record only the names searched and why none was reused, or `none found`; a binding decision goes in `Changes:` or `Purpose:`.

- Visuals: judge each with the [visual-aid guide](../artifact-readability.md). Put common orientation in the shared range, data shapes in Key Interfaces & Data and task views after the behaviour bullets. A depicted unchanged component is context, not a writer-owned path.

- Format changes: show a new format's exact shape and producer/consumer contracts, a changed one's before and after shapes. Label verification planned until executed.

- Triggers: a cost, size or scope trigger names an orchestrator ruling and its report; write a user stop only for a [user-gate class](../decision-frame.md#user-gate-boundaries).
  - Example: if a diff passes 400 lines, the orchestrator rules keep or split and reports it.

- Success Criteria: one visible `- [SC<n>] <outcome> (REQ-<n> · <evidence>)` line per criterion; every field sits in one `Verification fields (<n>)` fold of `- [SC<n>]` entries with two-space indented fields. A visible line without a fold entry, an entry without a visible line, or a repeated ID is a defect.

- Criteria mapping: exactly one task lists each criterion and covers its Changes, or the criterion carries `Integration:` when it spans tasks. A task-owned criterion needs Changes naming the task paths it proves; Check alone is a `criterion-task-changes` defect. Ownership names who changes the outcome, not who runs the evidence: a criterion whose `Review:` runs after integration stays with its task.

- Evidence: `check` when a command proves the outcome; `inspect` when the orchestrator proves it by reading named artifacts and appends an `inspection:SC<n>` ruling, which a later repair makes stale; `review` only for human judgement, which the user records with `manual-complete`. `inspect` and `review` need `Review:` and no Check, also with `Integration:`; a `check` criterion needs a Check. The critical-review lint applies to `review` only.

- Check: list only this criterion's tests. Select by literal behaviour title with the runner's filter (e.g. `npx jest tests/a.test.ts -t "<title>"`), fail on zero selected tests, and run each filtered file unfiltered in another Check or under Automated Tests. A Check that names test-like paths but none of the criterion's runnable Tests is `criterion-check-tests`; aggregate Checks such as `npm test` are exempt. A Check command or test file name that contains a criterion or finding ID is `plan-id-in-test-name`.

- Tests: the criterion's runnable test files plus every support file (under `fixtures/`, `helpers/` or `mocks/`) it changes or needs, each also in its Changes (`criterion-tests-path`). Each Changes path, support files included, needs its task's file heading (`criterion-change-path` defect). `criterion-check-tests` ignores support files.

- Parallel: `yes` (default: sequential) asserts the Check commands never write the worktree and runs them beside adjacent such criteria.

- Agent Details: one fold holds `### Constraints` (optional), `### Automated Tests & Seams` (required) and `### Technical-Design Traceability` (design-bound plans); `## Verification Plan` holds only human `Manual Verification`, optional when empty. When the repo resolves its own packages through ignored installed or built files, a worktree can load them from the parent checkout, so a check can pass against code that is not delivered. Then record the repo's setup command under `### Constraints`: each writer runs it in its task worktree and the orchestrator in the integration worktree, each before the first command there that depends on it. Choose a command that leaves tracked files, such as a lockfile, unchanged (e.g. `npm ci`). A repo without such packages records nothing.

- Seams: existing public test entry points that criteria check through; the orchestrator chooses them from current tests and checks each Check against them.

- Automated Tests: list other fast affected-file commands (lint rejects an exact repeat of a Check). Each is a contract command: writers run it before they submit, and `check run` records it against the integrated tree. When criterion Checks already are the automated tests, write `- Covered by criteria`, which needs at least one criterion Check (`automated-tests-unavailable`).

- Technical-Design Traceability: increment plans only. `Increment ID and inherited contract` contains each backticked span of the increment's `Rollback boundary` and `Affected contracts`, case and backticks ignored; a missing span is a `design-traceability` defect.

- Review Findings & Resolutions: generated under [review rules](../review-rules.md), one summary line and fold per round; do not edit manually.
