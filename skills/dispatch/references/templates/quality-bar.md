# Quality bar

<!-- Maintainers: audience tags select bullets for review prompts and write briefs; edit only this source, and npm run maintain writes the agent-read copy references/quality-bar.md. Keep judging criteria here. -->

## shared

<!-- for: all -->

- Precedence: read in-scope rules (e.g. `AGENTS.md`, `CLAUDE.md`; nearest wins); host-fitted, they govern but never widen scope or write boundaries, or weaken verification or safety. This bar fills gaps.

<!-- for: writer,code,plan,design -->

- Form (naming, structure, idioms, error style): consistency cuts reading cost, so follow host rules, nearby code, then this bar; local convention is no defect. Follow a defective one in scope, reporting it once with other instances, never over correctness, security or the simplicity floor.

<!-- for: writer,verifier -->

- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.

<!-- for: code,plan,design,verifier -->

- Skip what a tool already checks: reruns add no signal.

<!-- for: all -->

- <!-- slot:evidence -->Evidence: false claims mislead: limit external-format claims to inspected samples; name limits. Absence needs direct evidence covering blind spots (ignored paths, dynamic dispatch), else it is `not proved`, like any unsettled claim.<!-- /slot:evidence -->

<!-- for: code,plan,design,writer -->

- Altitude: check <!-- slot:document-layers -->[document layers](../spec-stage.md#readers-and-document-layers); cite upstream IDs, not earlier layers.<!-- /slot:document-layers --> Name code, tests, docs and commits by behaviour, never an ID or path that dies with its artifact.

<!-- for: code,plan,design,writer -->

- <!-- slot:fix-bar -->Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.<!-- /slot:fix-bar -->

<!-- for: code,plan,design,writer,verifier -->

- <!-- slot:proportionality -->Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its code, test and reading cost. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Let unreachable states (excluded by callers, types or validation) fail unhandled; never swallow a reachable failure.<!-- /slot:proportionality -->

<!-- for: code,plan,design,writer -->

- **intent** — Never trade the ask, functional correctness or the simplicity floor for brevity: dropped or broken behaviour ships a defect. Verify each applicable REQ and DEC; state non-goals. Flag any unasked change: behaviour, output, stored data or a contract that users or callers would notice changing and no REQ or DEC needs, even in a refactor. Report a misread ask, unmet need or XY problem.

<!-- for: code,plan,design,writer -->

- **maintainability** — Code is read more than written, so favour fewer moving parts, clear names and plain over short code. Simplicity order: delete › reuse (search by name and behaviour) › stdlib or platform › installed dependency › new; extract on third use. A new requirement first deletes verified dead code, then reshapes only what it needs within owned paths, updating every reference. Learn why code exists before removing it; split by responsibility, not length.

<!-- for: code,plan,design -->

- Structure findings: report coupling only when the fix simplifies structure, never `blocks` or `critical` alone (it breaks no user); a wider reshape is optional.

<!-- for: code,plan,design,writer,verifier -->

- **correctness** — Wrong results fail the ask: state invariants in and across increments; check formulas, transitions, units, runtime behaviour.

<!-- for: code,plan,design,writer,verifier -->

- **reliability** — Failures must not corrupt state: check empty and boundary input, partial failure, crash consistency, idempotency, races.

<!-- for: code,plan,design,writer,verifier -->

- **security** — Attackers exploit the unchecked: check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).

<!-- for: code,plan,design,writer -->

- **performance** — Cost grows with load: name the assumed load; check hot paths, N+1, unpaginated reads; index filter or sort columns if that load needs it.

<!-- for: code,plan,design,writer,verifier -->

- **compatibility** — Callers outlive a change: keep callers (semver, Hyrum's law) and persisted and rendered formats working through migrations, rollback and version skew, and portable across supported OS, shells, paths, encodings.

<!-- for: code,plan,design -->

- **operability** — Operators fix what they see: check observability, actionable diagnostics, configuration and a no-redeploy kill switch for a risky live change.

<!-- for: code,plan,design,writer,verifier -->

- **usability** — Users misuse what surprises or excludes them: WCAG accessibility, CLI/API ergonomics, actionable errors.

<!-- for: writer -->

- Run no Git write commands (add, stash, commit, checkout, reset, restore).

<!-- for: author -->

- Git boundary: dispatched roles run no Git write commands (`add`, `stash`, `commit`, `checkout`, `reset`, `restore`). Sole exception: to verify another revision, the orchestrator may add and remove a temporary detached worktree, which changes no branch, index or caller file.

## spec

<!-- for: author -->

- Settled DECs, non-goals, and earlier accepted or rejected rulings follow [settled decisions](review-severity.md#grounding).

<!-- for: plan,design -->

- **spec** — Specs are the judging contract: apply IEEE 29148 quality (unambiguous, consistent, verifiable, feasible, singular requirements) and check completeness across behavior, interfaces, data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, but keep imposed design constraints. Never invent intent; report an open question that could change scope, behavior or risk as a blocking gap.

<!-- for: plan,design -->

- Visuals, summaries, and callouts: readers trust artifacts, so flag a visual or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view; flag `> [!NOTE]` (must-know info) or `> [!IMPORTANT]` (only a user decision, as in `Decide:`) when misused or wrapping machine fields.

<!-- for: author -->

- Artifact layout: a fresh reader needs orientation before detail, so order the three Markdown documents (`spec`, `design`, `plan`) as orientation, substance, judgment and risk, then, in an artifact that has one, folded writer or audit detail (`## Agent Details`); read the [visual-aid guide](../artifact-readability.md) before authoring a visual. Give each artifact one outcome summary: At a Glance **What** states it and **How it works** adds one method line (specs use **Outcome**). State each visible fact once; a summary adds a distinct view. Keep callouts inside sections, machine fields outside them, and every required field. The walkthrough is an HTML page for people that the toolkit lays out; you write only its [story](../templates/walkthrough.md#story).

## code

- **spec** — Check the implementation against its requirements, decisions and constraints; report ambiguous, contradictory, unverifiable or missing governing text as a spec defect; never invent intent, which ships unasked behaviour.
- Naming & comments: names carry domain meaning; rename for meaning, not taste, never an external contract (API, schema, env var, CLI flag). Comment only rationale or external facts; keep host-rule markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: unify by intent only after verifying that call sites and behaviour match, since a wrong merge couples unrelated change. Leave and report copies that differ, look coincidental, need >2–3 options or touch money, auth, migrations or concurrency.

## testing

<!-- for: writer -->

- **testing** — A durable test costs upkeep on every change, so keep one only for behaviour a REQ, DEC, doc or past defect requires, with an oracle from the requirement (exact, else a property or tolerance) that fails on broken behaviour and survives refactors, a positive case for each never-happens assertion and the error type callers branch on, not wording. Before you reply, delete each test you wrote in this task that does not meet this bullet.

<!-- for: code -->

- **testing** — Durable tests cost run time, tokens and upkeep on every change; keep one only through four gates:
  1. Contract: observes behaviour (returns, errors, persisted state, effects) a consumer (internal included) relies on, traced to a REQ, DEC, doc or past defect.
  2. Defect: names a plausible severe (contract, data, security, protocol) or non-obvious (past defect, review-missed surprise) regression.
  3. Oracle: derived from the requirement (exact, else property or tolerance); fails on broken behaviour, survives refactors; pairs each never-happens check with a positive case; checks branched error types, not wording.
  4. Unique kill: no other retained test or static check catches it (static checks never prove runtime authorization or transitions).

<!-- for: code,writer -->

- Shape: test one case per equivalence class and boundary at the cheapest observing layer (logic > unit > integration > end-to-end), merging only within one consumer scenario. Prefer typed boundary fakes proved by contract checks and state over call counts; amortize setup at the highest level. Add no browser/E2E harness to a repository lacking one; when setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.

<!-- for: code -->

- Prune: burden is on the test; without one line of gate evidence, delete, merge or downgrade it. Failure classes: **the past** (superseded spec or code), **nothing** (runtime, framework or type guarantees; self-mocked, self-derived or source-restated assertions; padding; duplicate defect at the same entry point) and **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), plus dedicated tests of glue or wrappers lacking nested control flow, compound booleans, regexes, parsers, formulas or simplicity-floor, authorization, persistence or protocol boundaries. Plan-selected tests meet the same bar. Strengthen weak oracles; flag uncovered contracts, failures, seams and unused test-only production helpers. Code review enforces this and never reverses bar-compliant pruning.

## plan

- Shared criteria: a defect costs least to fix in the plan, so apply the shared section to proposed changes and touched interfaces at planning altitude, without requiring written implementation.
- Plan standard: authors and reviewers share it. Writers see code a plan cannot, so it states observable outcomes, binding interfaces and invariants, ownership, dependencies, failure behavior and verification. <!-- slot:plan -->Specify an exact algorithm only when correctness or a binding constraint needs it; routine choices stay with the writer.<!-- /slot:plan -->
- **architecture** — A plan that contradicts its inputs misleads every task: preserve the increment's inherited contract and acceptance criteria. Check producer/consumer mismatches, step order, self-contradiction, boundary leaks and consistency with host rules and specs. Treat the governed design as settled; report a needed design change to the orchestrator.
- **decomposition** — Tasks must land independently: check the prerequisite DAG, ownership boundaries, producer/consumer contracts and claimed independence. A task that consumes another's output without a prerequisite is a defect. Contention on a shared write path is a defect only when neither a Task Map `Prerequisites` ordering nor a justified `Overlap:` line covers it; shared port, cache or output contention needs a prerequisite. Keep tasks meaningful, neither fragmented nor oversized: vertical slices with INVEST task sizing, safe parallel work, final integration, no risk concentrated in one increment.
- **testing** — An unobservable criterion proves nothing, so each names behaviour, pass and fail outcomes and edge cases writers would miss. Writers see code and choose tests, so name a test file only if it is the deliverable (deletion, defect reproduction), shared by tasks (fixtures) or generated. The baseline precedes writers, so each check command already runs, naming no unwritten test; a suite or folder is fine. A check that can select no test proves nothing.

## design

- Shared criteria: a design flaw multiplies across tasks. <!-- slot:design -->At design altitude, verify feasibility; require no file-by-file plans.<!-- /slot:design -->
- **architecture** — An unowned contract strands its consumers, so define separation of concerns, component ownership, contracts, data flow and boundaries; each new contract names the existing code producing each input it reads. Weigh alternatives, apply the shared simplicity order, check consistency and step order.
- **testing** — An unobservable criterion proves nothing, so make each observable and together sufficient for the goals and each increment's acceptance criteria, with a verifiable acceptance strategy.
- **decomposition** — Oversized increments surface risk late: choose independently deliverable, ordered, INVEST-sized vertical slices, safe parallel work, final integration and no concentrated risk.
