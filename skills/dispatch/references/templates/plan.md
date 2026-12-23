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

<details>
<summary>Worker spec & file changes</summary>

- Constraints: <optional task-specific constraints, including why each non-obvious prerequisite is needed>
- Overlap: <path> — <why this unordered task also writes the path>
- Tier: <optional: utility for a well-specified, self-contained task, else coding>

- #### [NEW] <relative-path>
  - Purpose: Public interface and rationale.
  - Reuse: <existing equivalents searched and why not reused, or none found>

- #### [MODIFY] <relative-path>
  - Changes: Concrete symbol/signature and behavior changes.
  - Invariants: <non-obvious pre/post-condition or exception; omit for routine edits>.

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

- [SC1] <checkable outcome> (REQ-<n>[, REQ-<n>...] · <check|inspect|review>)
  - Review: <artifact: path; scenario: bounded inspection; pass: observable condition>
  - Enforcement infeasibility: <why deterministic enforcement is infeasible>
  - Integration: <why this criterion spans tasks>

## Verification Plan

### Manual Verification

- Manual steps, edge cases, and failure scenarios.

## Agent Details

<details>
<summary>Worker constraints, automated tests & design traceability</summary>

### Constraints

- <shared limit every task must preserve>

### Checks & Seams

- Seams: <test entry point>[, <test entry point>...]
- Test paths: <directory or file>[, <directory or file>...]
- `<one executable command>`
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

- Layout: follow [authoring rules](../quality-bar.md#spec) and the skeleton's section order (`section-order`). Omit empty optional sections; keep required machine sections and exact commands. Write no second human plan; set no word limit. Fold worker and machine bodies under labeled `<details>` blocks, tags on their own lines; a designated fold left out (task worker spec, `## Agent Details`) is an `unfolded-section` warning.

- At a Glance: a table that repeats Task Map IDs is `glance-restates-task-map`; link `## Task Map` instead.

- Task Map: one table with the skeleton's columns. Separate IDs with commas and escape a literal pipe as `\|`, also inside inline code. Keep paths in task details, because `Outcome` is a one-line deliverable. Titles match the `### T<n>` headings (`task-map-title`; `lint run --fix` syncs them). Map edits change the governed plan hash; only Review Findings & Resolutions are excluded.

- Shared range: a [writer brief](writer-brief.md) embeds `## At a Glance`, `## Key Interfaces & Data` and `### Constraints` verbatim, the Task Map rows of the task, its direct prerequisites and dependents, then the task's `### T<n>` section, its criteria and the command list. Background, Key Decisions & Assumptions and Out of Scope stay out: put shared context in the embedded range and a binding decision in `### Constraints` or the task's `Invariants:`. Writers read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or a shared interface outside the slice. A task names the path of each reference its writer must read first, and the source range when the plan author knows it.

- Tasks: under `## Proposed Changes`, use H3 only for `### T<n> — <title>`, because the parser reads every H3 there as a task; every H4 belongs to one task. Put task-specific `Constraints:`, `Overlap:` and `Tier:` in the worker block and a mandatory file constraint or exception under `Invariants:`. Author to the [plan standard](../quality-bar.md#plan).

- Tier: an optional `- Tier: utility|coding` line (once per task) picks the writer's tier; omitted means `coding`, and another value or a repeat is a `task-tier` defect. Declare `utility` only for a [well-specified, self-contained task](../verbs/plan.md); the host config then needs a `utility` entry.

- Task behaviour: start each task with one or more observable bullets that say how behaviour changes. Missing bullets, or ones with only a file count or placeholder, are `task-behaviour`.

- Overlap: a write path repeated by tasks with no transitive prerequisite path is `overlap` (case variants count as one path; references never count). Order the tasks, or justify each shared path with `Overlap:`. A repeat inside one task is a `duplicate-change-path` defect.

- File headings: `[DELETE]` and `[MODIFY]` may group comma-separated paths under one shared note (`#### [MODIFY] a.ts, b.ts`), each path keeping its own ownership; group only paths that take the same change. `[NEW]` and `[GENERATED]` use one heading per path. `[GENERATED]` names the Command and Inputs that reproduce the output; a task producing an Input is a (transitive) prerequisite. Run the generator before verification. A task owns each generated output its change alters.

- Reuse and Invariants: add each only when non-obvious, because a routine line costs every reader and tells a writer nothing. `Reuse:` fits `[NEW]` entries and `[MODIFY]` entries that add an exported or shared symbol, helper, module or type: apply the [quality bar's](../quality-bar.md#shared) reuse order and record only the names searched and why none was reused, or `none found`. `Invariants:` names a condition a writer would break unaware. A binding decision goes in `Changes:` or `Purpose:`.

- Visuals: judge each with the [visual-aid guide](../artifact-readability.md). Put common orientation in the shared range and data shapes in Key Interfaces & Data; a task view that the guide admits follows the behaviour bullets. A depicted unchanged component is context, not a writer-owned path.

- Format changes: show a new format's exact shape and producer/consumer contracts, a changed one's before and after shapes. Label verification planned until executed.

- Triggers: a cost, size or scope trigger names an orchestrator ruling and its report; write a user stop only for a [user-gate class](../decision-frame.md#user-gate-boundaries).
  - Example: if a diff passes 400 lines, the orchestrator rules keep or split and reports it.

- Success Criteria: one line per criterion, with no fold, so a reader sees every outcome without opening anything. State an observable outcome, then its requirements and evidence class in the trailing parenthesis, split by `·`: a missing or unknown class is a `criterion-evidence` defect and a missing requirement is `missing-satisfies`. Only `Review:`, `Enforcement infeasibility:` and `Integration:` may sit beneath a criterion; any other indented field or line is a `criterion-format` defect, because nothing reads it. A repeated ID is a `duplicate-id` defect.

- Criteria mapping: each criterion is in exactly one Task Map row or carries `Integration:` when it spans tasks (else a `task-criteria` defect). Ownership names who changes the outcome, not who runs the evidence: a criterion whose `Review:` runs after integration stays with its task.

- Evidence: `check` when the plan's commands prove the outcome; `inspect` when the orchestrator proves it by reading named artifacts and appends an `inspection:SC<n>` ruling, which a later repair makes stale. When an artifact must be produced first, its `Review:` scenario states how and names the output path under `<session>/verification/`; a utility worker produces it there from a copy of the session folder, kept under its own folder name, in an assigned directory outside the live session folder, and the orchestrator only reads and rules. `review` only for human judgement, which the user records with `manual-complete`. `inspect` and `review` need `Review:` (`criterion-review`); a `check` criterion takes none, because commands prove it. Each `Review:` line carries `artifact:`, `scenario:` and `pass:`, and lint checks each line; repeat the field for another artifact. The critical-review lint applies to `review` only: `criterion-critical-review` asks for `Enforcement infeasibility:`, which no other class takes.

- Agent Details: one fold holds `### Constraints` (optional), `### Checks & Seams` (required) and `### Technical-Design Traceability` (design-bound plans); `## Verification Plan` holds only human `Manual Verification`, optional when empty. When the repo resolves its own packages through ignored installed or built files, a worktree can load them from the parent checkout, so a check can pass against code that is not delivered. Then record the repo's setup command under `### Constraints`: each writer runs it in its task worktree and the orchestrator in the integration worktree, each before the first command there that depends on it. Choose a command that leaves tracked files, such as a lockfile, unchanged (e.g. `npm ci`). A repo without such packages records nothing.

- Inspection paths: name each file that an inspection reads by its full repository path, in the criterion or its `Review:` lines, because a clean sync keeps the ruling only while named paths are unchanged: outside `artifact:`, a bare name of a non-root file goes unseen; a glob or unsettled path forces a new inspection.

- Checks & Seams: list each command once, alone in its bullet, because `check run` runs every listed command once on the integrated tree; a repeat or an unreadable bullet is a `checks-command` defect. List no sub-check that a listed aggregate command already runs, because `check run` would run it twice. The list proves every `check` criterion, so a plan with one lists a command; `- None: <reason>` is only for a plan without one. List first the fast checks that each writer can run, such as the host repository's lint and type check, then the gates that need every task. Writers run the list before submitting, so name each gate that needs every task under `### Constraints` as integration-only: writers skip it, and `check run` still proves it. `Seams:` names the public entry points that tests use; a `check` criterion with no seam or `Seams: none` is `missing-seams`. `Test paths:` is optional: it names directories or files that the standard test patterns miss, so that late-fix re-checks treat them as tests and the verifier brief names them; each entry is a safe relative path.

- Technical-Design Traceability: increment plans only. `Increment ID and inherited contract` opens with the increment ID and summarizes its contract in your own words, because the review prompt shows the design's own `Affected contracts` and `Rollback boundary`; an empty summary is a `design-traceability` defect.

- Review Findings & Resolutions: generated under [review rules](../review-rules.md), one summary line and fold per round; do not edit manually.
