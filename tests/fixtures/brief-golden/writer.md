# Writer task T1

Write only in `<worktree>` under this task's paths and the tests your change needs, to `<session>/.state/briefs/T1-1.report.md`, and temporary files in `<session>/.state/scratch/T1-1`; an assigned review fix writes only in its absolute integration worktree, listed paths and that scratch folder; host read tools may write only their own cache or index. Never run the dispatch toolkit: its records are the orchestrator's.

## Task instructions

Goal: your Changes deliver their outcome and land without rework.

Governing spec: `<repo>/fixture.spec.md` (governed hash sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b); read it whole. These hashes are canonical; raw SHA-256 values differ.
Governing design: `<repo>/fixture.design.md` (governed hash sha256:370790fe0e3e79126dfb94b75e2007020d1d6b34b445c4289eff92d11ed3353a).
Governing plan: `<repo>/fixture.plan.md` (governed hash sha256:be0351fa98f6bd3932a8f3d33fe3e203c04626a993ee2c1e3122f083fc987a6e). Use the slice below; read the whole plan only when `Constraints:`, `Overlap:` or `Invariants:` references another task or shared interface outside it.

Before writing, read the references that Shared plan context or Task scope requires (repo, worktree or plan base); reply `NEEDS_CONTEXT` if one is missing or unreadable. Each turn re-reads your context, so group independent reads, commands and foreseeable edits. Start from the task's source ranges; read on as needed.

1. `Constraints:`, `Overlap:`, `Invariants:` and exact algorithms bind you (binding decisions sit there); decide routine choices yourself. Report out-of-scope paths and wrong or infeasible plan details. Search the plan for an unlisted test before changing it; leave and report one that another task lists, unless the Task Map orders the two, even transitively.
2. Apply Quality below; coverage is no gate. Format only with worktree configuration, as defaults reformat whole files; revert and report churn on untouched lines.
3. Iterate on fast targeted tests. When edits settle, clean your production diff once against Quality, keeping intent, correctness, the simplicity floor, trust-boundary validation, scope, external contracts and `Shortcut:` records.
4. Then run full modified test files, impacted tests in every layer (also those that only assert the old text or output) and each plan check listed as yours, except one that `### Constraints` reserves for integration; a later edit repeats them. Before any reply, review fixes included, end every command or process you started, because a reply ends your launch.
5. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `<session>/.state/briefs/T1-1.report.md`; a one-line summary; and `concerns: <n>`; and only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines `Dispatch friction: <rule>; <what happened>; <cost>`, with no user source or absolute path.

## Writer report

Report changed files, commands/results and concerns only in that report, listing shortcuts under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`; a shortcut never crosses the simplicity floor.

For a review fix, leave the report unchanged and reply inline: status, changed paths, check results; and only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines `Dispatch friction: <rule>; <what happened>; <cost>`, with no user source or absolute path.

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

- Precedence: read in-scope rules (e.g. `AGENTS.md`, `CLAUDE.md`; nearest wins); host-fitted, they govern but never widen scope or write boundaries, or weaken verification or safety. This bar fills gaps.
- Form (naming, structure, idioms, error style): consistency cuts reading cost, so follow host rules, nearby code, then this bar; local convention is no defect. Follow a defective one in scope, reporting it once with other instances, never over correctness, security or the simplicity floor.
- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.
- Evidence: false claims mislead: limit external-format claims to inspected samples; name limits. Absence needs direct evidence covering blind spots (ignored paths, dynamic dispatch), else it is `not proved`, like any unsettled claim.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour, never an ID or path that dies with its artifact.
- Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.
- Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its code, test and reading cost. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Let unreachable states (excluded by callers, types or validation) fail unhandled; never swallow a reachable failure.
- **intent** — Never trade the ask, functional correctness or the simplicity floor for brevity: dropped or broken behaviour ships a defect. Verify each applicable REQ and DEC; state non-goals. Flag any unasked change: behaviour, output, stored data or a contract that users or callers would notice changing and no REQ or DEC needs, even in a refactor. Report a misread ask, unmet need or XY problem.
- **maintainability** — Code is read more than written, so favour fewer moving parts, clear names and plain over short code. Simplicity order: delete › reuse (search by name and behaviour) › stdlib or platform › installed dependency › new; extract on third use. A new requirement first deletes verified dead code, then reshapes only what it needs within owned paths, updating every reference. Learn why code exists before removing it; split by responsibility, not length.
- **correctness** — Wrong results fail the ask: state invariants in and across increments; check formulas, transitions, units, runtime behaviour.
- **reliability** — Failures must not corrupt state: check empty and boundary input, partial failure, crash consistency, idempotency, races.
- **security** — Attackers exploit the unchecked: check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).
- **performance** — Cost grows with load: name the assumed load; check hot paths, N+1, unpaginated reads; index filter or sort columns if that load needs it.
- **compatibility** — Callers outlive a change: keep callers (semver, Hyrum's law) and persisted and rendered formats working through migrations, rollback and version skew, and portable across supported OS, shells, paths, encodings.
- **usability** — Users misuse what surprises or excludes them: WCAG accessibility, CLI/API ergonomics, actionable errors.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **spec** — Check the implementation against its requirements, decisions and constraints; report ambiguous, contradictory, unverifiable or missing governing text as a spec defect; never invent intent, which ships unasked behaviour.
- Naming & comments: names carry domain meaning; rename for meaning, not taste, never an external contract (API, schema, env var, CLI flag). Comment only rationale or external facts; keep host-rule markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: unify by intent only after verifying that call sites and behaviour match, since a wrong merge couples unrelated change. Leave and report copies that differ, look coincidental, need >2–3 options or touch money, auth, migrations or concurrency.

- **testing** — A durable test costs upkeep on every change, so keep one only for behaviour a REQ, DEC, doc or past defect requires, with an oracle from the requirement (exact, else a property or tolerance) that fails on broken behaviour and survives refactors, a positive case for each never-happens assertion and the error type callers branch on, not wording. Before you reply, delete each test you wrote in this task that does not meet this bullet.
- Shape: test one case per equivalence class and boundary at the cheapest observing layer (logic > unit > integration > end-to-end), merging only within one consumer scenario. Prefer typed boundary fakes proved by contract checks and state over call counts; amortize setup at the highest level. Add no browser/E2E harness to a repository lacking one; when setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
