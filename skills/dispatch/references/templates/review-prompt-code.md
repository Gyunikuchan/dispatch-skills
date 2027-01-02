# Code review prompt block

Kind block for `review-prompt.md`.

- `<Task Summary>` — what is under review.
- `<Spec Path>` — path to the settled governing spec, or `None`.
- `<Spec Hash>` — settled spec hash, or `None`.
- `<Plan Path>` — path to the attached plan, or `None`.
- `<Review Scope>` — preparation-supplied scope string: `Full review — changed paths: <changed paths>; comparison: <base>..<head>` on Round 1 or a later whole-target round; `Re-review round <n> (full|narrowed) — changed paths: <changed paths>; comparison: <prev>..<curr>` or `Re-review round <n> (coverage) — changed paths: <changed paths>; comparison: <base>..<head>` on Round <n> > 1.

## opener

Review the implementation for intent, correctness and proportionality; question assumptions in its code beyond plan conformance.

## context

- Task: <Task Summary>
- Spec Path: <Spec Path>
- Spec Hash: <Spec Hash>
- Plan: <Plan Path>

## against

- Assess applicable spec REQs/DECs and plan `## Success Criteria` from the diff and tests; a goal missed or met only on paper is `intent`.
- Separate workflow gates prove checks ran; code review does not.
- Plan `## Key Decisions & Assumptions` are settled: propose no alternative as a fix; report contradictions only as `intent`, citing the decision in `defect`.

Anchor reuse findings on the new symbol (citing existing equivalent `path:L<line>` in `defect`), and code `spec` findings on the changed line (citing `§ Spec: <heading>`).

## inspection

Obey an explicit Git range in Scope; else inspect unstaged, staged and untracked text/source files (excluding `.scratch/`, generated, vendored and binary), or the caller-supplied merge-base..`HEAD` range if empty. On `Full review`, verify every caller of a changed shared invariant, contract or signature now. Use the code index if present, else search.

## severity

## locus

<relative-file>:L<line>

## closing

Anchor in-scope findings on diff-added/changed lines; elsewhere is `adjacent` at its real `path:L<line>` locus.
