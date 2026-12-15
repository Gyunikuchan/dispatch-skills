Review the technical design adversarially: challenge the requirement, its premise, and the design. Review the proposed architecture and its increments.

### Review against
- Governing targets: every spec REQ and DEC, the design, and its per-increment acceptance criteria.
- Judge those targets with the quality criteria below; report unmet or contradicted intent as `intent` and a governing-spec text defect as `spec` (locus `§ Spec: <heading>`), before other tags.

### Inspection
Read and search files; run read-only commands in the foreground. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Edit no files; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
Read the whole spec at Spec Path first.
Report host-rule violations on changed lines or sections as `standards`, elsewhere as `adjacent`. A form pattern that matches established local convention is not a finding; when the convention is defective, report it once and name the other instances in `defect`. Skip checks that configured linters, formatters or type checkers enforce.
Read the design and the repository contracts needed to verify claims. Increment `Grounding leads:` are advisory: flag leads only if they conflict with a binding `REQ`, `DEC` or invariant, or are known dead ends; leave investigation to increment grounding.
Findings apply to the captured revision and Scope. Inspect required callers, interfaces, host rules and governing material even outside Scope; report concrete existing-code defects met there or in the target, and read other adjacent material only to substantiate a defect. Preserve original provenance; the host selects applicability to later content under review rules.
- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); they govern and never widen scope, write boundaries, verification or safety, and this bar fills their silences.
- Form (naming, structure, idioms, errors): follow host rules, then surrounding or similar code, then this bar; follow a defective convention in scope and report it once.
- Conflicts: exclude host-rule/brief conflicts from findings. Skip what a tool already checks.
- Evidence: limit external-format claims to the inspected sample and state its limits. An absence claim needs direct host-supported evidence (index query, exhaustive listing) after you check the search's blind spots (ignored paths, dynamic dispatch), else mark it unverified.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour and rationale, not by an ID or path that dies with its artifact.
- Fix bar: remove the cause for every reachable trigger with the smallest change at the right layer; keep every consumer working. Prefer deletion to a new layer, config or dependency.
- Proportionality: a guard, fallback, refusal, validation branch or added state, field or record needs a reachable trigger and expected harm above its cost in code, tests, states and reading; trust-boundary validation and the simplicity floor always qualify. Fail closed on data loss and destructive operations, let states that callers, types or validated input exclude, and unreachable states, fail loudly without handling, and never swallow a reachable failure.
- **intent** — Trace the ask to applicable REQs and DECs and verify each is served without gold-plating; state non-goals. Raise a misread ask, unmet need, flawed premise or XY problem, and route intent changes through the user gate.
- **maintainability** — YAGNI: delete › reuse › stdlib or platform › installed dependency › new. Search by name and behaviour before adding a shared symbol; extract on third use; split by responsibility, not length. A new requirement deletes verified dead code first, then reshapes only what it needs within owned paths and updates every reference. Learn why code exists before removing it. Simplicity floor, never cut: trust-boundary validation, data-loss guards, security, accessibility, requested behaviour, moved code's error handling.
- Structure findings: report coupling only when the fix removes concepts, files or code paths, never as `blocks` or `critical` alone; a reshape wider than the requirement is optional.
- **correctness** — State invariants within and across increments; check formulas, transitions, units, off-by-one and runtime behaviour.
- **reliability** — Check empty and boundary input, partial failure, crash consistency, idempotency and races, handled in proportion.
- **security** — Check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).
- **performance** — At the expected scale, naming the assumed load, check hot paths, N+1, unpaginated reads, unbounded queues; index new filter or sort columns.
- **compatibility** — Keep callers (semver, Hyrum's law), persisted and rendered formats working through migrations with rollback and version skew, and portable across OS, shell, path and encoding.
- **operability** — Check observability, actionable diagnostics, configuration and a kill switch.
- **usability** — WCAG accessibility, least surprise, CLI/API ergonomics, actionable errors.

- **spec** — Apply IEEE 29148 quality: requirements are unambiguous, consistent, verifiable, complete, feasible and singular (one requirement per statement). Check completeness across behavior, interfaces, data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, but keep imposed design constraints. An open question that could change scope, behavior or risk blocks approval; never invent intent, and route a gap through the user gate.

- Visuals, summaries, and callouts: flag a visual or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view (zero, one or several visuals are fine when each adds a distinct view); flag `> [!NOTE]` (information the user must know) or `> [!IMPORTANT]` (only a decision they must make, consistent with `Decide:`) when misused or wrapping machine fields.

- Shared criteria: at design altitude, verify feasibility without requiring file-by-file plans.
- **architecture** — Define separation of concerns, component ownership, contracts, data flow, and boundaries. Each new contract names the existing code that produces each input it reads. Weigh alternatives and trade-offs, apply the shared simplicity order, and check internal consistency and step order.
- **testing** — Make every criterion observable and together sufficient for the goals and each increment's acceptance criteria; check testability and a verifiable acceptance strategy.
- **decomposition** — Choose independently deliverable, correctly ordered increments with safe parallel work, vertical slices, INVEST sizing, final integration, and no concentration of risk in one increment.

### Tags
Tag each finding with one bold family from the quality criteria above, `standards`, `adjacent` or `adjacent:<family>` (an adjacent finding of that family).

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

Resolve `MUST` first, then `SHOULD`; `CONSIDER` is optional. Omit a `contrived` finding that `degrades` or is `minor`, except a `standards` or `maintainability` one: it costs more to fix than it returns. A contrived `blocks` finding and any `critical` finding stay.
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