# Quality bar

<!-- Maintainers: audience tags select bullets for review prompts and write briefs; edit only this source, and npm run maintain writes the agent-read copy references/quality-bar.md. Keep judging criteria here. -->

## shared

<!-- for: all -->

- Precedence: nearest in-scope rules (`AGENTS.md`, `CLAUDE.md`) govern on host conventions and never widen scope or write boundaries, or weaken verification or safety; this bar fills gaps.

<!-- for: writer,code,plan,design -->

- Form (naming, structure, idioms, error style): match host rules, nearby code, then this bar to cut reading cost; local convention is no defect. Match a defective one in scope and report it once with peers, except over correctness, security or the simplicity floor.

<!-- for: writer,verifier -->

- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.

<!-- for: code,plan,design,verifier -->

- Skip what a tool already checks: reruns add no signal.

<!-- for: all -->

- <!-- slot:evidence -->Evidence: tie external-format claims to inspected samples and name limits. Absence needs direct evidence across blind spots (ignored paths, dynamic dispatch); otherwise it is `not proved`.<!-- /slot:evidence -->

<!-- for: code,plan,design,writer -->

- Altitude: check <!-- slot:document-layers -->[document layers](../spec-stage.md#readers-and-document-layers); cite upstream IDs, not earlier layers.<!-- /slot:document-layers --> Name code, tests, docs and commits by behaviour, not ephemeral artifact IDs or paths.

<!-- for: code,plan,design,writer -->

- <!-- slot:fix-bar -->Fix bar: fix the root cause for every reachable trigger with the smallest change (deletion first) at the right layer, keeping consumers working.<!-- /slot:fix-bar -->

<!-- for: code,plan,design,writer,verifier -->

- <!-- slot:proportionality -->Proportionality: every guard, fallback or extra state needs a reachable trigger whose harm outweighs its upkeep. Always keep the simplicity floor: trust-boundary validation, security, accessibility, requested behaviour, moved error handling, fail-closed data-loss and destructive-operation guards. Let excluded states fail unhandled; never swallow reachable failures.<!-- /slot:proportionality -->

<!-- for: code,plan,design,writer -->

- **intent** — Protect the ask, correctness and simplicity floor over brevity. Verify each REQ and DEC, and state non-goals; flag unasked user- or caller-visible changes (behaviour, output, data, contract), misread asks, unmet needs or XY problems.

<!-- for: code,plan,design,writer -->

- **maintainability** — Favour fewer moving parts, clear names and plain code over cleverness. Order: delete › reuse (search name/behaviour) › stdlib/platform › installed dep › new; extract on third use. Drop verified dead code first, reshape only owned paths (updating callers), know why code exists before deleting, and split by responsibility.

<!-- for: code,plan,design -->

- Structure findings: report coupling only if the fix simplifies structure (never `blocks`/`critical` alone); wider reshapes are optional.

<!-- for: code,plan,design,writer,verifier -->

- **correctness** — Check invariants across increments, formulas, transitions, units and runtime behaviour.

<!-- for: code,plan,design,writer,verifier -->

- **reliability** — Failures must not corrupt state: check empty/boundary input, partial failure, crash recovery, idempotency and races.

<!-- for: code,plan,design,writer,verifier -->

- **security** — Check trust boundaries, least privilege, injection, traversal, authz, ownership and secret or other sensitive-data leaks (including in logs) (STRIDE at design, OWASP/CWE at code).

<!-- for: code,plan,design,writer -->

- **performance** — Name assumed load; check hot paths, N+1, unpaginated reads and needed indexes.

<!-- for: code,plan,design,writer,verifier -->

- **compatibility** — Keep callers (semver, Hyrum's law) and stored/rendered formats working across migrations, rollback, skew and supported OS/shells/paths/encodings.

<!-- for: code,plan,design -->

- **operability** — Check observability, actionable diagnostics, config and kill switches for risky live changes.

<!-- for: code,plan,design,writer,verifier -->

- **usability** — Check WCAG accessibility, CLI/API ergonomics and actionable errors.

<!-- for: writer -->

- Run no Git write commands (add, stash, commit, checkout, reset, restore).

<!-- for: author -->

- Git boundary: dispatched roles run no Git write commands (`add`, `stash`, `commit`, `checkout`, `reset`, `restore`). Exception: the orchestrator may add/remove a temporary detached worktree to verify another revision without touching branches, index or caller files.

## spec

<!-- for: author -->

- Settled DECs, non-goals, and earlier accepted or rejected rulings follow [settled decisions](review-severity.md#grounding).

<!-- for: plan,design -->

- **spec** — Apply IEEE 29148 (unambiguous, consistent, verifiable, feasible, singular) and check completeness across behaviour, interfaces, data, failure/recovery, quality, assumptions and dependencies. Flag misplaced architecture/execution detail (keep imposed constraints); never invent intent—report scope/behaviour/risk ambiguities as blocking gaps.

<!-- for: plan,design -->

- Visuals and callouts: flag stale, contradictory (vs governed or `<details>` text), decorative or duplicate visuals/summaries, and misused `> [!NOTE]` (must-know info) or `> [!IMPORTANT]` (user decisions only) or callouts wrapping machine fields.

<!-- for: author -->

- Artifact layout: order `spec`, `design` and `plan` as orientation, substance, judgment/risk, then folded `## Agent Details` where present; read the [visual-aid guide](../artifact-readability.md) before adding a visual. Give each one outcome summary (At a Glance **What** + **How it works**; specs use **Outcome**). State visible facts once, keep callouts inside sections and machine fields outside. For the walkthrough HTML, write only its [story](../templates/walkthrough.md#story).

## code

- **spec** — Verify against REQs, DECs and constraints; report ambiguous, contradictory, unverifiable or missing text as a spec defect—never invent intent.
- Naming & comments: name for domain meaning (never rename external contracts); comment only rationale or external facts, keeping host markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: merge only matching intent and behaviour (wrong merges couple change). Leave/report copies that differ, are coincidental, need >2–3 options, or touch money, auth, migrations or concurrency.

## testing

<!-- for: writer -->

- **testing** — Keep a test only for REQ-, DEC-, doc- or defect-required behaviour, with a requirement-derived oracle (exact/property/tolerance) that fails on broken behaviour and survives refactors, a positive pair for each negative check, and branched error types (not wording). Delete any test you wrote here that fails this bar before replying.

<!-- for: code -->

- **testing** — Keep a test only through four gates:
  1. Contract: observes consumer-relied behaviour traced to a REQ, DEC, doc or past defect.
  2. Defect: names a plausible severe (contract, data, security, protocol) or non-obvious regression.
  3. Oracle: requirement-derived (exact/property/tolerance), fails on broken behaviour, refactor-safe, pairs negative checks with positive cases, checks error types over wording.
  4. Unique kill: no other retained test or static check catches it (static checks never prove runtime authz or transitions).

<!-- for: code,writer -->

- Shape: one case per class/boundary at the cheapest layer (logic > unit > integration > e2e), merging within one consumer scenario. Prefer contract-proved fakes and state over call counts; amortize setup high. Add no browser/E2E harness if absent; when setup outweighs risk, record the closest executable/review evidence.

<!-- for: code -->

- Prune: without one-line gate evidence, delete, merge or downgrade. Cut **the past** (superseded spec/code), **nothing** (language/type guarantees, self-mocked/restated assertions, padding, duplicate defects), **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), and tests of trivial glue/wrappers lacking branching, parsers, regexes, formulas or simplicity-floor/authz/persistence/protocol boundaries. Plan-selected tests face the same bar. Strengthen weak oracles; flag uncovered contracts, failures, seams and unused test-only production helpers; never reverse bar-compliant pruning.

## plan

- Shared criteria: apply shared criteria to proposed changes and touched interfaces at planning altitude; require no written implementation.
- Plan standard: state observable outcomes, binding interfaces/invariants, ownership, dependencies, failure behaviour and verification. <!-- slot:plan -->Fix an exact algorithm only for correctness or a binding constraint; leave routine choices to writers.<!-- /slot:plan -->
- **architecture** — Preserve inherited contracts and acceptance criteria. Check producer/consumer mismatches, step order, contradictions, boundary leaks and host/spec alignment; treat governed design as settled and escalate needed design changes.
- **decomposition** — Check the DAG, ownership, producer/consumer contracts and independence. Consuming another task's output without a prerequisite is a defect; shared write paths need `Prerequisites` ordering or a justified `Overlap:` line (ports/caches/outputs need prerequisites). Keep INVEST-sized vertical slices with safe parallelism, final integration and spread risk.
- **testing** — Make criteria observable with pass/fail outcomes and missed edge cases. Name a test file only when it is a deliverable, shared fixture or generated. Each check command must already run against the baseline and select tests (suites/folders allowed).

## design

- Shared criteria: <!-- slot:design -->verify feasibility at design altitude; require no file-by-file plans.<!-- /slot:design -->
- **architecture** — Define ownership, separation of concerns, contracts, data flow and boundaries; each new contract names existing code producing its inputs. Weigh alternatives, apply the simplicity order and check consistency/order.
- **testing** — Make criteria observable and sufficient for goals and increment acceptance, with a verifiable strategy.
- **decomposition** — Use ordered, independently deliverable, INVEST-sized vertical slices with final integration and spread risk.
