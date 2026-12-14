# Writer task T1

Work inside `<worktree>` and the task's listed paths. Outside it, write only `<session>/.state/briefs/T1-1.report.md`; host read tools may create or update only their own cache or index. An assigned review fix writes only in its absolute integration worktree and listed paths; reply inline with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`, changed paths and check results. Preserve the original `<session>/.state/briefs/T1-1.report.md`.

Governing spec: `<repo>/fixture.spec.md` (governed hash sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b); read it whole. These are canonical governed hashes from the orchestrator; raw file SHA-256 values differ. Do not run the dispatch toolkit.

## Task instructions
Governing design: `<repo>/fixture.design.md` (governed hash sha256:370790fe0e3e79126dfb94b75e2007020d1d6b34b445c4289eff92d11ed3353a).
Governing plan: `<repo>/fixture.plan.md` (governed hash sha256:0d13be01f6b286bfdc95257a897815aa1a7410a6ea8e3ee60389147d2b04046a). Use the plan slice embedded below: shared sections and the Task Map rows of this task, its prerequisites and its dependents. Read the whole plan only when `Constraints:`, `Overlap:`, or `Invariants:` references another task or shared interface outside the slice; writer-binding decisions sit in `Constraints:` or `Invariants:`, not in Key Decisions.

For agent-consumed documents, read authoring references named in Shared plan context or Task scope (resolved from repo/worktree or plan base); report NEEDS_CONTEXT if missing or unreadable.

1. Treat plan `Constraints:`, `Overlap:`, `Invariants:` and stated exact algorithms as binding; decide routine implementation choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks.
2. After the checks pass, run one focused self-clean pass over your production diff (names, comments, safe DRY) against the checklist, preserving scope, external contracts, `Shortcut:` records, and `Writer focus` (leave test pruning, merging, and tier downgrades to post-integration test cleanup).
3. Apply the checklist below (local coverage is optional feedback). Run full modified test files and impacted consumers before aggregate checks; pass every Check and contract command. Run a formatter only when the repository's own configuration resolves inside the worktree, since default settings reformat whole files; when a run rewrites untouched lines, revert that churn and report a concern. Report out-of-scope paths or wrong/infeasible plan details to the orchestrator; keep plan edits there.
4. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `<session>/.state/briefs/T1-1.report.md`; a one-line summary; and `concerns: <n>`.

## Shared plan context

## Task Map

| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T1 | First | First works | none | SC1 |
| T2 | Second | Second works | T1 | SC2 |

## Task scope

### T1 — First

- Constraints: Preserve the first invariant.

#### [NEW] src/first.ts

- Purpose: First implementation detail.

#### [NEW] tests/first.test.ts

- Purpose: Prove the first behaviour.

## Criteria

- [SC1] First works
  - Changes: src/first.ts, tests/first.test.ts
  - Tests: tests/first.test.ts
  - Check: `node first-check`
  - Evidence: check

## Contract commands

- `node contract-check`

## Writer report

Report changed files, commands/results and concerns only to `<session>/.state/briefs/T1-1.report.md`. List each deliberate shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`. A shortcut never crosses the simplicity floor.

## Quality

- Precedence: in-scope host rule files (`AGENTS.md`, nearest wins) govern form and never widen scope, write boundaries, verification or safety; the quality bar fills their silences. Report host-rule/brief conflicts under concerns.
- Fix bar: remove the defect's cause for every reachable triggering state with the smallest change at the right layer; prefer deletion.
- Proportionality: a guard, fallback or validation branch needs a reachable trigger and harm above its cost. Trust-boundary validation and the simplicity floor always stay; fail closed on data loss. Never swallow a reachable failure.
- Reuse order: delete, reuse, stdlib or platform, installed dependency, new.
- Safe DRY: unify only duplicates of identical intent and behaviour; report the rest.
- Names carry domain meaning; comments carry rationale only.
- Intent: trace each change to its REQs and DECs; send intent changes to the user gate.
- Correctness: hold invariants and domain validity (units, transitions, off-by-one).
- Reliability: handle empty and boundary inputs, partial failure, idempotency and races.
- Security: guard trust boundaries (injection, traversal, authorization); keep secrets out of logs.
- Performance: bound hot-path cost at the expected scale.
- Compatibility: keep callers and persisted formats working and OS, shell, path and encoding handling portable.
- Usability: make errors actionable and CLI use predictable.
- Writer focus: write exploratory tests freely, because test cleanup prunes them; a durable test pins a contract with an exact oracle.
- Evidence: limit format claims to the inspected sample; back an absence claim with direct evidence or mark it unverified.
- Never run Git write commands (add, stash, commit, checkout, reset, restore).

For any judgement this checklist does not settle, read only the `## shared`, `## code` and `## testing` sections of `<skill-root>/references/templates/quality-bar.md`, and skip each bullet under a `for:` tag that names neither `all` nor `writer`.
