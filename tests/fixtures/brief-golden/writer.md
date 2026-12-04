# Writer task T1

Work inside `<worktree>` and the task's listed paths. Outside it, write only `<session>/.state/briefs/T1-1.report.md` and files under `<session>/.state/briefs/T1-1.red`; host read tools may create or update only their own cache or index. An assigned review fix writes only in its absolute integration worktree and listed paths; reply inline with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`, changed paths and check results. Preserve the original `<session>/.state/briefs/T1-1.report.md` and RED evidence.

Read the governing spec whole: `<repo>/fixture.spec.md` (governed hash sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b). These are canonical governed hashes from the orchestrator; raw file SHA-256 values differ. Do not run the dispatch toolkit.

## Launch

Give each subagent a self-contained brief: objective, decisions, constraints, current state, next action and required evidence, with paths resolved and owned paths named for the recipient; never repeat workspace rule files.

Request fresh context without parent history through the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

Utility tier for this host — launch: model claude-haiku-5-5, effort medium. Launch every subagent exactly this way: try configured models in order, never substitute or inherit otherwise.

If the host cannot apply the launch, report a blocker with retained evidence; do not launch without it.

Require every launched agent to run no Git write commands and no toolkit. For tedious, simple edits inside your task paths, you may launch utility workers on explicit disjoint paths inside your task paths, with no path shared between two running utility workers; require each to launch nothing (no token limit), inspect its delta, and run task verification yourself.

## Await and continue

Await completion notices; never poll status, reread outputs or sleep-loop while work runs.

Retain handles until run end or host drop. Continue any retained agent with a concise targeted reaction when a follow-up depends on its prior reading; it keeps its model, write boundary and reply rules. Follow-ups return inline without files unless writing newly assigned paths (such as child increment continuation, newly assigned map or evidence paths, or an assigned review fix, which also replies inline), and never overwrite an existing `replyPath`, `reportPath` or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling any prior launch), or for a new review round. Never replace or duplicate work only for fresh context.

## Replies and fallback

Treat replies as claims and verify load-bearing claims at source.

When you have no tool to launch a subagent, do the work yourself and say so in your reply.

## Lead explorers

An explorer launched by the orchestrator, a child orchestrator or a writer is a lead and may nest one level; a nested explorer launches nothing.

For heavy reading outside your task paths, you may launch a research explorer that edits no files (token limit 150,000 tokens, reply size limit 8,192 UTF-8 bytes); read files you edit yourself.

## Two writers

Two writers never share a worktree. A utility worker under a writer is not a second writer.

## Write boundaries

Each role launches only the roles listed for it and writes only inside its boundary; no role runs Git write commands ([Git boundary](<<skill-root>/references/templates/quality-bar.md#shared>)).

- Utility worker (Utility; launched by the orchestrator, a child orchestrator or a writer): launches nothing; writes assigned paths only; runs no toolkit except `lint run` on an assigned map.
- Explorer, map or research (Utility; launched by the orchestrator, a child orchestrator, a lead explorer or a writer): may launch a nested explorer under its brief rule; writes its assigned map only, partial maps of nested explorers included, and replies inline (research).

## Claude Code

### Launch

Set the Agent tool's `model` and `effort` from the launch line; omit `effort` when the line says `no effort set`. When a launch rejects the model, relaunch with the next `else` model.

## Task instructions
Governing design: `<repo>/fixture.design.md` (governed hash sha256:370790fe0e3e79126dfb94b75e2007020d1d6b34b445c4289eff92d11ed3353a).
Governing plan: `<repo>/fixture.plan.md` (governed hash sha256:80dccfe6ab844766fb9a8d960f2866c0e2ccc50602cbb6f8a2844b7567263274). Use the plan sections embedded below. Read the whole plan only when `Constraints:`, `Overlap:`, or `Invariants:` references another task or shared interface outside them.

For agent-consumed documents, read authoring references named in Shared plan context or Task scope (resolved from repo/worktree or plan base); report NEEDS_CONTEXT if missing or unreadable.

1. For each `RED:` criterion, write failing tests first; run its RED command (via the RED capture command when present) and observe the failures. The RED command runs as written in the platform's subprocess shell.
2. Treat plan `Constraints:`, `Overlap:`, `Invariants:` and stated exact algorithms as binding; decide routine implementation choices yourself. You own the changed outcome and its Changes; the orchestrator runs post-integration `Evidence: review` checks.
3. After tests pass GREEN, run one focused self-clean pass over your production diff (names, comments, safe DRY) against the quality bar, preserving scope, external contracts, `Shortcut:` records, and `Writer focus` (leave test pruning, merging, and tier downgrades to post-integration test cleanup).
4. Apply the quality bar below (local coverage is optional feedback). Run full modified test files and impacted consumers before aggregate checks; pass every Check and contract command. Report out-of-scope paths or wrong/infeasible plan details to the orchestrator; keep plan edits there.
5. For the ordinary task, reply only with status `DONE`, `BLOCKED` or `NEEDS_CONTEXT`; `<session>/.state/briefs/T1-1.report.md`; a one-line summary; and `concerns: <n>`.

## Shared plan context

# Fixture work

Shared fixture context.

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
  - RED: `node first-red {files}`
  - Evidence: red

## Contract commands

- `node contract-check`

## RED capture commands

- SC1: `node "<session>/.state/briefs/T1-1.red/capture.cjs" eyJjb21tYW5kIjoibm9kZSBmaXJzdC1yZWQgXCJ0ZXN0cy9maXJzdC50ZXN0LnRzXCIiLCJjd2QiOiI8d29ya3RyZWU-IiwibG9nRGlyIjoiPHNlc3Npb24-Ly5zdGF0ZS9icmllZnMvVDEtMS5yZWQiLCJjcml0ZXJpb24iOiJTQzEifQ`

## Writer report

Report changed files, commands/results, observed RED failures and concerns only to `<session>/.state/briefs/T1-1.report.md`. List each deliberate shortcut under concerns as `Shortcut: <what>; limit: <limit>; upgrade when: <trigger>`. A shortcut never crosses the simplicity floor. Include the exact heading ## Observed RED failures. Put criterion or test-path attribution and log paths on plain-text lines directly below the heading. Do not add # or ## headings inside that section.

## Quality

- Host rule files: before judging or editing, find every file that sets conventions for in-scope paths (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`, `CODING_STANDARDS.md`, linked style guides, in-scope nested copies; nearest wins); read applicable rules, skipping linter/formatter/type-checker-enforced checks.
- Precedence: Applicable host rule files govern first. This bar supplements host rules where they are silent and yields where they conflict. Preference applies only where both are silent. Host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Report host-rule/brief conflicts under concerns or limits.
- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, or exhaustive listing); else mark it unverified.
- Altitude: check document layers (Spec owns intent, REQ acceptance, constraints and user DECs. Optional Design owns architectural strategy and ADs. Plan owns tactics, tasks, interfaces and verification. Implementation owns routine writer choices. Walkthrough owns delivered behavior, evidence, deviations and findings. Cite upstream IDs instead of restating their layer.)
- **intent** — Trace the ask to applicable REQs and DECs and verify each is served; map goals to requirements to changes, and state non-goals. Serve the requested users; catch misread asks, unmet needs, unstated assumptions, flawed premises, gold-plating, XY problems, conflicting constraints, and missing prerequisites without adding beyond the ask. Keep the existing format of rendered output unless a recorded user decision changes it. Route intent changes through the user gate.
- **maintainability** — Delete › reuse › stdlib or platform › installed dependency › new; never add a dependency for a few lines. DRY: one source of truth; search the repository by name and behaviour for an existing equivalent before adding an exported/shared symbol, helper, module or type. Rule of three: extract on third use; duplication beats wrong abstraction. YAGNI, KISS; deep modules, low coupling, high cohesion; drop needless branches, fix root causes. Split by responsibility, never by length; no length-only helpers. A fix or remedy is the smallest change that removes the defect: prefer deletion; add no layer, config or dependency the defect does not need. For a new requirement (not a fix), remove verified dead or superseded code first, reshape affected units as if the requirement were foundational, not a bolted-on branch, flag or special case, and update every reference (types, docs, examples, tests); a reshape beyond approved scope or owned paths is an optional finding or concern, not an edit. Simplicity floor: simplification never removes trust-boundary validation, data-loss guards, security or accessibility controls, or requested behaviour; moved or merged code keeps its error handling and validation. Preserve Chesterton's fence; names/docs/comments explain why and track behaviour. Flag coupling/cohesion defects (shotgun surgery, divergent change, leaky abstractions, CQS) only when the fix removes concrete concepts, files, or code paths; never `blocks` or `critical` alone.
- **correctness** — State system-wide invariants that hold within and across increments; check domain-valid formulas/algorithms, pre/postconditions, invariants, type-valid but domain-invalid states, valid transitions/reachable states, off-by-one errors, units/signs/scales, runtime behavior, and type validity.
- **reliability** — Cover edge/boundary/empty/zero inputs, unhandled branches, partial failures and updates, atomicity/crash consistency, idempotency, races/TOCTOU, floating promises, fail-closed behavior, data loss, and destructive-operation guards.
- **security** — Map trust boundaries and least privilege; apply OWASP/CWE: check injection, traversal, escaping, authz/IDOR, isolation, input validation, object ownership, and sensitive data in logs/errors.
- **performance** — Check hot-path Big-O, N+1 work, unpaginated reads, missing indexes (index new filter or sort columns), backpressure, bounded queues, concurrency/memory, closed handles and resource closure, and event-loop blocking. Judge scale against the expected load in governing spec, host docs, or deploy config, and name the assumed load.
- **compatibility** — Check breaking changes, Hyrum's law, semver, expand/contract migrations, rollback, version skew with graceful degradation, affected callers, persisted schemas and serialized formats, and portability across OS, shell, path, and encoding.
- **operability** — Check deployment and runtime operation, observability through logs, metrics, and traces, actionable diagnostics, configuration, and a kill switch.
- **usability** — Check WCAG accessibility, POLA (least astonishment), accessible UI, CLI/API ergonomics, and actionable errors.
- Run no Git write commands (add, stash, commit, checkout, reset, restore).

- **spec** — Check the implementation against applicable requirements, decisions, and constraints. Treat ambiguous or contradictory governing text, an unverifiable requirement, or a missing constraint as a spec defect; do not invent intent.
- Naming & comments: one concept per term; give names domain meaning with units/qualifiers, avoiding filler (`data`, `info`, `manager`, `helper`, `util`, `temp`) and arbitrary numeric suffixes. Rename for meaning, never taste; keep external contracts (public APIs, exports, persisted schemas/keys, events, env vars, CLI flags) intact and align glossaries. Comment rationale or external facts only; lift facts into names before deleting narrating, non-host section-label, or dead-code comments, keeping host dividers (`// SECTION:`), active `TODO:`/`FIXME:`, and linter/doc directives.
- Safe DRY: match duplicates by intent, not text; drop pass-through wrappers and generic `utils`/`helpers` destinations. Unify only after verifying identical behavior across all five axes—boundaries/rounding/units, empty/null/invalid inputs, timezone/locale/text, errors, and side-effect ordering/logging—and testing call-site nuances before migrating callers. Leave copies separate and report them (never auto-unify or gate) when they differ on any axis, look coincidental, need >2–3 options, or touch high-stakes domains (money, auth/permissions, migrations, concurrency/locking).
- Tooling: skip issues that configured linters, formatters, or type checkers enforce.

- **testing** — Proof tests drive TDD and fail RED for the right reason. A durable regression-spec test changes only with intended behaviour, fails only on a real regression, and meets four gates:
  1. Contract: observable unit interface behaviour (returns, errors, persisted state, payloads, required/prohibited effects, invariants) for any consumer, internal included, traced to a REQ, DEC, doc or past defect.
  2. Defect: named plausible regression—severe (contract breakage, state corruption, data loss, security-boundary violation, broken protocol transition) or non-obvious (past defect or review-missed surprise).
  3. Oracle: requirement-derived and discriminating—exact for deterministic output, else a property, invariant, relation or tolerance; fails on broken behaviour, passes behaviour-preserving refactors; pair each never-happens assertion with a case where it happens, and assert the error type callers branch on, not its wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or state transitions.
- Shape: one case per equivalence class and boundary; push failures down the fastest-first ladder (pure logic > unit/service > integration/route/component > end-to-end/browser); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes verified by shared contract/round-trip checks, asserting state over call counts, exact literal values, and format-pattern assertions over type-only matchers. Amortize expensive setup at the highest viable level (`Run > File > Test`); prefer FIRST tests with diagnostic failures; never add a browser/E2E harness to a repository without one. When setup or mocks outweigh regression risk, use closest executable or review evidence and record the limit.
- Writer focus (task writers only; ignored by reviewers and test-cleanup): author failing RED proof tests first, implement to GREEN, and take free reign to author TDD/exploratory/proof tests, deferring pruning, merging, and tier downgrades to post-integration test cleanup.
- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour; never cite plan artifacts (criterion, task or finding IDs, plan or session paths).
