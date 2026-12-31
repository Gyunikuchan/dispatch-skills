# Plan template

Reviewers read the plan with no other context, so it stands alone.

Separate box fields with blank `>` lines so each renders as a paragraph.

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
<summary>Writer spec & file changes</summary>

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

## Runtime Scenarios

- <scenario>

## Agent Details

<details>
<summary>Writer constraints, checks & design traceability</summary>

### Constraints

- <shared limit every task must preserve>

### Checks & Seams

- Seams: <test entry point>[, <test entry point>...]
- Test paths: <directory or file>[, <directory or file>...]
- `<one executable command>`
- None: <reason>

### Design Traceability

- Approved revision: `sha256:<64 hex>`
- Increment ID and inherited contract: I<nn> — <inherited behaviour, invariants, rollback boundary>
- Prerequisite evidence: <prerequisite completion evidence>
- Acceptance mapping: <change → acceptance criterion>

</details>

## Review Findings & Resolutions

_No reviews conducted yet._
````

## Field notes

Codes in backticks are lint codes; each is a warning unless called a defect.

- Location & Parent: beside the spec, at `<session>/<slug>.plan.md`; `Parent` `sha256:` is the `hash` `lint run` returns for the spec or design.
- Layout: follow [authoring rules](../quality-bar.md#spec). Omit empty optional sections, write one plan for humans and writers with no word limit, and place `<details>` tags on their own lines.
- Task Map: escape literal pipes as `\|` (also in inline code), keep paths in task details; map edits change the governed plan hash (except Review Findings & Resolutions).
- Shared range: a [writer brief](writer-brief.md) embeds `## At a Glance`, `## Key Interfaces & Data` and `### Constraints` verbatim, the Task Map rows of the task, its direct prerequisites and dependents, then the task's `### T<n>` section, its criteria and the command list. Background, Key Decisions & Assumptions and Out of Scope stay out: put shared context in the embedded range and binding decisions in `### Constraints` or the task's `Invariants:`. Writers read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or a shared interface outside the slice. A task names each reference path its writer reads first, with the source range when known.
- Tasks & Tier: under `## Proposed Changes`, use H3 only for `### T<n> — <title>`, as the parser reads every H3 there as a task. Declare `- Tier: utility` by the [tier rule](../verbs/plan.md); the host config then needs a `utility` entry.
- Overlap: a write path repeated by tasks with no transitive prerequisite path is `overlap` (case variants count as one path; references never count). Order them, or justify each shared path with `Overlap:`.
- File headings: `[DELETE]` and `[MODIFY]` may group comma-separated paths taking one change (`#### [MODIFY] a.ts, b.ts`); `[NEW]` and `[GENERATED]` use one heading per path. Backtick any path holding a space or comma, as a bare path ends there. A task producing a generated Input is a (transitive) prerequisite, and a task owns each generated output its change alters. Run the generator before verification.
- Reuse and Invariants: add each only when non-obvious, as routine lines tell writers nothing. `Reuse:` fits `[NEW]` entries and `[MODIFY]` entries that add an exported or shared symbol, helper, module or type: apply the [quality bar's](../quality-bar.md#shared) reuse order and record only names searched and why none fits, or `none found`. `Invariants:` names a condition a writer would break unaware. A binding decision goes in `Changes:` or `Purpose:`.
- Visuals & format changes: judge visuals under the [visual-aid guide](../artifact-readability.md) (unchanged components shown are context, not owned paths). For format changes, show new exact shapes and producer/consumer contracts, or before/after shapes. Label verification planned until executed.
- Triggers: a cost, size or scope trigger names an orchestrator ruling and report, as only a [user-gate class](../decision-frame.md#user-gate-boundaries) stops for the user.
- Success Criteria & evidence classes (one line per criterion, unfolded so readers see every outcome):

  | Class | Proved by | Fields beneath, besides `Integration:` |
  | --- | --- | --- |
  | `check` | The plan's commands | None |
  | `inspect` | The orchestrator, which reads the named artifacts and appends an `inspection:SC<n>` ruling; a later repair makes it stale | `Review:` |
  | `review` | Human judgement only, which the user records with `manual-complete` | `Review:`; `Enforcement infeasibility:` when critical (`criterion-critical-review`) |

  Write `  - Review: artifact: <path>; scenario: <bounded inspection>; pass: <observable condition>`, one per artifact (`criterion-review`). For an artifact to produce first, the scenario states how and its output path under `<session>/verification/`; a utility worker produces it, and the orchestrator reads and rules. `  - Integration: <why this criterion spans tasks>` goes beneath any spanning criterion. Ownership names who changes the outcome, not who runs the evidence: a criterion whose `Review:` runs after integration stays with its task.
- Runtime Scenarios: the verifier runs them on the finished work. List unusual cases that checks and criteria miss, such as data saved before the change. One that must hold before delivery is an `inspect` criterion: an unproved scenario does not stop delivery.
- Inspection paths: name each file an inspection reads by its full repository path, in the criterion or its `Review:` lines, as a clean sync keeps the ruling only while named paths are unchanged: outside `artifact:`, a bare name of a non-root file goes unseen; a glob or unsettled path forces a new inspection.
- Setup command: a worktree can load the repo's own packages from the parent checkout through ignored installed or built files, so a check can pass against undelivered code. Then record it under `### Constraints`: writers run it in their task worktrees, the orchestrator in the integration worktree, before the first command needing it. It leaves tracked files, such as a lockfile, unchanged (e.g. `npm ci`). Other repos record nothing.
- Checks & Seams: list each command once, alone in its bullet; `- None: <reason>` only for plans without `check` criteria. End a command needing every task with `(integration-only)`, as in ``- `npm test` (integration-only)``: the writer brief names it as the host's, and `check run` still proves it, so adding the marker after approval is a non-intent edit. Writers run the other commands before submitting. `Seams:` names public test entry points (or `Seams: none`). Optional `Test paths:` lists safe relative directories or files that standard test patterns miss, treated as tests at landing, in the walkthrough and in re-checks (`recheckTests`).
- Design Traceability: increment plans only; summarize the inherited contract in your own words, as the review prompt already shows the design's `Affected contracts` and `Rollback boundary`.
- Review Findings & Resolutions: generated under [review rules](../review-rules.md#rounds-and-convergence), one summary line and fold per round; never edit.
