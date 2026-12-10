# Fix-review-lite brief

## Objective

Judge each accepted fix to the artifact below against its finding's defect and governing requirement, not its proposed fix. Check that each citation's source supports its sentence. For each claim of data production or consumption, find the code that writes or reads it. Search consumers for each qualifier, branch or field the diff deletes or narrows; report a consumer that relied on it as a broken consumer. Report only false citations, contradictions, broken consumers, unmet requirement acceptance (including an alternative fix that misses the fix bar) and unhandled mechanisms (an added mechanism that breaks the new-mechanism bar), each as `{kind, claim, citation}`. Read each claim as a finding under the grounding rules. Never rule on findings. Edit no file.

- Fix bar: a fix removes the cause for every reachable failing state, is the smallest change that does so, sits at the right document layer and leaves each consumer of the touched text or code holding.
- New-mechanism bar: each state, branch, refusal, field or record a change adds states its failure, absent and unreadable handling for each state a caller or input can reach.
- Proportionality: a guard, fallback, refusal, validation branch or test earns its place when a reachable caller or input triggers the state and the expected harm exceeds its cost in code, tests, states and reading; each adds permanent reading cost and a new surface for findings. Keep trust-boundary validation (attacker-controlled input is reachable) and the simplicity floor. Omit handling for guarantees that internal callers, types or validated input already give and for states no caller can reach, which fail loudly. Never swallow a reachable failure.
- Ground each finding in a concrete failure and its trigger path (a caller, input or fault), a host rule, a measurable cost or a known vulnerability class. Report one finding per defective predicate, listing every reachable failing state.
- Preference is not a finding: between equivalent approaches the author's choice stands. A simplicity finding names the cost removed: concepts, files or code paths.
- The spec's Decisions and Non-goals, approved governing decisions other than the artifact's own, and earlier rulings are closed: contest one only by naming it and citing evidence it did not weigh. An accepted `MUST` stays open while its defect is present: re-verify it at source.

## Reading bound

Read only the diff, the artifact, the spec paths, the listed citations and matches below, and consumer search hits; never read a withheld path, even as a search hit.

Run the consumer search from the repository root, replacing `<name>` with one argument quoted for your shell: `git grep -n -I -F --untracked -e <name> -- . ":(exclude,literal).scratch/dispatch-skills"`. When the name starts and ends with a word character, add `-w` before `-e`.

## Reply

Reply inline within 8,192 UTF-8 bytes. List any unread remainder as open items.

## Evidence

- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, exhaustive listing); else mark it unverified.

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
