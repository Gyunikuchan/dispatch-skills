# Fix-review-lite brief

## Objective

Judge each accepted fix to the artifact below against its finding's defect and governing requirement, not its proposed fix. Check each citation against its source, and each claim that data is written or read against the code. Search consumers for each qualifier, branch or field the diff deletes or narrows. Read each claim as a finding under the grounding rules. Never rule: the orchestrator does. Work read-only: output only your reply; launch no subagents.

- Fix bar: fix the root cause for every reachable trigger with the smallest change (deletion first) at the right layer, keeping consumers working.
- Proportionality: every guard, fallback or extra state needs a reachable trigger whose harm outweighs its upkeep. Always keep the simplicity floor: trust-boundary validation, security, accessibility, requested behaviour, moved error handling, fail-closed data-loss and destructive-operation guards. Let excluded states fail unhandled; never swallow reachable failures.
- Fix an exact algorithm only for correctness or a binding constraint; leave routine choices to writers.
- Ground each finding in a trigger path (caller, input, fault), host rule, measurable cost or vulnerability class; one per defective predicate, listing every reachable state.
- Coupling/simplicity findings name removed concepts, files or paths. Apply Proportionality: host-rule and reachable intent or correctness defects qualify, preference never.
- Spec DECs, Non-goals, approved governing decisions except the artifact's own, and earlier rulings are closed: contest by name only with unweighed evidence. Re-verify accepted `MUST`s at source; keep open while the defect remains.

## Reading bound

Read only the inputs and the files they name, the listed citations and matches, and consumer search hits. Find those consumers from the repository root with its code index or search tool, else `git grep -n -I -F --untracked -e <name> -- . ":(exclude,literal).scratch/dispatch-skills"` (replacing `<name>` with the symbol).

## Reply

Reply inline within 8,192 UTF-8 bytes as `{kind, claim, citation}`, with `kind` one of:

- `false citation`: its source does not support it.
- `contradiction`: two statements cannot both hold.
- `broken consumer`: it relied on what the diff deletes or narrows.
- `unmet acceptance`: a fix misses its requirement's acceptance or the fix bar.
- `unhandled mechanism`: an added mechanism misses a reachable state that Proportionality says to handle.
- `unasked change`: a fix changes what users or callers notice, and neither what asked for it nor the spec needs it.

An absence claim cites the search or run that shows it. List anything unread as open items.

## Evidence

- Evidence: tie external-format claims to inspected samples and name limits. Absence needs direct evidence across blind spots (ignored paths, dynamic dispatch); otherwise it is `not proved`.

## Questions

- R1-F001 SHOULD § Plan: Proposed Changes: The first change names no owner for the shared state. — Proposed fix: Name the single owner of the shared state. — ruling: The owner closes the gap.
  - Fix choice: proposed

## Inputs

- Repository root: `<repo>`. Relative paths resolve against this root.
- Diff from the reviewed round input to the current text: `<session>/.state/briefs/fix-review-lite-1.diff`.
- Artifact, read whole: `<repo>/fixture.plan.md`.
- Governing spec: `<repo>/fixture.spec.md`.
- Citations from the diff's added lines. Read each with its enclosing section or symbol:

- None.
