# Writer task T1

Write only in `<worktree>` under this task's paths and the tests your change needs, to `<session>/.state/briefs/T1-1.report.md`, and temporary files in `<session>/.state/scratch/T1-1`; an assigned review fix writes only in its absolute integration worktree, listed paths and that scratch folder; host read tools may write only their own cache or index. Never run the dispatch toolkit: its records are the orchestrator's.

## Task instructions

Goal: your Changes deliver their outcome and land without rework.

Governing spec: `<repo>/fixture.spec.md` (governed hash sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b); read it whole. These hashes are canonical; raw SHA-256 values differ.
Governing design: `<repo>/fixture.design.md` (governed hash sha256:370790fe0e3e79126dfb94b75e2007020d1d6b34b445c4289eff92d11ed3353a).
Governing plan: `<repo>/fixture.plan.md` (governed hash sha256:be0351fa98f6bd3932a8f3d33fe3e203c04626a993ee2c1e3122f083fc987a6e). Use the slice below; read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing, read references required by Shared plan context or Task scope; reply `NEEDS_CONTEXT` if missing or unreadable. Batch independent reads and edits; start from source ranges.

1. `Constraints:`, `Overlap:`, `Invariants:` and exact algorithms bind you; decide routine choices yourself. Report out-of-scope paths and infeasible plan details. Check the plan before editing an unlisted test; leave and report one owned by an unordered task.
2. Apply Quality below (coverage is no gate). Format only with worktree config; revert untouched-line churn.
3. Iterate on targeted tests, then run one final diff pass against Quality.
4. Run full modified test files, impacted tests across layers (including text assertions) and your plan checks (excluding integration-only ones); re-run after any edit. Stop every process you started before replying.
5. Ordinary task: reply only with status (`DONE`, `BLOCKED`, `NEEDS_CONTEXT`), `<session>/.state/briefs/T1-1.report.md`, a one-line summary, and `concerns: <n>`; and only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines `Dispatch friction: <rule>; <what happened>; <cost>`, with no user source or absolute path.

## Writer report

Put changed files, commands/results and concerns in the report only; list shortcuts as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>` (never below the simplicity floor).

Review fix: leave the report unchanged and reply inline with status, changed paths, and check results; and only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines `Dispatch friction: <rule>; <what happened>; <cost>`, with no user source or absolute path.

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

- [SC1] First works (REQ-1 · check)

## Plan checks

- `node first-check`
- `node second-check`

Run by the host after integration: `node contract-check`.

## Quality

- Precedence: nearest in-scope rules (`AGENTS.md`, `CLAUDE.md`) govern on host conventions and never widen scope or write boundaries, or weaken verification or safety; this bar fills gaps.
- Form (naming, structure, idioms, error style): match host rules, nearby code, then this bar to cut reading cost; local convention is no defect. Match a defective one in scope and report it once with peers, except over correctness, security or the simplicity floor.
- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.
- Evidence: tie external-format claims to inspected samples and name limits. Absence needs direct evidence across blind spots (ignored paths, dynamic dispatch); otherwise it is `not proved`.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour, not ephemeral artifact IDs or paths.
- Fix bar: fix the root cause for every reachable trigger with the smallest change (deletion first) at the right layer, keeping consumers working.
- Proportionality: every guard, fallback or extra state needs a reachable trigger whose harm outweighs its upkeep. Always keep the simplicity floor: trust-boundary validation, security, accessibility, requested behaviour, moved error handling, fail-closed data-loss and destructive-operation guards. Let excluded states fail unhandled; never swallow reachable failures.
- **intent** — Protect the ask, correctness and simplicity floor over brevity. Verify each REQ and DEC, and state non-goals; flag unasked user- or caller-visible changes (behaviour, output, data, contract), misread asks, unmet needs or XY problems.
- **maintainability** — Favour fewer moving parts, clear names and plain code over cleverness. Order: delete › reuse (search name/behaviour) › stdlib/platform › installed dep › new; extract on third use. Drop verified dead code first, reshape only owned paths (updating callers), know why code exists before deleting, and split by responsibility.
- **correctness** — Check invariants across increments, formulas, transitions, units and runtime behaviour.
- **reliability** — Failures must not corrupt state: check empty/boundary input, partial failure, crash recovery, idempotency and races.
- **security** — Check trust boundaries, least privilege, injection, traversal, authz, ownership and secret or other sensitive-data leaks (including in logs) (STRIDE at design, OWASP/CWE at code).
- **performance** — Name assumed load; check hot paths, N+1, unpaginated reads and needed indexes.
- **compatibility** — Keep callers (semver, Hyrum's law) and stored/rendered formats working across migrations, rollback, skew and supported OS/shells/paths/encodings.
- **usability** — Check WCAG accessibility, CLI/API ergonomics and actionable errors.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **spec** — Verify against REQs, DECs and constraints; report ambiguous, contradictory, unverifiable or missing text as a spec defect—never invent intent.
- Naming & comments: name for domain meaning (never rename external contracts); comment only rationale or external facts, keeping host markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: merge only matching intent and behaviour (wrong merges couple change). Leave/report copies that differ, are coincidental, need >2–3 options, or touch money, auth, migrations or concurrency.

- **testing** — Keep a test only for REQ-, DEC-, doc- or defect-required behaviour, with a requirement-derived oracle (exact/property/tolerance) that fails on broken behaviour and survives refactors, a positive pair for each negative check, and branched error types (not wording). Delete any test you wrote here that fails this bar before replying.
- Shape: one case per class/boundary at the cheapest layer (logic > unit > integration > e2e), merging within one consumer scenario. Prefer contract-proved fakes and state over call counts; amortize setup high. Add no browser/E2E harness if absent; when setup outweighs risk, record the closest executable/review evidence.
