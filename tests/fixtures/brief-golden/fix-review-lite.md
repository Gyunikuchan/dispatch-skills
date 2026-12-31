# Fix-review-lite brief

## Objective

Judge each accepted fix to the artifact below against its finding's defect and governing requirement, not its proposed fix. Check each citation against its source, and each claim that data is written or read against the code. Search consumers for each qualifier, branch or field the diff deletes or narrows. Read each claim as a finding under the grounding rules. Never rule: the orchestrator does. Work read-only: output only your reply; launch no subagents.

- Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.
- Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its code, test and reading cost. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Let unreachable states (excluded by callers, types or validation) fail unhandled; never swallow a reachable failure.
- Specify an exact algorithm only when correctness or a binding constraint needs it; routine choices stay with the writer.
- Ground each finding in a failure and its trigger path (caller, input, fault), a host rule, a measurable cost or a known vulnerability class; one per defective predicate, listing every reachable state.
- A coupling or simplicity finding names the concepts, files or code paths removed. Apply Proportionality: host-rule and reachable intent or correctness defects qualify, preference never.
- Spec Decisions and Non-goals, approved governing decisions except the artifact's own, and earlier rulings are closed: contest one by name with unweighed evidence. Re-verify an accepted `MUST` at source: it stays open while its defect does.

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

- Evidence: false claims mislead: limit external-format claims to inspected samples; name limits. Absence needs direct evidence covering blind spots (ignored paths, dynamic dispatch), else it is `not proved`, like any unsettled claim.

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
