# Quality bar

Each audience tag selects bullets for review prompts and write briefs; authors read the same file. Keep judging criteria here.

## shared

<!-- for: all -->

- Host rule files: before judging or editing, find every file that sets conventions for in-scope paths (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`, linked style guides, nested copies in scope; nearest wins); read applicable rules, skipping linter/formatter/type-checker-enforced checks.

<!-- for: all -->

- Precedence: Applicable host rule files govern first; this bar supplements them where they are silent and yields where they conflict, and preference applies only where both are silent. Host rules may tighten, never widen, scope, write boundaries, verification and safety.

<!-- for: writer,cleanup,verifier -->

- Report host-rule/brief conflicts under concerns or limits.

<!-- for: code,plan,design -->

- Exclude host-rule/brief conflicts from findings.

<!-- for: all -->

- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, exhaustive listing); else mark it unverified.

<!-- for: code,plan,design,writer,cleanup -->

- Altitude: check [document layers](../spec-stage.md#readers-and-document-layers); cite upstream IDs, not earlier layers.

<!-- for: code,plan,writer,cleanup -->

- Durable text: code, tests, docs and commits outlive plans and sessions, so name and explain by behaviour and rationale, not by an ID or path that dies with its artifact.

<!-- for: code,plan,design -->

- Fix bar: a fix removes the cause for every reachable failing state, is the smallest change that does so, sits at the right document layer and leaves each consumer of the touched text or code holding.

<!-- for: code,plan,design -->

- New-mechanism bar: each state, branch, refusal, field or record a change adds states its failure, absent and unreadable handling for each state a caller or input can reach.

<!-- for: code,plan,design -->

- Coupling: flag coupling/cohesion defects (shotgun surgery, divergent change, leaky abstractions, CQS) only when the fix removes concrete concepts, files or code paths; never `blocks` or `critical` alone.

<!-- for: code,plan,design,writer -->

- Proportionality: a guard, fallback, refusal, validation branch or test earns its place when a reachable caller or input triggers the state and the expected harm exceeds its cost in code, tests, states and reading; each adds permanent reading cost and a new surface for findings. Keep trust-boundary validation (attacker-controlled input is reachable) and the simplicity floor. Omit handling for guarantees that internal callers, types or validated input already give and for states no caller can reach, which fail loudly. Never swallow a reachable failure.

<!-- for: code,plan,design,writer -->

- **intent** — Trace the ask to applicable REQs and DECs and verify each is served; state non-goals. Serve the requested users and catch misread asks and unmet needs, such as flawed premises, XY problems, gold-plating, conflicting constraints and missing prerequisites, without adding beyond the ask. Keep the existing format of rendered output unless a recorded user decision changes it. Route intent changes through the user gate.

<!-- for: author -->

- Settled DECs, non-goals, and earlier accepted or rejected rulings follow [settled decisions](review-severity.md#grounding).

<!-- for: code,plan,design,writer -->

- **maintainability** — Delete › reuse › stdlib or platform › installed dependency › new; never add a dependency for a few lines. DRY: one source of truth; before adding an exported/shared symbol, helper, module or type, search the repository by name and behaviour for an equivalent. Extract on the third use; duplication beats wrong abstraction. YAGNI, KISS; deep modules, low coupling, high cohesion; fix root causes; split by responsibility, never by length. A fix is the smallest change that removes the defect: prefer deletion; add no layer, config or dependency it does not need. For a new requirement (not a fix), remove verified dead or superseded code first, reshape affected units as if the requirement were foundational, not a bolted-on branch, flag or special case, and update every reference (types, docs, examples, tests); a reshape beyond approved scope or owned paths is an optional finding or concern, not an edit. Simplicity floor: simplification never removes trust-boundary validation, data-loss guards, security or accessibility controls, or requested behaviour; moved or merged code keeps its error handling and validation. Preserve Chesterton's fence.

<!-- for: code,plan,design,writer,cleanup,verifier -->

- **correctness** — State system-wide invariants that hold within and across increments; check domain-valid formulas/algorithms, pre/postconditions, type-valid but domain-invalid states, valid transitions/reachable states, off-by-one errors, units/signs/scales and runtime behavior.

<!-- for: code,plan,design,writer,cleanup -->

- **reliability** — Cover reachable failure states, such as edge/boundary/empty/zero inputs, unhandled branches, partial failures and updates, atomicity/crash consistency, idempotency, races/TOCTOU, floating promises, fail-closed behavior, data loss and destructive-operation guards.

<!-- for: code,plan,design,writer -->

- **security** — Map trust boundaries and least privilege; apply STRIDE at design and OWASP/CWE at code, such as injection, traversal, escaping, authz/IDOR, isolation, input validation, object ownership and sensitive data in logs/errors.

<!-- for: code,plan,design,writer -->

- **performance** — Check hot-path cost and scale, such as Big-O, N+1 work, unpaginated reads, missing indexes (index new filter or sort columns), unbounded queues, concurrency/memory, resource closure and event-loop blocking. Judge scale against the expected load in governing spec, host docs, or deploy config, and name the assumed load.

<!-- for: code,plan,design,writer -->

- **compatibility** — Check breaking changes for affected callers (Hyrum's law, semver), persisted schemas and serialized formats, expand/contract migrations with rollback, version skew and portability across OS, shell, path and encoding.

<!-- for: code,plan,design -->

- **operability** — Check deployment and runtime operation: observability (logs, metrics, traces), actionable diagnostics, configuration and a kill switch.

<!-- for: code,plan,design,writer -->

- **usability** — Check WCAG accessibility, POLA, CLI/API ergonomics and actionable errors.

<!-- for: writer,cleanup -->

- Run no Git write commands (add, stash, commit, checkout, reset, restore).

## spec

- **spec** — Apply IEEE 29148 quality: requirements are unambiguous (one interpretation), consistent, verifiable, complete, feasible, and singular (one requirement per statement). Check completeness across behavior, interfaces and data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, keeping imposed design constraints. An open question that could change scope, behavior or risk blocks approval; never invent intent, and route a gap through the user gate.

- Visuals, summaries, and callouts: flag a visual aid or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view (several visuals are fine when each adds a distinct view); flag `> [!NOTE]` (information the user must know) or `> [!IMPORTANT]` (only a decision they must make, consistent with `Decide:`) when misused or wrapping machine fields.

<!-- for: author -->

- Artifact layout: Order sections for a fresh reader: orientation, substance, judgment and risk, then worker or audit detail. Give each artifact one outcome summary: At a Glance **What** states it and **How it works** adds one method line (specs use **Outcome**, the visible result; walkthroughs omit it). State each visible fact once; a summary must add a distinct view, not restate a later visible section. A visible summary may restate collapsed detail. Keep task and increment behaviour visible before `<details>` (except walkthroughs); fold worker and audit bodies under bare `<details>` with a one-line `<summary>` label, tags on their own lines and blank lines around the body. Place callouts inside sections as the callouts criterion above defines them; keep machine fields outside callouts, prefer point form, and retain every required field. For walkthroughs, show one outcome per task instead; link plan **How it works**, visuals and behaviour.

<!-- for: author -->

- Visuals: any artifact may hold zero, one or several visuals, each adding a distinct view for a fresh reader; the criterion above names what to reject. Give every Mermaid diagram a `Text summary:` line. Before authoring a visual, read the [visual-aid guide](../artifact-readability.md).

## code

- **spec** — Check the implementation against applicable requirements, decisions, and constraints. Treat ambiguous or contradictory governing text, an unverifiable requirement, or a missing constraint as a spec defect; do not invent intent.
- Naming & comments: one concept per term; give names domain meaning with units/qualifiers, avoiding filler (`data`, `info`, `manager`, `helper`, `util`, `temp`) and numeric suffixes. Rename for meaning, never taste; keep external contracts (public APIs, persisted schemas/keys, events, env vars, CLI flags) intact and align glossaries. Comment rationale or external facts only; lift facts into names before deleting narrating, section-label or dead-code comments, keeping host dividers (`// SECTION:`), active `TODO:`/`FIXME:` and linter/doc directives.
- Safe DRY: match duplicates by intent, not text; drop pass-through wrappers and generic `utils`/`helpers` destinations. Unify only after verifying identical behavior on boundaries/rounding/units, empty/null/invalid inputs, timezone/locale/text, errors and side-effect ordering/logging, and testing call-site nuances before migrating callers. Leave copies separate and report them (never auto-unify or gate) when they differ on any of these, look coincidental, need >2–3 options, or touch high-stakes domains (money, auth/permissions, migrations, concurrency/locking).

## testing

<!-- for: code,plan,writer,cleanup,verifier -->

- **testing** — Proof tests drive TDD and fail RED for the right reason. A durable regression-spec test changes only with intended behaviour, fails only on a real regression, and meets four gates:
  1. Contract: observable unit interface behaviour (returns, errors, persisted state, payloads, effects, invariants) for any consumer, internal included, traced to a REQ, DEC, doc or past defect.
  2. Defect: named plausible regression—severe (contract breakage, state corruption, data loss, security-boundary violation, broken protocol transition) or non-obvious (past defect or review-missed surprise).
  3. Oracle: requirement-derived and discriminating—exact for deterministic output, else a property, invariant, relation or tolerance; fails on broken behaviour, passes behaviour-preserving refactors; pair each never-happens assertion with a case where it happens, and assert the error type callers branch on, not its wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or state transitions.

<!-- for: code,plan,writer,cleanup -->

- Shape: one case per equivalence class and boundary; push failures down the fastest-first ladder (pure logic > unit/service > integration/route/component > end-to-end/browser); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes verified by shared contract/round-trip checks, asserting state over call counts, and exact values or format patterns over type-only matchers. Amortize expensive setup at the highest viable level (`Run > File > Test`); prefer FIRST tests with diagnostic failures; never add a browser/E2E harness to a repository without one. When setup or mocks outweigh regression risk, use closest executable or review evidence and record the limit.

<!-- for: writer -->

- Writer focus (task writers only; ignored by reviewers and test-cleanup): author failing RED proof tests first, implement to GREEN, and write TDD/exploratory/proof tests freely, deferring pruning, merging and tier downgrades to post-integration test cleanup.

<!-- for: code,plan,design,cleanup -->

- Prune: default-delete or downgrade unless a test positively passes all four gates at the cheapest layer (keep on doubt only if an undocumented external contract loses sole proof); downgrade over-tiered tests. Delete or merge: **the past** (tests for removed, moved or superseded spec or code); **nothing** (runtime/framework/type guarantees, self-mocked, self-derived or source-restated assertions, padding, duplicates); **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording); and dedicated tests for glue or wrappers with straight-line or light branching and no nested control flow, compound booleans, regexes, parsers, math/date formulas or simplicity-floor boundaries (security, auth, trust boundaries, persistence/atomicity, protocol transitions). Rewrite weak oracles (truthy, no-throw, key-shape-only without values) on retained contracts; flag uncovered contracts, failures and seams for coverage, plus unused test-only production helpers for removal. Code review enforces this and never reverses bar-compliant pruning/downgrades.

<!-- for: code,plan,writer,cleanup -->

- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.

## plan

- Shared criteria: apply the shared section to proposed changes and touched interfaces at planning altitude; do not require written implementation.
- Plan standard: authors and reviewers share it. A plan states observable outcomes, binding interfaces and invariants, ownership, dependencies, failure behavior and verification. Specify an exact algorithm only when correctness or a binding constraint depends on that choice; routine implementation choices stay with the writer.
- Pins: each task names the tests, golden fixtures and byte or line ceilings that pin its touched files, with current headroom, and owns as [MODIFY] or [GENERATED] each golden, generated output or ceiling its change can exceed; a missing pin or headroom is a defect.
- **architecture** — Preserve the increment's inherited contract and acceptance criteria. Check producer/consumer mismatches, step order, self-contradiction, boundary leaks, and consistency with host rules and specs. Treat the governed design as settled; raise a design-changing proposal through the orchestrator's amendment path.
- **decomposition** — Check the prerequisite DAG, ownership boundaries, producer/consumer contracts, and claimed independence. A task that consumes another's output without a prerequisite is a defect. Treat contention on a shared write path as a defect only when neither a `Requires` ordering nor a justified `Overlap:` line covers it. Shared port, cache, or output contention needs a prerequisite. Keep tasks meaningful, neither fragmented nor oversized; use independently deliverable vertical slices with INVEST task sizing, safe parallel work, and final integration. Check risk concentration in one increment.
- Test planning: make each criterion observable through a named behavior test or exact verification step, its `Seams:` entry, pass/fail outcomes and edge cases. `<skills-dir>/dispatch/references/templates/plan.md#field-notes` governs test selectors and named-test matching; any violation is a defect.

## design

- Shared criteria: at design altitude, verify feasibility without requiring file-by-file plans.
- **architecture** — Define separation of concerns, component ownership, contracts, data flow, and boundaries. Each new contract names the existing code that produces each input it reads. Weigh alternatives and trade-offs, apply the shared simplicity order, and check internal consistency and step order.
- **testing** — Make every criterion observable and together sufficient for the goals, with each increment's acceptance criteria. Check testability and a verifiable acceptance strategy.
- **decomposition** — Choose independently deliverable, correctly ordered increments with safe parallel work, vertical slices, INVEST sizing, final integration, and no concentration of risk in one increment.
