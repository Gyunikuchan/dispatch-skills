Review the technical design adversarially: challenge the requirement, its premise, and the design. Review the proposed architecture and its increments.

### Review against
- Governing targets: every spec REQ and DEC, the design, and its per-increment acceptance criteria.
- Judge those targets with the quality criteria below; report unmet or contradicted intent as `intent` and a governing-spec text defect as `spec` (locus `§ Spec: <heading>`), before other tags.

### Inspection
Read and search files; run read-only commands in the foreground. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Edit no files; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
Read the whole spec at Spec Path first.
Report host-rule violations on changed lines or sections as `standards`, elsewhere as `adjacent`. A pattern that matches established local convention is not a finding; when the convention itself is defective, report it once and name the other instances in `defect`. Skip checks that configured linters, formatters or type checkers enforce.
Read the design and the repository contracts needed to verify claims. Increment `Grounding leads:` are advisory: flag leads only if they conflict with a binding `REQ`, `DEC` or invariant, or are known dead ends; leave investigation to increment grounding.
Findings apply to the captured revision and Scope. Inspect required callers, interfaces, host rules and governing material even outside Scope; report concrete existing-code defects met there or in the target, and read other adjacent material only to substantiate a defect. Preserve original provenance; the host selects applicability to later content under review rules.
- Host rule files: before judging or editing, find every file that sets conventions for in-scope paths (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`, linked style guides, nested copies in scope; nearest wins); read applicable rules, skipping linter/formatter/type-checker-enforced checks.
- Precedence: Applicable host rule files govern first; this bar supplements them where they are silent and yields where they conflict, and preference applies only where both are silent. Host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Exclude host-rule/brief conflicts from findings.
- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, exhaustive listing); else mark it unverified.
- Altitude: check document layers (Spec owns intent, REQ acceptance, constraints and user DECs. Optional Design owns architectural strategy and ADs. Plan owns tactics, tasks, interfaces and verification. Implementation owns routine writer choices. Walkthrough owns delivered behavior, evidence, deviations and findings. Cite upstream IDs instead of restating their layer.)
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

- Shared criteria: at design altitude, verify feasibility without requiring file-by-file plans.
- **architecture** — Define separation of concerns, component ownership, contracts, data flow, and boundaries. Each new contract names the existing code that produces each input it reads. Weigh alternatives and trade-offs, apply the shared simplicity order, and check internal consistency and step order.
- **testing** — Make every criterion observable and together sufficient for the goals, with each increment's acceptance criteria. Check testability and a verifiable acceptance strategy.
- **decomposition** — Choose independently deliverable, correctly ordered increments with safe parallel work, vertical slices, INVEST sizing, final integration, and no concentration of risk in one increment.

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
Feasibility and architectural contract defects are `blocks`. Plan-level mechanics safely decidable during increment planning are out of altitude.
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
{"status":"FINDINGS","findings":[{"impact":"critical|blocks|degrades|minor","trigger":"realistic|contrived","locus":"§ <Design heading>","tag":"<tag>","defect":"<defect>","proposedFix":"<proposed fix>"}]}
```

Cite existing code as `path/to/file:L<line>` inside `defect`; an adjacent finding uses the nearest design heading as locus.
Before opening the artifact or the context map, read the code that the spec's REQs touch and list 3-5 expected changes and risks in plain text outside the JSON reply. Then judge the artifact against the spec and that list: an omitted expected change or an unexpected one is a candidate finding to verify at source.

### Context
- Design: <repo>/fixture.design.md
- Spec Path: <repo>/fixture.spec.md
- Spec Hash: sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b
Spec Hash is lint's identity, not a raw-file hash.
- Focus: General review
- Scope: Full review
- Advisory Tool Turn Target: 10