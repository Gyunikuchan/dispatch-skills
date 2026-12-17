# Quality bar

Each audience tag selects bullets for review prompts and write briefs; authors read the same file. Keep judging criteria here.

## shared

<!-- for: all -->

- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); fitted to the host, they govern and never widen scope, write boundaries, verification or safety. This bar fills gaps.

<!-- for: writer,code,plan,design -->

- Form: consistency cuts reading cost: follow host rules, then nearby code, then this bar; local convention is no defect. Follow a defective in-scope convention, reporting it once with other instances.

<!-- for: writer,cleanup,verifier -->

- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.

<!-- for: code,plan,design -->

- Conflicts: exclude host-rule/brief conflicts from findings. Skip what a tool already checks: reruns add no signal.

<!-- for: all -->

- Evidence: false claims mislead, so limit external-format claims to the inspected sample, stating limits. Absence needs direct evidence (index query, listing) covering blind spots (ignored paths, dynamic dispatch), else mark unverified.

<!-- for: code,plan,design,writer -->

- Altitude: check [document layers](../spec-stage.md#readers-and-document-layers); cite upstream IDs, not earlier layers. Name code, tests, docs and commits by behaviour, not by an ID or path that dies with its artifact.

<!-- for: code,plan,design,writer -->

- Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.

<!-- for: code,plan,design,writer -->

- Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its cost in code, tests and reading. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Unreachable states (excluded by callers, types or validation) fail loudly without handling; never swallow a reachable failure.

<!-- for: code,plan,design,writer -->

- **intent** — The ask, functional correctness and the simplicity floor are never traded for brevity: dropped or broken behaviour ships a defect. Verify each applicable REQ and DEC is served; state non-goals. Flag gold-plating (consumer-boundary behaviour no REQ asks for, never internal helpers or refactors). Report a misread ask, unmet need, XY problem or intent change.

<!-- for: code,plan,design,writer -->

- **maintainability** — Agents and developers read and change code more than they write it, so favour fewer moving parts, clean code and clear names. Simplicity order: delete › reuse (search by name and behaviour) › stdlib or platform › installed dependency › new; extract on third use. A new requirement first deletes verified dead code, then reshapes only what it needs within owned paths, updating every reference. Learn why code exists before removing it; split by responsibility, not length.

<!-- for: code,plan,design -->

- Structure findings: report coupling only when the fix simplifies structure, never as `blocks` or `critical` alone (coupling breaks no user); a wider reshape is optional.

<!-- for: code,plan,design,writer,verifier -->

- **correctness** — Wrong results fail the ask: state invariants in and across increments; check formulas, transitions, units, runtime behaviour.

<!-- for: code,plan,design,writer -->

- **reliability** — Failures must not corrupt state: check empty and boundary input, partial failure, crash consistency, idempotency and races.

<!-- for: code,plan,design,writer -->

- **security** — Attackers exploit what goes unchecked: check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).

<!-- for: code,plan,design,writer -->

- **performance** — Cost grows with load: name the assumed load; check hot paths, N+1, unpaginated reads; index new filter or sort columns.

<!-- for: code,plan,design,writer -->

- **compatibility** — Callers outlive a change: keep callers (semver, Hyrum's law), persisted and rendered formats working through migrations with rollback and version skew, and portable across OS, shell, path and encoding.

<!-- for: code,plan,design -->

- **operability** — Operators fix what they see: check observability, actionable diagnostics, configuration and a kill switch.

<!-- for: code,plan,design,writer -->

- **usability** — Users misuse what surprises or excludes them: WCAG accessibility, CLI/API ergonomics, actionable errors.

<!-- for: writer,cleanup -->

- Run no Git write commands (add, stash, commit, checkout, reset, restore).

## spec

<!-- for: author -->

- Settled DECs, non-goals, and earlier accepted or rejected rulings follow [settled decisions](review-severity.md#grounding).

<!-- for: plan,design -->

- **spec** — Specs are the judging contract: apply IEEE 29148 quality (unambiguous, consistent, verifiable, feasible, singular requirements) and check completeness across behavior, interfaces, data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, but keep imposed design constraints. Never invent intent; report an open question that could change scope, behavior or risk as a blocking gap.

<!-- for: plan,design -->

- Visuals, summaries, and callouts: readers trust artifacts, so flag a visual or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view; flag `> [!NOTE]` (must-know info) or `> [!IMPORTANT]` (only a user decision, as in `Decide:`) when misused or wrapping machine fields.

<!-- for: author -->

- Artifact layout: a fresh reader needs orientation before detail, so order the five canonical documents (`spec`, `design`, `plan`, `walkthrough`, `diagnostics`) as orientation, substance, judgment and risk, then folded worker or audit detail (`## Agent Details`); read the [visual-aid guide](../artifact-readability.md) (folding method, `Text summary:` rule) before authoring a visual. Give each artifact one outcome summary: At a Glance **What** states it and **How it works** adds one method line (specs use **Outcome**; walkthroughs omit it). State each visible fact once; a summary adds a distinct view, never restating a later section. Keep callouts inside sections, machine fields outside them, and every required field. Walkthroughs show one outcome per task and link plan **How it works**, visuals and behaviour.

## code

- **spec** — Check the implementation against its requirements, decisions and constraints; report ambiguous, contradictory, unverifiable or missing governing text as a spec defect; never invent intent, which ships unasked behaviour.
- Naming & comments: names carry domain meaning; rename for meaning, not taste, never an external contract (API, schema, env var, CLI flag). Comment only rationale or external facts; keep host-rule markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: unify by intent only after verifying that call sites and behaviour match, since a wrong merge couples unrelated change. Leave and report copies that differ, look coincidental, need >2–3 options or touch money, auth, migrations or concurrency.

## testing

<!-- for: writer -->

- **testing** — A durable test costs upkeep on every change, so keep one only for behaviour a REQ, DEC, doc or past defect requires, with an oracle from the requirement (exact, else a property or tolerance) that fails on broken behaviour and survives refactors, a positive case for each never-happens assertion and the error type callers branch on, not wording. Write exploratory tests freely; leave pruning, merging and downgrades to post-integration test cleanup.

<!-- for: code,plan,cleanup,verifier -->

- **testing** — A durable test costs run time, tokens and upkeep on every change, so it stays only through four gates:
  1. Contract: it observes behaviour (returns, errors, persisted state, effects) some consumer, internal included, relies on, traced to a REQ, DEC, doc or past defect.
  2. Defect: it names a plausible regression that is severe (contract, data, security, protocol) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived (exact, else a property or tolerance); fails on broken behaviour, survives refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.

<!-- for: code,plan,writer,cleanup -->

- Shape: each layer up costs more on every run, so test one case per equivalence class and boundary at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario. Prefer typed boundary fakes proved by shared contract checks, and state over call counts; amortize setup at the highest level. Add no browser/E2E harness to a repository lacking one; if setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.

<!-- for: code,plan,cleanup -->

- Prune: the burden is on the test: without one line of gate evidence, delete, merge or downgrade it. Failure classes: tests of **the past** (superseded spec or code), **nothing** (runtime, framework or type guarantees; self-mocked, self-derived or source-restated assertions; padding; duplicates: same defect, same entry point) and **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), plus dedicated tests of glue or wrappers without nested control flow, compound booleans, regexes, parsers, formulas or simplicity-floor, auth, persistence or protocol boundaries. A test a criterion's `Check:` selects meets the same bar. Strengthen weak oracles; flag uncovered contracts, failures and seams, and unused test-only production helpers. Code review enforces this and never reverses bar-compliant pruning.

<!-- for: code,plan,writer,cleanup -->

- Naming: behaviour outlives code, so name tests, describe blocks, files, comments, headers and fixtures for it.

## plan

- Shared criteria: a defect costs least to fix in the plan, so apply the shared section to proposed changes and touched interfaces at planning altitude, without requiring written implementation.
- Plan standard: authors and reviewers share it. Writers see code a plan cannot, so it states observable outcomes, binding interfaces and invariants, ownership, dependencies, failure behavior and verification. Specify an exact algorithm only when correctness or a binding constraint depends on that choice; routine implementation choices stay with the writer.
- Pins: each task names the tests, golden fixtures and byte or line ceilings that pin its touched files, with current headroom, and owns as [MODIFY] or [GENERATED] each golden, generated output or ceiling its change can exceed, since an unowned pin fails only at final integration; a missing pin or headroom is a defect.
- **architecture** — A plan that contradicts its inputs misleads every task: preserve the increment's inherited contract and acceptance criteria. Check producer/consumer mismatches, step order, self-contradiction, boundary leaks and consistency with host rules and specs. Treat the governed design as settled; raise a design-changing proposal through the orchestrator's amendment path.
- **decomposition** — Tasks must land independently: check the prerequisite DAG, ownership boundaries, producer/consumer contracts and claimed independence. A task that consumes another's output without a prerequisite is a defect. Contention on a shared write path is a defect only when neither a Task Map `Prerequisites` ordering nor a justified `Overlap:` line covers it; shared port, cache or output contention needs a prerequisite. Keep tasks meaningful, neither fragmented nor oversized: vertical slices with INVEST task sizing, safe parallel work, final integration, and no risk concentrated in one increment.
- Test planning: an unobservable criterion proves nothing, so make each criterion observable through a named behavior test or exact verification step, its `Seams:` entry, pass/fail outcomes and edge cases; `<skills-dir>/dispatch/references/templates/plan.md#field-notes` governs test selectors and named-test matching; any violation is a defect.

## design

- Shared criteria: a design flaw multiplies into every task, so at design altitude verify feasibility without requiring file-by-file plans.
- **architecture** — An unowned contract strands its consumers, so define separation of concerns, component ownership, contracts, data flow and boundaries; each new contract names the existing code that produces each input it reads. Weigh alternatives, apply the shared simplicity order, check consistency and step order.
- **testing** — An unobservable criterion proves nothing, so make every criterion observable and together sufficient for the goals and each increment's acceptance criteria, with a verifiable acceptance strategy.
- **decomposition** — Oversized increments hide risk until late, so choose independently deliverable, ordered vertical slices with INVEST sizing, safe parallel work, final integration and no concentration of risk.
