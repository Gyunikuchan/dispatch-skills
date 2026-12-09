Review the technical design adversarially: challenge the requirement, its premise, and the design. Review the proposed architecture and its increments.

### Review against
- Governing targets: every spec REQ and DEC, the design, and its per-increment acceptance criteria.
- Use the quality criteria below to judge those targets. Report unmet or contradicted intent as `intent` and a defect in the governing spec text as `spec` (locus `§ Spec: <heading>`), before other tags.

### Inspection
Inspect by reading and searching files, running read-only commands in the foreground. A reviewer may run a host read tool that creates or updates only its own cache or index, unless a stricter host rule forbids it.
Edit no files; launch no subagents.
Verification evidence comes from the orchestrator; run no test or build commands.
Read the whole spec at Spec Path first.
Report host-rule violations on changed lines or sections as `standards`; elsewhere, report them as `adjacent`.
A pattern that matches established local convention is not a finding;
when the convention itself is defective, report it once and name the other instances in `defect`.
For a spec finding, use § Spec: <heading>. Read the design and the repository contracts needed to verify claims. Treat increment `Grounding leads:` as advisory. Flag leads only if they conflict with a binding `REQ`, `DEC` or invariant, or are known dead ends. Leave lead investigation to increment grounding.
For every review kind, findings apply to the captured revision and Scope. Inspect required callers, interfaces, host rules and governing material even outside Scope. Report concrete existing-code defects encountered in the selected target or during that required inspection; inspect other adjacent material only to substantiate a defect. Spend no extra turns hunting for adjacent findings. Preserve original provenance; the host selects applicability to later content under review rules.
The governing spec's Decisions and Non-goals, and decisions recorded in an approved governing design or plan other than the artifact under review, are settled: contest one only by naming it and citing concrete evidence it did not weigh; do not re-raise style preferences or checks enforced by configured linters, formatters or type checkers.
- Host rule files: before judging or editing, find every file that sets conventions for in-scope paths (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`, `CODING_STANDARDS.md`, linked style guides, in-scope nested copies; nearest wins); read applicable rules, skipping linter/formatter/type-checker-enforced checks.
- Precedence: Applicable host rule files govern first. This bar supplements host rules where they are silent and yields where they conflict. Preference applies only where both are silent. Host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Exclude host-rule/brief conflicts from findings.
- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, or exhaustive listing); else mark it unverified.
- Altitude: check document layers (Spec owns intent, REQ acceptance, constraints and user DECs. Optional Design owns architectural strategy and ADs. Plan owns tactics, tasks, interfaces and verification. Implementation owns routine writer choices. Walkthrough owns delivered behavior, evidence, deviations and findings. Cite upstream IDs instead of restating their layer.)
- Fix bar: a fix removes the cause for every failing state, is the smallest change that does so, sits at the right document layer and leaves each consumer of the touched text or code holding.
- New-mechanism bar: each state, branch, refusal, field or record a change adds states its failure, absent and unreadable states and their handling.
- **intent** — Trace the ask to applicable REQs and DECs and verify each is served; map goals to requirements to changes, and state non-goals. Serve the requested users; catch misread asks, unmet needs, unstated assumptions, flawed premises, gold-plating, XY problems, conflicting constraints, and missing prerequisites without adding beyond the ask. Keep the existing format of rendered output unless a recorded user decision changes it. Route intent changes through the user gate.
- **maintainability** — Delete › reuse › stdlib or platform › installed dependency › new; never add a dependency for a few lines. DRY: one source of truth; search the repository by name and behaviour for an existing equivalent before adding an exported/shared symbol, helper, module or type. Rule of three: extract on third use; duplication beats wrong abstraction. YAGNI, KISS; deep modules, low coupling, high cohesion; drop needless branches, fix root causes. Split by responsibility, never by length; no length-only helpers. A fix or remedy is the smallest change that removes the defect: prefer deletion; add no layer, config or dependency the defect does not need. For a new requirement (not a fix), remove verified dead or superseded code first, reshape affected units as if the requirement were foundational, not a bolted-on branch, flag or special case, and update every reference (types, docs, examples, tests); a reshape beyond approved scope or owned paths is an optional finding or concern, not an edit. Simplicity floor: simplification never removes trust-boundary validation, data-loss guards, security or accessibility controls, or requested behaviour; moved or merged code keeps its error handling and validation. Preserve Chesterton's fence; names/docs/comments explain why and track behaviour. Flag coupling/cohesion defects (shotgun surgery, divergent change, leaky abstractions, CQS) only when the fix removes concrete concepts, files, or code paths; never `blocks` or `critical` alone.
- **correctness** — State system-wide invariants that hold within and across increments; check domain-valid formulas/algorithms, pre/postconditions, invariants, type-valid but domain-invalid states, valid transitions/reachable states, off-by-one errors, units/signs/scales, runtime behavior, and type validity.
- **reliability** — Cover edge/boundary/empty/zero inputs, unhandled branches, partial failures and updates, atomicity/crash consistency, idempotency, races/TOCTOU, floating promises, fail-closed behavior, data loss, and destructive-operation guards.
- **security** — Map trust boundaries and least privilege; apply STRIDE at design (spoofing, tampering, repudiation, information disclosure, denial of service, and elevation of privilege) and OWASP/CWE at code: check injection, traversal, escaping, authz/IDOR, isolation, input validation, object ownership, and sensitive data in logs/errors.
- **performance** — Check hot-path Big-O, N+1 work, unpaginated reads, missing indexes (index new filter or sort columns), backpressure, bounded queues, concurrency/memory, closed handles and resource closure, and event-loop blocking. Judge scale against the expected load in governing spec, host docs, or deploy config, and name the assumed load.
- **compatibility** — Check breaking changes, Hyrum's law, semver, expand/contract migrations, rollback, version skew with graceful degradation, affected callers, persisted schemas and serialized formats, and portability across OS, shell, path, and encoding.
- **operability** — Check deployment and runtime operation, observability through logs, metrics, and traces, actionable diagnostics, configuration, and a kill switch.
- **usability** — Check WCAG accessibility, POLA (least astonishment), accessible UI, CLI/API ergonomics, and actionable errors.

- **spec** — Apply IEEE 29148 quality: requirements are unambiguous (one interpretation), consistent, verifiable, complete, feasible, and singular (one requirement per statement; identify non-singular requirements). Check completeness across behavior, interfaces and data, failure and recovery, quality requirements, assumptions, and dependencies. Flag misplaced architecture or execution detail while retaining imposed design constraints. An open question that could change scope, behavior, or risk blocks approval; never invent intent, and route a gap through the user gate.

- Visuals, summaries, and callouts: flag a visual aid or At a Glance summary when it is stale, contradicts governed or collapsed `<details>` content, or is decorative or duplicates a visible view; allow several visuals that each add a distinct view; flag `> [!NOTE]` (for information the user must know) or `> [!IMPORTANT]` (only for a decision they must make, consistent with `Decide:`) when misused or wrapping machine fields.

- Shared criteria: at design altitude, verify feasibility without requiring file-by-file plans.
- **architecture** — Define separation of concerns, component ownership, contracts, data flow, and boundaries. Each new contract names the existing code that produces each input it reads. Weigh alternatives and trade-offs, apply the shared simplicity order, and check internal consistency and step order.
- **testing** — Make every criterion observable and together sufficient for the goals, with each increment's acceptance criteria. Check testability and a verifiable acceptance strategy.
- **decomposition** — Choose independently deliverable, correctly ordered increments with safe parallel work, vertical slices, INVEST sizing, final integration, and no concentration of risk in one increment.

### Tags
Tag each finding with one bold family from the quality criteria above, `standards` or `adjacent`.

### Budget
The tool-turn target is advisory: stop early when grounded; exceed it only for an evidenced
in-scope risk.
Platform delegates get a `[DEADLINE]` line: answer before it; if `wrap-up at` is listed, stop tool calls when prompted and answer from work so far.

### Severity
Rate each finding on two dimensions; the toolkit derives severity from them. Report `impact` and `trigger`, never `severity`.

- `impact`: `critical` — security breach or irreversible data loss; `blocks` — the promised outcome or a binding constraint fails; `degrades` — a real defect that lowers the outcome without blocking it; `minor` — a small defect with negligible effect or an optional improvement (always `CONSIDER`).
- `trigger`: `realistic` — normal use or one plausible fault produces it; `contrived` — it needs several independent faults, contrived input, or no failure at all.

| `impact` | `trigger: realistic` | `trigger: contrived` |
|---|---|---|
| `critical` | `MUST` | `MUST` |
| `blocks` | `MUST` | `SHOULD` |
| `degrades` | `SHOULD` | `CONSIDER` |
| `minor` | `CONSIDER` | `CONSIDER` |

A `critical` finding's `defect` names the boundary crossed or the data lost. Severity is resolution priority: resolve `MUST` first, then `SHOULD`; `CONSIDER` is optional.
Feasibility and architectural contract defects are `blocks`. Plan-level mechanics safely decidable during increment planning are out of altitude.
In `defect`, state the concrete consequence at the locus and what must stop being true; `proposedFix` is one fix: the author may remove the defect by a different fix.
Ground each finding in a concrete failure scenario, a host rule, a measurable cost, or a known
vulnerability class. Preference is not a finding; between technically equivalent approaches, the
author's choice stands. Simplicity findings name the cost removed: concepts, files, or code paths.
Report one finding per defective predicate; list every failing state of it in `defect`.

### Reply
Reply with one JSON object of all findings, last in the reply, on its own line or in a final fenced block.
When all requirements, invariants, and boundaries hold, return `CLEAN` — a clean review on sound work is the expected high-signal outcome:
```json
{"status":"CLEAN","findings":[]}
```

Otherwise use status `FINDINGS`, each finding with every field:
```json
{"status":"FINDINGS","findings":[{"impact":"critical|blocks|degrades|minor","trigger":"realistic|contrived","locus":"§ <Design heading>","tag":"<tag>","defect":"<defect>","proposedFix":"<proposed fix>"}]}
```

Cite existing code as `path/to/file:L<line>` inside `defect`. For an adjacent finding, use the nearest design heading as locus.
Before you open the artifact under review or the context map, read the code that the spec's REQs touch. Then write 3-5 plain-text lines that list the changes and risks you expect; this list is not part of the JSON reply. Then read the artifact and judge it against the spec and your list: an expected change that the artifact omits, or a change that you did not expect, is a candidate finding to verify at source.

### Context
- Design: <repo>/fixture.design.md
- Spec Path: <repo>/fixture.spec.md
- Spec Hash: sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b
The Spec Hash is the canonical identity reported by lint, not a hash of the raw file bytes.
- Focus: General review
- Scope: Full review
- Advisory Tool Turn Target: 10