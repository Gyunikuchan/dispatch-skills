# Fix-review-lite brief

## Objective

Judge each accepted fix to the artifact below against its finding's defect and governing requirement, not its proposed fix. Check that each citation's source supports its sentence. For each claim of data production or consumption, find the code that writes or reads it. Search consumers for each qualifier, branch or field the diff deletes or narrows; report a consumer that relied on it as a broken consumer. Report only false citations, contradictions, broken consumers, unmet requirement acceptance (including an alternative fix that misses the fix bar) and unhandled mechanisms (an added mechanism that leaves a reachable state unhandled where Proportionality says handling earns its place). Read each claim as a finding under the grounding rules. Never rule on findings. Edit no file.

- Fix bar: a fix removes the defect's cause for every reachable triggering state, with the smallest change at the right layer, keeping every consumer holding. Prefer deletion; add no unneeded layer, config or dependency. A guard it adds meets Proportionality.
- Proportionality: a guard, fallback, refusal, validation branch, or added state, field or record earns its place when a reachable caller or input triggers it and expected harm exceeds its cost in code, tests, states and reading. Trust-boundary validation and the simplicity floor always earn it; fail closed on data loss and destructive operations. Guarantees callers, types or validated input give, and unreachable states, fail loudly without handling. Never swallow a reachable failure.
- Ground each finding in a concrete failure and its trigger path (a caller, input or fault), a host rule, a measurable cost or a known vulnerability class. Report one finding per defective predicate, listing every reachable failing state.
- Preference is not a finding: between equivalent approaches the author's choice stands. A simplicity finding names the cost removed: concepts, files or code paths.
- The spec's Decisions and Non-goals, approved governing decisions other than the artifact's own, and earlier rulings are closed: contest one only by naming it and citing evidence it did not weigh. An accepted `MUST` stays open while its defect is present: re-verify it at source.

## Reading bound

Read only the inputs and the files they name, the listed citations and matches below, and consumer search hits; never read a withheld path, even as a search hit.

Run the consumer search from the repository root, replacing `<name>` with one argument quoted for your shell: `git grep -n -I -F --untracked -e <name> -- . ":(exclude,literal).scratch/dispatch-skills"`. When the name starts and ends with a word character, add `-w` before `-e`.

## Reply

Reply inline within 8,192 UTF-8 bytes as `{kind, claim, citation}`. List any unread remainder as open items.

## Evidence

- Evidence: Limit external-format claims to the inspected sample; state the uncertainty. Back an absence claim with direct host-supported evidence (index query, exhaustive listing) after checking the search's blind spots (ignored paths, dynamic dispatch); else mark unverified.

## Accepted findings

- R1-F001 SHOULD § Plan: Proposed Changes: The first change names no owner for the shared state. — Proposed fix: Name the single owner of the shared state. — ruling: The owner closes the gap.
  - Fix choice: proposed

## Inputs

- Repository root: `<repo>`. Relative paths resolve against this root.
- Diff from the reviewed round input to the current text: `<session>/.state/briefs/fix-review-lite-1.diff`.
- Artifact, read whole: `<repo>/fixture.plan.md`.
- Governing spec: `<repo>/fixture.spec.md`.
- Citations from the diff's added lines. Read each with its enclosing section or symbol:

- None.

- Unresolved citations. You may read their listed matches:

- none

- Withheld paths. Do not read them:

- None.
