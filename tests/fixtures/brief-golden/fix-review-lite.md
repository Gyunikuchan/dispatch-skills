# Fix-review-lite brief

## Objective

Judge each accepted fix to the artifact below against its finding's defect and governing requirement, not its proposed fix. Check that each citation's source supports its sentence. For each claim of data production or consumption, find the code that writes or reads it. Search consumers for each qualifier, branch or field the diff deletes or narrows; report a consumer that relied on it as a broken consumer. Report only false citations, contradictions, broken consumers, unmet requirement acceptance (including an alternative fix that misses the fix bar) and unhandled mechanisms (an added mechanism that leaves a reachable state unhandled where Proportionality says handling earns its place). Read each claim as a finding under the grounding rules. Never rule on findings. Edit no file.

- Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.
- Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its cost in code, tests and reading. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Unreachable states (excluded by callers, types or validation) fail loudly without handling; never swallow a reachable failure.
- Ground each finding in a failure and its trigger path (caller, input, fault), a host rule, a measurable cost or a known vulnerability class; one per defective predicate, listing every reachable state.
- A coupling or simplicity finding names the concepts, files or code paths removed. Outside the simplicity floor, harm must exceed the fix's code and reading cost; host-rule and reachable intent or correctness defects do, preference never.
- Spec Decisions and Non-goals, approved governing decisions except the artifact's own, and earlier rulings are closed: contest one by name with unweighed evidence. Re-verify an accepted `MUST` at source: it stays open while its defect does.

## Reading bound

Read only the inputs and the files they name, the listed citations and matches below, and consumer search hits; never read a withheld path, even as a search hit.

Run the consumer search from the repository root, replacing `<name>` with one argument quoted for your shell: `git grep -n -I -F --untracked -e <name> -- . ":(exclude,literal).scratch/dispatch-skills"`. When the name starts and ends with a word character, add `-w` before `-e`.

## Reply

Reply inline within 8,192 UTF-8 bytes as `{kind, claim, citation}`. List any unread remainder as open items.

## Evidence

- Evidence: false claims mislead, so limit external-format claims to the inspected sample, stating limits. Absence needs direct evidence (index query, listing) covering blind spots (ignored paths, dynamic dispatch), else mark unverified.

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
