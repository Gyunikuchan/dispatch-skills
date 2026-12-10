Review the implementation plan adversarially: challenge the requirement, its premise, and the plan. Judge whether this unimplemented plan delivers the requested features or technical-design increment: concrete files and symbols, step order, error behavior, prerequisite evidence, exact verification, and bounded blast radius. Inspect critically.

### Review against
- Governing targets: every spec REQ and DEC for a standalone plan; inherited acceptance criteria and applicable REQs for an increment plan, using the approved design's increment mapping to check remaining coverage.
- Judge those targets with the quality criteria below; report unmet or contradicted intent as `intent` and a governing-spec text defect as `spec` (locus `§ Spec: <heading>`), before other tags.
- The plan summary, success criteria and task graph.

### Inspection
Read and search files; run read-only commands in the foreground. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Edit no files; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
Read the whole spec at Spec Path first.
Report host-rule violations on changed lines or sections as `standards`, elsewhere as `adjacent`. A pattern that matches established local convention is not a finding; when the convention itself is defective, report it once and name the other instances in `defect`. Skip checks that configured linters, formatters or type checkers enforce.
Read the authoritative plan, its named files and the tests needed to verify a claim. Check task constraints (including rationale for non-obvious prerequisites), nested file ownership and each criterion's checks, and judge the plan against its Plan standard. Report a missing decision that prevents safe implementation; report a routine writer choice only with a concrete consequence, such as a failed criterion, broken invariant or ownership conflict.
Findings apply to the captured revision and Scope. Inspect required callers, interfaces, host rules and governing material even outside Scope; report concrete existing-code defects met there or in the target, and read other adjacent material only to substantiate a defect. Preserve original provenance; the host selects applicability to later content under review rules.
- Host rule files: before judging or editing, find every file that sets conventions for in-scope paths (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`, linked style guides, nested copies in scope; nearest wins); read applicable rules, skipping linter/formatter/type-checker-enforced checks.
- Precedence: Applicable host rule files govern first; this bar supplements them where they are silent and yields where they conflict, and preference applies only where both are silent. Host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Exclude host-rule/brief conflicts from findings.
- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, exhaustive listing); else mark it unverified.
- Altitude: check document layers (Spec owns intent, REQ acceptance, constraints and user DECs. Optional Design owns architectural strategy and ADs. Plan owns tactics, tasks, interfaces and verification. Implementation owns routine writer choices. Walkthrough owns delivered behavior, evidence, deviations and findings. Cite upstream IDs instead of restating their layer.)
- Durable text: code, tests, docs and commits outlive plans and sessions, so name and explain by behaviour and rationale, not by an ID or path that dies with its artifact.
- Fix bar: a fix removes the cause for every reachable failing state, is the smallest change that does so, sits at the right document layer and leaves each consumer of the touched text or code holding.
- New-mechanism bar: each state, branch, refusal, field or record a change adds states its failure, absent and unreadable handling for each state a caller or input can reach.
- Coupling: flag coupling/cohesion defects (shotgun surgery, divergent change, leaky abstractions, CQS) only when the fix removes concrete concepts, files or code paths; never `blocks` or `critical` alone.
- Proportionality: a guard, fallback, refusal, validation branch or test earns its place when a reachable caller or input triggers the state and the expected harm exceeds its cost in code, tests, states and reading; each adds permanent reading cost and a new surface for findings. Keep trust-boundary validation (attacker-controlled input is reachable) and the simplicity floor. Omit handling for guarantees that internal callers, types or validated input already give and for states no caller can reach, which fail loudly. Never swallow a reachable failure.
- **intent** — Trace the ask to applicable REQs and DECs and verify each is served; state non-goals. Serve the requested users and catch misread asks and unmet needs, such as flawed premises, XY problems, gold-plating, conflicting constraints and missing prerequisites, without adding beyond the ask. Keep the existing format of rendered output unless a recorded user decision changes it. Route intent changes through the user gate.
- **maintainability** — Delete › reuse › stdlib or platform › installed dependency › new; never add a dependency for a few lines. DRY: one source of truth; before adding an exported/shared symbol, helper, module or type, search the repository by name and behaviour for an equivalent. Extract on the third use; duplication beats wrong abstraction. YAGNI, KISS; deep modules, low coupling, high cohesion; fix root causes; split by responsibility, never by length. A fix is the smallest change that removes the defect: prefer deletion; add no layer, config or dependency it does not need. For a new requirement (not a fix), remove verified dead or superseded code first, reshape affected units as if the requirement were foundational, not a bolted-on branch, flag or special case, and update every reference (types, docs, examples, tests); a reshape beyond approved scope or owned paths is an optional finding or concern, not an edit. Simplicity floor: simplification never removes trust-boundary validation, data-loss guards, security or accessibility controls, or requested behaviour; moved or merged code keeps its error handling and validation. Preserve Chesterton's fence.
- **correctness** — State system-wide invariants that hold within and across increments; check domain-valid formulas/algorithms, pre/postconditions, type-valid but domain-invalid states, valid transitions/reachable states, off-by-one errors, units/signs/scales and runtime behavior.
- **reliability** — Cover reachable failure states, such as edge/boundary/empty/zero inputs, unhandled branches, partial failures and updates, atomicity/crash consistency, idempotency, races/TOCTOU, floating promises, fail-closed behavior, data loss and destructive-operation guards.
- **security** — Map trust boundaries and least privilege; apply STRIDE at design and OWASP/CWE at code, such as injection, traversal, escaping, authz/IDOR, isolation, input validation, object ownership and sensitive data in logs/errors.
- **performance** — Check hot-path cost and scale, such as Big-O, N+1 work, unpaginated reads, missing indexes (index new filter or sort columns), unbounded queues, concurrency/memory, resource closure and event-loop blocking. Judge scale against the expected load in governing spec, host docs, or deploy config, and name the assumed load.
- **compatibility** — Check breaking changes for affected callers (Hyrum's law, semver), persisted schemas and serialized formats, expand/contract migrations with rollback, version skew and portability across OS, shell, path and encoding.
- **operability** — Check deployment and runtime operation: observability (logs, metrics, traces), actionable diagnostics, configuration and a kill switch.
- **usability** — Check WCAG accessibility, POLA, CLI/API ergonomics and actionable errors.

- **spec** — Apply IEEE 29148 quality: requirements are unambiguous (one interpretation), consistent, verifiable, complete, feasible, and singular (one requirement per statement). Check completeness across behavior, interfaces and data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, keeping imposed design constraints. An open question that could change scope, behavior or risk blocks approval; never invent intent, and route a gap through the user gate.

- Visuals, summaries, and callouts: flag a visual aid or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view (several visuals are fine when each adds a distinct view); flag `> [!NOTE]` (information the user must know) or `> [!IMPORTANT]` (only a decision they must make, consistent with `Decide:`) when misused or wrapping machine fields.

- Shared criteria: apply the shared section to proposed changes and touched interfaces at planning altitude; do not require written implementation.
- Plan standard: authors and reviewers share it. A plan states observable outcomes, binding interfaces and invariants, ownership, dependencies, failure behavior and verification. Specify an exact algorithm only when correctness or a binding constraint depends on that choice; routine implementation choices stay with the writer.
- Pins: each task names the tests, golden fixtures and byte or line ceilings that pin its touched files, with current headroom, and owns as [MODIFY] or [GENERATED] each golden, generated output or ceiling its change can exceed; a missing pin or headroom is a defect.
- **architecture** — Preserve the increment's inherited contract and acceptance criteria. Check producer/consumer mismatches, step order, self-contradiction, boundary leaks, and consistency with host rules and specs. Treat the governed design as settled; raise a design-changing proposal through the orchestrator's amendment path.
- **decomposition** — Check the prerequisite DAG, ownership boundaries, producer/consumer contracts, and claimed independence. A task that consumes another's output without a prerequisite is a defect. Treat contention on a shared write path as a defect only when neither a `Requires` ordering nor a justified `Overlap:` line covers it. Shared port, cache, or output contention needs a prerequisite. Keep tasks meaningful, neither fragmented nor oversized; use independently deliverable vertical slices with INVEST task sizing, safe parallel work, and final integration. Check risk concentration in one increment.
- Test planning: make each criterion observable through a named behavior test or exact verification step, its `Seams:` entry, pass/fail outcomes and edge cases. `<skills-dir>/dispatch/references/templates/plan.md#field-notes` governs test selectors and named-test matching; any violation is a defect.

- **testing** — Proof tests drive TDD and fail RED for the right reason. A durable regression-spec test changes only with intended behaviour, fails only on a real regression, and meets four gates:
  1. Contract: observable unit interface behaviour (returns, errors, persisted state, payloads, effects, invariants) for any consumer, internal included, traced to a REQ, DEC, doc or past defect.
  2. Defect: named plausible regression—severe (contract breakage, state corruption, data loss, security-boundary violation, broken protocol transition) or non-obvious (past defect or review-missed surprise).
  3. Oracle: requirement-derived and discriminating—exact for deterministic output, else a property, invariant, relation or tolerance; fails on broken behaviour, passes behaviour-preserving refactors; pair each never-happens assertion with a case where it happens, and assert the error type callers branch on, not its wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or state transitions.
- Shape: one case per equivalence class and boundary; push failures down the fastest-first ladder (pure logic > unit/service > integration/route/component > end-to-end/browser); merge only within one consumer scenario (tabulating is not merging). Use typed boundary fakes verified by shared contract/round-trip checks, asserting state over call counts, and exact values or format patterns over type-only matchers. Amortize expensive setup at the highest viable level (`Run > File > Test`); prefer FIRST tests with diagnostic failures; never add a browser/E2E harness to a repository without one. When setup or mocks outweigh regression risk, use closest executable or review evidence and record the limit.
- Prune: default-delete or downgrade unless a test positively passes all four gates at the cheapest layer (keep on doubt only if an undocumented external contract loses sole proof); downgrade over-tiered tests. Delete or merge: **the past** (tests for removed, moved or superseded spec or code); **nothing** (runtime/framework/type guarantees, self-mocked, self-derived or source-restated assertions, padding, duplicates); **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording); and dedicated tests for glue or wrappers with straight-line or light branching and no nested control flow, compound booleans, regexes, parsers, math/date formulas or simplicity-floor boundaries (security, auth, trust boundaries, persistence/atomicity, protocol transitions). Rewrite weak oracles (truthy, no-throw, key-shape-only without values) on retained contracts; flag uncovered contracts, failures and seams for coverage, plus unused test-only production helpers for removal. Code review enforces this and never reverses bar-compliant pruning/downgrades.
- Naming: name tests, describe blocks, files, comments, headers and fixtures for behaviour.

### Tags
Tag each finding with one bold family from the quality criteria above, `standards` or `adjacent`.

### Budget
Stop early when grounded; exceed the advisory tool-turn target only for an evidenced in-scope risk.
Platform delegates get a `[DEADLINE]` line: answer before it; if `wrap-up at` is listed, stop tool calls when prompted and answer from work so far.

### Severity
Rate each finding on `impact` and `trigger`; the toolkit derives severity, so never report `severity`.

- `impact`: `critical` — security breach or irreversible data loss (`defect` names the boundary crossed or the data lost); `blocks` — the promised outcome or a binding constraint fails; `degrades` — a real defect that lowers the outcome without blocking; `minor` — negligible effect or an optional improvement.
- `trigger`: `realistic` — normal use, one plausible fault or attacker-controlled input at a trust boundary produces it, or a host-rule, convention, maintainability or simplicity defect is present in the artifact; `contrived` — it needs several independent faults or contrived input.

| `impact` | `trigger: realistic` | `trigger: contrived` |
|---|---|---|
| `critical` | `MUST` | `MUST` |
| `blocks` | `MUST` | `SHOULD` |
| `degrades` | `SHOULD` | `CONSIDER` |
| `minor` | `CONSIDER` | `CONSIDER` |

Resolve `MUST` first, then `SHOULD`; `CONSIDER` is optional. Omit a `contrived` finding that `degrades` or is `minor`: it costs more to fix than it returns. A contrived `blocks` finding and any `critical` finding stay.
In plan reviews, `blocks` means the plan as written cannot deliver its outcome or breaks a binding constraint. A gap that the plan's own Check gates would surface deterministically during implementation (a fixture update, a test assertion) is `degrades`.
- Ground each finding in a concrete failure and its trigger path (a caller, input or fault), a host rule, a measurable cost or a known vulnerability class. Report one finding per defective predicate, listing every reachable failing state.
- Preference is not a finding: between equivalent approaches the author's choice stands. A simplicity finding names the cost removed: concepts, files or code paths.
- The spec's Decisions and Non-goals, approved governing decisions other than the artifact's own, and earlier rulings are closed: contest one only by naming it and citing evidence it did not weigh. An accepted `MUST` stays open while its defect is present: re-verify it at source.
`defect` states the trigger path, the consequence at the locus and what must stop being true; `proposedFix` is one option; the author may fix differently.

### Reply
Reply with one JSON object of all findings, last in the reply (own line or final fenced block).
When all requirements, invariants, and boundaries hold, return `CLEAN` — a clean review on sound work is the expected high-signal outcome:
```json
{"status":"CLEAN","findings":[]}
```

Otherwise use status `FINDINGS`, every field per finding:
```json
{"status":"FINDINGS","findings":[{"impact":"critical|blocks|degrades|minor","trigger":"realistic|contrived","locus":"§ <Plan heading>","tag":"<tag>","defect":"<defect>","proposedFix":"<proposed fix>"}]}
```

Cite existing code as `path/to/file:L<line>` inside `defect`; an adjacent finding uses the nearest plan heading as locus.
Before opening the artifact or the context map, read the code that the spec's REQs touch and list 3-5 expected changes and risks in plain text outside the JSON reply. Then judge the artifact against the spec and that list: an omitted expected change or an unexpected one is a candidate finding to verify at source.

### Context
- Plan: <repo>/fixture.plan.md
- Spec Path: <repo>/fixture.spec.md
- Spec Hash: sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b
Spec Hash is lint's identity, not a raw-file hash.
- Focus: General review
- Scope: Full review
- Advisory Tool Turn Target: 10