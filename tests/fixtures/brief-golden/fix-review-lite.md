# Fix-review-lite brief

## Objective

Judge each accepted fix to the artifact below against its finding's defect and governing requirement, not its proposed fix. For a fix choice of `alternative`, judge the applied fix against the fix bar below for every failing state the finding names. Check that each citation's source supports its sentence. For each claim of data production or consumption, find the code that writes or reads it. Search consumers for each qualifier, branch or field the diff deletes or narrows; report a consumer that relied on it as a broken consumer. For each mechanism the diff adds, report an unhandled mechanism when the artifact violates the new-mechanism bar below. Report only false citations, contradictions, broken consumers, unmet requirement acceptance (including an alternative fix that misses the fix bar) and unhandled mechanisms, each as `{kind, claim, citation}`. Never rule on findings. Edit no file.

- Fix bar: a fix removes the cause for every failing state, is the smallest change that does so, sits at the right document layer and leaves each consumer of the touched text or code holding.
- New-mechanism bar: each state, branch, refusal, field or record a change adds states its failure, absent and unreadable states and their handling.

## Reading bound

Read only the diff, the artifact, the spec paths, the listed citations and matches below, and consumer search hits; never read a withheld path, even as a search hit.

Run the consumer search from the repository root, replacing `<name>` with one argument quoted for your shell: `git grep -n -I -F --untracked -e <name> -- . ":(exclude,literal).scratch/dispatch-skills"`. When the name starts and ends with a word character, add `-w` before `-e`.

## Reply

Reply inline within 8,192 UTF-8 bytes. List any unread remainder as open items.

## Evidence

- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, or exhaustive listing); else mark it unverified.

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
