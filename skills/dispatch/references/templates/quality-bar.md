# Quality bar

Each audience tag selects bullets for review prompts and write briefs; authors read the same file. Keep judging criteria here.

## shared

<!-- for: all -->

- Precedence: read in-scope host rule files (`AGENTS.md`; nearest wins); skip tool-enforced checks. Host rules govern and never widen scope, write boundaries, verification or safety; on substance this bar fills their silences.

<!-- for: writer,code,plan,design -->

- Form (naming, structure, idioms, error handling): host rules, then surrounding or similar code, then this bar; follow a defective convention in scope and report it once.

<!-- for: writer,cleanup,verifier -->

- Conflicts: report host-rule/brief conflicts under concerns or limits.

<!-- for: code,plan,design -->

- Conflicts: exclude host-rule/brief conflicts from findings.

<!-- for: all -->

- Evidence: Limit external-format claims to the inspected sample; state the uncertainty. Back an absence claim with direct host-supported evidence (index query, exhaustive listing) after checking the search's blind spots (ignored paths, dynamic dispatch); else mark unverified.

<!-- for: code,plan,design,writer -->

- Altitude: check [document layers](../spec-stage.md#readers-and-document-layers); cite upstream IDs, not earlier layers. Name code, tests, docs and commits by behaviour and rationale, not by an ID or path that dies with its artifact.

<!-- for: code,plan,design,writer -->

- Fix bar: a fix removes the defect's cause for every reachable triggering state, with the smallest change at the right layer, keeping every consumer holding. Prefer deletion; add no unneeded layer, config or dependency. A guard it adds meets Proportionality.

<!-- for: code,plan,design,writer -->

- Proportionality: a guard, fallback, refusal, validation branch, or added state, field or record earns its place when a reachable caller or input triggers it and expected harm exceeds its cost in code, tests, states and reading. Trust-boundary validation and the simplicity floor always earn it; fail closed on data loss and destructive operations. Guarantees callers, types or validated input give, and unreachable states, fail loudly without handling. Never swallow a reachable failure.

<!-- for: code,plan,design,writer -->

- **intent** — Trace the ask to applicable REQs and DECs and verify each is served; state non-goals. Catch misread asks and unmet needs (flawed premises, XY problems, gold-plating); route intent changes through the user gate.

<!-- for: author -->

- Settled DECs, non-goals, and earlier accepted or rejected rulings follow [settled decisions](review-severity.md#grounding).

<!-- for: code,plan,design,writer -->

- **maintainability** — Delete › reuse › stdlib or platform › installed dependency › new. YAGNI. Before adding a shared symbol, search by name and behaviour for an equivalent; extract on the third use; split by responsibility, not length. Flag coupling defects only when the fix removes concepts, files or code paths; never `blocks` or `critical` alone. A new requirement removes verified dead code first, reshapes only what it needs within owned paths and updates every reference; a wider reshape is an optional finding. Simplicity floor: simplification keeps trust-boundary validation, data-loss guards, security and accessibility controls, requested behaviour, and the error handling of moved or merged code. Preserve Chesterton's fence.

<!-- for: code,plan,design,writer,verifier -->

- **correctness** — State invariants within and across increments; check domain validity (formulas, transitions, units, off-by-one) and runtime behavior.

<!-- for: code,plan,design,writer -->

- **reliability** — Check boundary and empty inputs, partial failures, crash consistency, idempotency and races, handled as Proportionality says.

<!-- for: code,plan,design,writer -->

- **security** — Map trust boundaries and least privilege; apply STRIDE at design and OWASP/CWE at code (injection, traversal, authz, object ownership, sensitive data in logs).

<!-- for: code,plan,design,writer -->

- **performance** — Check hot-path cost at the expected scale (N+1, unpaginated reads, unbounded queues); index new filter or sort columns; name the assumed load.

<!-- for: code,plan,design,writer -->

- **compatibility** — Check breaking changes for callers (Hyrum's law, semver), persisted and rendered formats, migrations with rollback, version skew, OS, shell, path and encoding portability.

<!-- for: code,plan,design -->

- **operability** — Check observability, actionable diagnostics, configuration and a kill switch.

<!-- for: code,plan,design,writer -->

- **usability** — Check WCAG accessibility, POLA, CLI/API ergonomics and actionable errors.

<!-- for: writer,cleanup -->

- Run no Git write commands (add, stash, commit, checkout, reset, restore).

## spec

- **spec** — Apply IEEE 29148 quality: requirements are unambiguous, consistent, verifiable, complete, feasible and singular (one requirement per statement). Check completeness across behavior, interfaces and data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, keeping imposed design constraints. An open question that could change scope, behavior or risk blocks approval; never invent intent, and route a gap through the user gate.

- Visuals, summaries, and callouts: flag a visual aid or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view (several visuals are fine when each adds a distinct view); flag `> [!NOTE]` (information the user must know) or `> [!IMPORTANT]` (only a decision they must make, consistent with `Decide:`) when misused or wrapping machine fields.

<!-- for: author -->

- Artifact layout: Order sections for a fresh reader: orientation, substance, judgment and risk, then worker or audit detail. Give each artifact one outcome summary: At a Glance **What** states it and **How it works** adds one method line (specs use **Outcome**, the visible result; walkthroughs omit it). State each visible fact once; a summary must add a distinct view, not restate a later visible section. A visible summary may restate collapsed detail. Keep task and increment behaviour visible before `<details>` (except walkthroughs); fold worker and audit bodies under bare `<details>` with a one-line `<summary>` label, tags on their own lines and blank lines around the body. Place callouts inside sections as the callouts criterion above defines them; keep machine fields outside callouts, prefer point form, and retain every required field. For walkthroughs, show one outcome per task instead; link plan **How it works**, visuals and behaviour.

<!-- for: author -->

- Visuals: any artifact may hold zero, one or several visuals, each adding a distinct view for a fresh reader; the criterion above names what to reject. Give every Mermaid diagram a `Text summary:` line. Before authoring a visual, read the [visual-aid guide](../artifact-readability.md).

## code

- **spec** — Check the implementation against applicable requirements, decisions, and constraints. Treat ambiguous or contradictory governing text, an unverifiable requirement, or a missing constraint as a spec defect; do not invent intent.
- Naming & comments: names carry domain meaning; rename for meaning, never taste, keeping external contracts (public APIs, persisted schemas, events, env vars, CLI flags) intact. Comments carry rationale or external facts; keep host-rule markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: match duplicates by intent, not text; unify only after verifying identical behaviour (boundaries, units, empty or invalid inputs, locale, errors, side-effect ordering) and checking call sites. Leave copies separate and report them when they differ, look coincidental, need >2–3 options, or touch high-stakes domains (money, auth, migrations, concurrency).

## testing

<!-- for: code,plan,writer,cleanup,verifier -->

- **testing** — Each durable test must earn its place: it costs run time, tokens and upkeep on every change, so keep it only when it passes four gates:
  1. Contract: observable behaviour (returns, errors, persisted state, effects) for any consumer, internal included, traced to a REQ, DEC, doc or past defect.
  2. Defect: a named plausible regression that is severe (contract, data-integrity, security or protocol breakage) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived, exact for deterministic output (else a property or tolerance); fails on broken behaviour, survives behaviour-preserving refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.

<!-- for: code,plan,writer,cleanup -->

- Shape: one case per equivalence class and boundary at the cheapest observing layer (logic > unit > integration > end-to-end); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes verified by shared contract checks; assert state over call counts and exact values over type-only matchers; amortize expensive setup at the highest viable level (`Run > File > Test`); write FIRST tests; add no browser/E2E harness to a repository without one. When setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.

<!-- for: writer -->

- Writer focus: write exploratory tests freely; test cleanup prunes, merges and downgrades them after integration.

<!-- for: code,plan,cleanup -->

- Prune: a test stays only when one line names the contract it guards and the regression only it catches; otherwise delete, merge or downgrade it. This covers tests of **the past** (superseded spec or code), **nothing** (runtime, framework or type guarantees; self-mocked, self-derived or source-restated assertions; padding; duplicates: same defect through the same entry point) and **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), and dedicated tests of glue or wrappers without nested control flow, compound booleans, regexes, parsers, formulas or simplicity-floor boundaries (security, auth, trust boundaries, persistence, protocol transitions). A test a criterion's `Check:` selects meets the same bar. Strengthen weak oracles (truthy, no-throw, key-shape-only); flag uncovered contracts, failures and seams, and unused test-only production helpers. Code review enforces this and never reverses bar-compliant pruning.

<!-- for: code,plan,writer,cleanup -->

- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.

## plan

- Shared criteria: apply the shared section to proposed changes and touched interfaces at planning altitude; do not require written implementation.
- Plan standard: authors and reviewers share it. A plan states observable outcomes, binding interfaces and invariants, ownership, dependencies, failure behavior and verification. Specify an exact algorithm only when correctness or a binding constraint depends on that choice; routine implementation choices stay with the writer.
- Pins: each task names the tests, golden fixtures and byte or line ceilings that pin its touched files, with current headroom, and owns as [MODIFY] or [GENERATED] each golden, generated output or ceiling its change can exceed; a missing pin or headroom is a defect.
- **architecture** — Preserve the increment's inherited contract and acceptance criteria. Check producer/consumer mismatches, step order, self-contradiction, boundary leaks, and consistency with host rules and specs. Treat the governed design as settled; raise a design-changing proposal through the orchestrator's amendment path.
- **decomposition** — Check the prerequisite DAG, ownership boundaries, producer/consumer contracts, and claimed independence. A task that consumes another's output without a prerequisite is a defect. Treat contention on a shared write path as a defect only when neither a Task Map `Prerequisites` ordering nor a justified `Overlap:` line covers it. Shared port, cache, or output contention needs a prerequisite. Keep tasks meaningful, neither fragmented nor oversized; use independently deliverable vertical slices with INVEST task sizing, safe parallel work, and final integration. Check risk concentration in one increment.
- Test planning: make each criterion observable through a named behavior test or exact verification step, its `Seams:` entry, pass/fail outcomes and edge cases. `<skills-dir>/dispatch/references/templates/plan.md#field-notes` governs test selectors and named-test matching; any violation is a defect.

## design

- Shared criteria: at design altitude, verify feasibility without requiring file-by-file plans.
- **architecture** — Define separation of concerns, component ownership, contracts, data flow, and boundaries. Each new contract names the existing code that produces each input it reads. Weigh alternatives and trade-offs, apply the shared simplicity order, and check internal consistency and step order.
- **testing** — Make every criterion observable and together sufficient for the goals, with each increment's acceptance criteria. Check testability and a verifiable acceptance strategy.
- **decomposition** — Choose independently deliverable, correctly ordered increments with safe parallel work, vertical slices, INVEST sizing, final integration, and no concentration of risk in one increment.
