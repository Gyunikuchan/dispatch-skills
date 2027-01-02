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

#### [NEW] <relative-path>
- Purpose: Public interface and rationale.
- Reuse: <existing equivalents searched and why not reused, or none found>

#### [MODIFY] <relative-path>
- Changes: Concrete symbol/signature and behavior changes.
- Invariants: <non-obvious pre/post-condition or exception; omit for routine edits>.

#### [DELETE] <relative-path>
- Changes: Deleted symbols and cleanup.

#### [GENERATED] <relative-path>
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

Codes in backticks are lint warnings unless followed by `defect`.

- Writer briefs embed verbatim: `## At a Glance`, `## Key Interfaces & Data`, `### Constraints`, relevant `Task Map` rows, the task's `### T<n>` section, criteria and command list. Put shared context there (not in Background, Key Decisions & Assumptions or Out of Scope), and binding decisions in `### Constraints` or `Invariants:`.
- `Parent` `sha256:` is the spec's or design's `lint run` hash. Save as `<session>/<slug>.plan.md`.
- Task headings: under `## Proposed Changes`, use H3 only for `### T<n> — <title>`. Use plain `#### [ACTION]` headings (backtick paths with spaces/commas; `[NEW]`/`[GENERATED]` take one path each). Unordered tasks writing one path emit `overlap`; order them or add `Overlap:`. Declare `- Tier: utility` per the [tier rule](../verbs/plan.md).
- `Reuse:` fits `[NEW]` and shared-symbol `[MODIFY]` entries (searched names or `none found`). `Invariants:` captures non-obvious conditions writers could break unaware.
- Triggers name an orchestrator ruling; only a [user-gate class](../decision-frame.md#user-gate-boundaries) stops for the user.
- Success Criteria evidence classes (one line per criterion):

  | Class | Proved by | Fields beneath, besides `Integration:` |
  | --- | --- | --- |
  | `check` | Plan commands | None |
  | `inspect` | Orchestrator ruling (`inspection:SC<n>`) | `Review:` |
  | `review` | Human judgement (`manual-complete`) | `Review:`; `Enforcement infeasibility:` when critical (`criterion-critical-review`) |

  Format `  - Review: artifact: <path>; scenario: <bounded inspection>; pass: <observable condition>`, one per artifact (`criterion-review`). For a produced `inspect` artifact, the scenario states how and its output path under `<session>/verification/` (a utility worker produces it; the orchestrator reads and rules). Name inspected files by full repo path so clean syncs keep rulings valid. Add `  - Integration: <reason>` beneath spanning criteria. Ownership stays with the task that changes the outcome, not whoever runs the evidence.
- Runtime Scenarios: list unusual cases that checks and criteria miss (e.g. data saved before the change); verifier runs these on finished work and unproved scenarios do not block delivery (promote must-hold cases to `inspect`).
- Checks & Seams: one command per bullet; append `(integration-only)` to commands needing every task. Optional `Test paths:` names non-standard test locations (`recheckTests`). If a worktree could load stale parent packages, record a lockfile-safe setup command in `### Constraints`; writers (task worktrees) and the orchestrator (integration) run it before the first command needing it, leaving tracked files unchanged.
- Design Traceability: increment plans only; summarize inherited contract in your own words (`Affected contracts` and `Rollback boundary` already reach reviewers verbatim).
- Review Findings & Resolutions: machine-managed under [review rules](../review-rules.md#rounds-and-convergence); never edit.
