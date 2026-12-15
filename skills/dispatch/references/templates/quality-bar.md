# Quality bar

Each audience tag selects bullets for review prompts and write briefs; authors read the same file. Keep judging criteria here.

## shared

<!-- for: all -->

- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); they govern and never widen scope, write boundaries, verification or safety, and this bar fills their silences.

<!-- for: writer,code,plan,design -->

- Form (naming, structure, idioms, errors): follow host rules, then surrounding or similar code, then this bar; follow a defective convention in scope and report it once.

<!-- for: writer,cleanup,verifier -->

- Conflicts: report host-rule/brief conflicts as concerns or limits.

<!-- for: code,plan,design -->

- Conflicts: exclude host-rule/brief conflicts from findings. Skip what a tool already checks.

<!-- for: all -->

- Evidence: limit external-format claims to the inspected sample and state its limits. An absence claim needs direct host-supported evidence (index query, exhaustive listing) after you check the search's blind spots (ignored paths, dynamic dispatch), else mark it unverified.

<!-- for: code,plan,design,writer -->

- Altitude: check [document layers](../spec-stage.md#readers-and-document-layers); cite upstream IDs, not earlier layers. Name code, tests, docs and commits by behaviour and rationale, not by an ID or path that dies with its artifact.

<!-- for: code,plan,design,writer -->

- Fix bar: remove the cause for every reachable trigger with the smallest change at the right layer; keep every consumer working. Prefer deletion to a new layer, config or dependency.

<!-- for: code,plan,design,writer -->

- Proportionality: a guard, fallback, refusal, validation branch or added state, field or record needs a reachable trigger and expected harm above its cost in code, tests, states and reading; trust-boundary validation and the simplicity floor always qualify. Fail closed on data loss and destructive operations, let states that callers, types or validated input exclude, and unreachable states, fail loudly without handling, and never swallow a reachable failure.

<!-- for: code,plan,design,writer -->

- **intent** — Trace the ask to applicable REQs and DECs and verify each is served without gold-plating; state non-goals. Raise a misread ask, unmet need, flawed premise or XY problem, and route intent changes through the user gate.

<!-- for: code,plan,design,writer -->

- **maintainability** — YAGNI: delete › reuse › stdlib or platform › installed dependency › new. Search by name and behaviour before adding a shared symbol; extract on third use; split by responsibility, not length. A new requirement deletes verified dead code first, then reshapes only what it needs within owned paths and updates every reference. Learn why code exists before removing it. Simplicity floor, never cut: trust-boundary validation, data-loss guards, security, accessibility, requested behaviour, moved code's error handling.

<!-- for: code,plan,design -->

- Structure findings: report coupling only when the fix removes concepts, files or code paths, never as `blocks` or `critical` alone; a reshape wider than the requirement is optional.

<!-- for: code,plan,design,writer,verifier -->

- **correctness** — State invariants within and across increments; check formulas, transitions, units, off-by-one and runtime behaviour.

<!-- for: code,plan,design,writer -->

- **reliability** — Check empty and boundary input, partial failure, crash consistency, idempotency and races, handled in proportion.

<!-- for: code,plan,design,writer -->

- **security** — Check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).

<!-- for: code,plan,design,writer -->

- **performance** — At the expected scale, naming the assumed load, check hot paths, N+1, unpaginated reads, unbounded queues; index new filter or sort columns.

<!-- for: code,plan,design,writer -->

- **compatibility** — Keep callers (semver, Hyrum's law), persisted and rendered formats working through migrations with rollback and version skew, and portable across OS, shell, path and encoding.

<!-- for: code,plan,design -->

- **operability** — Check observability, actionable diagnostics, configuration and a kill switch.

<!-- for: code,plan,design,writer -->

- **usability** — WCAG accessibility, least surprise, CLI/API ergonomics, actionable errors.

<!-- for: writer,cleanup -->

- Run no Git write commands (add, stash, commit, checkout, reset, restore).

## spec

<!-- for: author -->

- Settled DECs, non-goals, and earlier accepted or rejected rulings follow [settled decisions](review-severity.md#grounding).

- **spec** — Apply IEEE 29148 quality: requirements are unambiguous, consistent, verifiable, complete, feasible and singular (one requirement per statement). Check completeness across behavior, interfaces, data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, but keep imposed design constraints. An open question that could change scope, behavior or risk blocks approval; never invent intent, and route a gap through the user gate.

- Visuals, summaries, and callouts: flag a visual or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view (zero, one or several visuals are fine when each adds a distinct view); flag `> [!NOTE]` (information the user must know) or `> [!IMPORTANT]` (only a decision they must make, consistent with `Decide:`) when misused or wrapping machine fields.

<!-- for: author -->

- Artifact layout: Order sections for a fresh reader: orientation, substance, judgment and risk, then worker or audit detail. Give each artifact one outcome summary: At a Glance **What** states it and **How it works** adds one method line (specs use **Outcome**, the visible result; walkthroughs omit it). State each visible fact once; a summary adds a distinct view and never restates a later visible section, though it may restate collapsed detail. Keep task and increment behaviour visible before `<details>` (except walkthroughs); fold worker and audit bodies under bare `<details>` with a one-line `<summary>` label, tags on their own lines and blank lines around the body. Place callouts inside sections as the criterion above defines them; keep machine fields outside callouts, prefer point form, and retain every required field. For walkthroughs, show one outcome per task instead and link plan **How it works**, visuals and behaviour. Give every Mermaid diagram a `Text summary:` line, and read the [visual-aid guide](../artifact-readability.md) before authoring a visual.

## code

- **spec** — Check the implementation against its requirements, decisions and constraints; report ambiguous, contradictory, unverifiable or missing governing text as a spec defect, never inventing intent.
- Naming & comments: names carry domain meaning; rename for meaning, not taste, never an external contract (API, schema, event, env var, CLI flag). Comment only rationale or external facts; keep host-rule markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: unify by intent only after verifying that call sites and behaviour match (boundaries, units, empty or invalid input, locale, errors, effect order). Leave and report copies that differ, look coincidental, need >2–3 options or touch money, auth, migrations or concurrency.

## testing

<!-- for: writer -->

- **testing** — Keep a durable test only for behaviour a REQ, DEC, doc or past defect requires, since each costs run time, tokens and upkeep on every change. Take the oracle from the requirement: exact if deterministic, else a property or tolerance, failing on broken behaviour, surviving refactors, with a positive case for each never-happens assertion, asserting the error type callers branch on, not wording. Write exploratory tests freely, and leave pruning, merging and tier downgrades to post-integration test cleanup.

<!-- for: code,plan,cleanup,verifier -->

- **testing** — A durable test costs run time, tokens and upkeep on every change, so it stays only when it passes four gates:
  1. Contract: it observes behaviour (returns, errors, persisted state, effects) some consumer, internal included, relies on, traced to a REQ, DEC, doc or past defect.
  2. Defect: it names a plausible regression that is severe (contract, data, security, protocol) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived; exact for deterministic output, else a property or tolerance; fails on broken behaviour, survives refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.

<!-- for: code,plan,writer,cleanup -->

- Shape: one case per equivalence class and boundary at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes proved by shared contract checks, state over call counts, exact values over type matchers, expensive setup amortized at the highest viable level (`Run > File > Test`), and FIRST tests. Add no browser/E2E harness to a repository without one; when setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.

<!-- for: code,plan,cleanup -->

- Prune: a test stays only when one line names the contract it guards and the regression only it catches; otherwise delete, merge or downgrade it. This covers tests of **the past** (superseded spec or code), **nothing** (runtime, framework or type guarantees; self-mocked, self-derived or source-restated assertions; padding; duplicates: same defect through the same entry point) and **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), and dedicated tests of glue or wrappers without nested control flow, compound booleans, regexes, parsers, formulas or simplicity-floor boundaries (security, auth, trust boundaries, persistence, protocol transitions). A test a criterion's `Check:` selects meets the same bar. Strengthen weak oracles (truthy, no-throw, key-shape-only); flag uncovered contracts, failures and seams, and unused test-only production helpers. Code review enforces this and never reverses bar-compliant pruning.

<!-- for: code,plan,writer,cleanup -->

- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.

## plan

- Shared criteria: apply the shared section to proposed changes and touched interfaces at planning altitude, without requiring written implementation.
- Plan standard: authors and reviewers share it. A plan states observable outcomes, binding interfaces and invariants, ownership, dependencies, failure behavior and verification. Specify an exact algorithm only when correctness or a binding constraint depends on that choice; routine implementation choices stay with the writer.
- Pins: each task names the tests, golden fixtures and byte or line ceilings that pin its touched files, with current headroom, and owns as [MODIFY] or [GENERATED] each golden, generated output or ceiling its change can exceed; a missing pin or headroom is a defect.
- **architecture** — Preserve the increment's inherited contract and acceptance criteria. Check producer/consumer mismatches, step order, self-contradiction, boundary leaks, and consistency with host rules and specs. Treat the governed design as settled; raise a design-changing proposal through the orchestrator's amendment path.
- **decomposition** — Check the prerequisite DAG, ownership boundaries, producer/consumer contracts and claimed independence. A task that consumes another's output without a prerequisite is a defect. Contention on a shared write path is a defect only when neither a Task Map `Prerequisites` ordering nor a justified `Overlap:` line covers it; shared port, cache or output contention needs a prerequisite. Keep tasks meaningful, neither fragmented nor oversized: independently deliverable vertical slices with INVEST task sizing, safe parallel work and final integration, and no risk concentrated in one increment.
- Test planning: make each criterion observable through a named behavior test or exact verification step, its `Seams:` entry, pass/fail outcomes and edge cases; `<skills-dir>/dispatch/references/templates/plan.md#field-notes` governs test selectors and named-test matching; any violation is a defect.

## design

- Shared criteria: at design altitude, verify feasibility without requiring file-by-file plans.
- **architecture** — Define separation of concerns, component ownership, contracts, data flow, and boundaries. Each new contract names the existing code that produces each input it reads. Weigh alternatives and trade-offs, apply the shared simplicity order, and check internal consistency and step order.
- **testing** — Make every criterion observable and together sufficient for the goals and each increment's acceptance criteria; check testability and a verifiable acceptance strategy.
- **decomposition** — Choose independently deliverable, correctly ordered increments with safe parallel work, vertical slices, INVEST sizing, final integration, and no concentration of risk in one increment.
