# Code review prompt block

Kind block for `review-prompt.md`.

- `<Task Summary>` — intent from the governing spec.
- `<Spec Path>` — path to the settled governing spec, or `None`.
- `<Spec Hash>` — settled spec hash, or `None`.
- `<Plan Path>` — path to the attached plan, or `None`.
- `<Review Scope>` — preparation-supplied scope string: `Full review — changed paths: <changed paths>; comparison: <base>..<head>` on Round 1 or a rerun; `Re-review round <n> (full|narrowed) — changed paths: <changed paths>; comparison: <prev>..<curr>` or `Re-review round <n> (coverage) — changed paths: <changed paths>; comparison: <base>..<head>` on Round <n> > 1.

## opener

Review the implementation rigorously and in proportion. First verify that it delivers the original ask, beyond plan conformance, and works correctly; test assumptions. Report only reachable defects whose harm justifies the fix's cost; a speculative guard is itself a defect.

## context

- Task: <Task Summary>
- Spec Path: <Spec Path>
- Spec Hash: <Spec Hash>
- Plan: <Plan Path>

## against

- The governing spec's REQs and DECs and, when supplied, the plan's `## Success Criteria`: assess each applicable criterion from the selected diff and tests. A goal missed or met only on paper (a test passing without exercising it) is `intent`.
- Behaviour the diff adds that no REQ asks for at a consumer boundary (public API or CLI surface, outputs, persisted data, side effects, dependencies) is an `intent` finding; internal helpers and refactors are not.
- Code review does not prove that checks ran or final gates passed; separate workflow gates do.
- With a plan, its `## Key Decisions & Assumptions` are settled like the spec's DECs: propose no alternative as a fix; report a contradiction only as `intent`, citing the decision in `defect`.

Judge quality by the criteria below. Anchor reuse findings on the new symbol, citing the existing equivalent as `path:L<line>` in `defect` (reuse searches do not count toward the target); anchor a code `spec` finding on the changed code line, citing `§ Spec: <heading>` in `defect`.

## inspection

Obey an explicit Git range in Scope. Otherwise inspect unstaged, staged and untracked source and text files, excluding `.scratch/`, generated, vendored and binary paths; when those are empty, use only the caller-supplied merge-base-to-`HEAD` range, never `HEAD~1`. Inspect the changed hunks and the tests needed to verify a claim. On a `Full review`, when the diff changes a shared invariant, contract or signature, list and inspect every caller of it in this round, so later rounds do not find them one at a time. Use the repository's code-graph index (for example CodeGraph callers) when one exists, else search.

## severity

## budget

## locus

<relative-file>:L<line>

## closing

Anchor every in-scope finding on a line the diff adds or changes; a finding anchored elsewhere is `adjacent`, with its real `path:L<line>` locus.
