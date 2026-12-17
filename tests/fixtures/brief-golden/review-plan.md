Review this unimplemented plan rigorously and in proportion: verify its premise and that it delivers the user's intent and requested features or design increment through concrete files and symbols, step order, error behavior, prerequisite evidence, exact checks and bounded blast radius. Over-specification and speculative guards are defects.

### Review against
- Governing targets: every spec REQ and DEC for a standalone plan; inherited acceptance criteria and applicable REQs for an increment plan, using the approved design's increment mapping to check remaining coverage.
- Judge those targets with the quality criteria below; report unmet or contradicted intent as `intent` and a governing-spec text defect as `spec` (locus `§ Spec: <heading>`), before other tags.
- The plan summary, success criteria and task graph.

### Inspection
Read and search files; run read-only commands in the foreground. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Edit no files; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
Read the whole spec at Spec Path first.
Report host-rule violations on changed lines or sections as `standards`, elsewhere as `adjacent`.
Read the authoritative plan, its named files and the tests needed to verify a claim. Check task constraints (including rationale for non-obvious prerequisites), nested file ownership and each criterion's checks, and judge the plan against its Plan standard. Report a missing decision that prevents safe implementation; report a routine writer choice only with a concrete consequence, such as a failed criterion, broken invariant or ownership conflict.
Findings apply to the captured revision and Scope. Inspect required callers, interfaces, host rules and governing material even outside Scope; report concrete existing-code defects met there or in the target, and read other adjacent material only to substantiate a defect. Preserve original provenance; the host selects applicability to later content under review rules.
- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); fitted to the host, they govern and never widen scope, write boundaries, verification or safety. This bar fills gaps.
- Form: consistency cuts reading cost: follow host rules, then nearby code, then this bar; local convention is no defect. Follow a defective in-scope convention, reporting it once with other instances.
- Conflicts: exclude host-rule/brief conflicts from findings. Skip what a tool already checks: reruns add no signal.
- Evidence: false claims mislead, so limit external-format claims to the inspected sample, stating limits. Absence needs direct evidence (index query, listing) covering blind spots (ignored paths, dynamic dispatch), else mark unverified.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour, not by an ID or path that dies with its artifact.
- Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.
- Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its cost in code, tests and reading. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Unreachable states (excluded by callers, types or validation) fail loudly without handling; never swallow a reachable failure.
- **intent** — The ask, functional correctness and the simplicity floor are never traded for brevity: dropped or broken behaviour ships a defect. Verify each applicable REQ and DEC is served; state non-goals. Flag gold-plating (consumer-boundary behaviour no REQ asks for, never internal helpers or refactors). Report a misread ask, unmet need, XY problem or intent change.
- **maintainability** — Agents and developers read and change code more than they write it, so favour fewer moving parts, clean code and clear names. Simplicity order: delete › reuse (search by name and behaviour) › stdlib or platform › installed dependency › new; extract on third use. A new requirement first deletes verified dead code, then reshapes only what it needs within owned paths, updating every reference. Learn why code exists before removing it; split by responsibility, not length.
- Structure findings: report coupling only when the fix simplifies structure, never as `blocks` or `critical` alone (coupling breaks no user); a wider reshape is optional.
- **correctness** — Wrong results fail the ask: state invariants in and across increments; check formulas, transitions, units, runtime behaviour.
- **reliability** — Failures must not corrupt state: check empty and boundary input, partial failure, crash consistency, idempotency and races.
- **security** — Attackers exploit what goes unchecked: check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).
- **performance** — Cost grows with load: name the assumed load; check hot paths, N+1, unpaginated reads; index new filter or sort columns.
- **compatibility** — Callers outlive a change: keep callers (semver, Hyrum's law), persisted and rendered formats working through migrations with rollback and version skew, and portable across OS, shell, path and encoding.
- **operability** — Operators fix what they see: check observability, actionable diagnostics, configuration and a kill switch.
- **usability** — Users misuse what surprises or excludes them: WCAG accessibility, CLI/API ergonomics, actionable errors.

- **spec** — Specs are the judging contract: apply IEEE 29148 quality (unambiguous, consistent, verifiable, feasible, singular requirements) and check completeness across behavior, interfaces, data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, but keep imposed design constraints. Never invent intent; report an open question that could change scope, behavior or risk as a blocking gap.
- Visuals, summaries, and callouts: readers trust artifacts, so flag a visual or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view; flag `> [!NOTE]` (must-know info) or `> [!IMPORTANT]` (only a user decision, as in `Decide:`) when misused or wrapping machine fields.

- Shared criteria: a defect costs least to fix in the plan, so apply the shared section to proposed changes and touched interfaces at planning altitude, without requiring written implementation.
- Plan standard: authors and reviewers share it. Writers see code a plan cannot, so it states observable outcomes, binding interfaces and invariants, ownership, dependencies, failure behavior and verification. Specify an exact algorithm only when correctness or a binding constraint depends on that choice; routine implementation choices stay with the writer.
- Pins: each task names the tests, golden fixtures and byte or line ceilings that pin its touched files, with current headroom, and owns as [MODIFY] or [GENERATED] each golden, generated output or ceiling its change can exceed, since an unowned pin fails only at final integration; a missing pin or headroom is a defect.
- **architecture** — A plan that contradicts its inputs misleads every task: preserve the increment's inherited contract and acceptance criteria. Check producer/consumer mismatches, step order, self-contradiction, boundary leaks and consistency with host rules and specs. Treat the governed design as settled; raise a design-changing proposal through the orchestrator's amendment path.
- **decomposition** — Tasks must land independently: check the prerequisite DAG, ownership boundaries, producer/consumer contracts and claimed independence. A task that consumes another's output without a prerequisite is a defect. Contention on a shared write path is a defect only when neither a Task Map `Prerequisites` ordering nor a justified `Overlap:` line covers it; shared port, cache or output contention needs a prerequisite. Keep tasks meaningful, neither fragmented nor oversized: vertical slices with INVEST task sizing, safe parallel work, final integration, and no risk concentrated in one increment.
- Test planning: an unobservable criterion proves nothing, so make each criterion observable through a named behavior test or exact verification step, its `Seams:` entry, pass/fail outcomes and edge cases; `<skills-dir>/dispatch/references/templates/plan.md#field-notes` governs test selectors and named-test matching; any violation is a defect.

- **testing** — A durable test costs run time, tokens and upkeep on every change, so it stays only through four gates:
  1. Contract: it observes behaviour (returns, errors, persisted state, effects) some consumer, internal included, relies on, traced to a REQ, DEC, doc or past defect.
  2. Defect: it names a plausible regression that is severe (contract, data, security, protocol) or non-obvious (past defect, review-missed surprise).
  3. Oracle: requirement-derived (exact, else a property or tolerance); fails on broken behaviour, survives refactors; pairs each never-happens assertion with a case where it happens; asserts the error type callers branch on, not wording.
  4. Unique kill: no other retained test or static check catches it; static checks never prove runtime authorization or transitions.
- Shape: each layer up costs more on every run, so test one case per equivalence class and boundary at the cheapest layer that observes it (logic > unit > integration > end-to-end); merge only within one consumer scenario. Prefer typed boundary fakes proved by shared contract checks, and state over call counts; amortize setup at the highest level. Add no browser/E2E harness to a repository lacking one; if setup or mocks outweigh regression risk, use the closest executable or review evidence and record the limit.
- Prune: the burden is on the test: without one line of gate evidence, delete, merge or downgrade it. Failure classes: tests of **the past** (superseded spec or code), **nothing** (runtime, framework or type guarantees; self-mocked, self-derived or source-restated assertions; padding; duplicates: same defect, same entry point) and **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), plus dedicated tests of glue or wrappers without nested control flow, compound booleans, regexes, parsers, formulas or simplicity-floor, auth, persistence or protocol boundaries. A test a criterion's `Check:` selects meets the same bar. Strengthen weak oracles; flag uncovered contracts, failures and seams, and unused test-only production helpers. Code review enforces this and never reverses bar-compliant pruning.
- Naming: behaviour outlives code, so name tests, describe blocks, files, comments, headers and fixtures for it.

### Tags
Tag each finding with one bold family from the quality criteria above, `standards`, `adjacent` or `adjacent:<family>` (an adjacent finding of that family).

### Budget
Stop early when grounded; exceed the advisory tool-turn target only for an evidenced in-scope risk.
Platform delegates get a `[DEADLINE]` line: answer before it; if `wrap-up at` is listed, stop tool calls when prompted and answer from work so far.

### Severity
Rate each finding on `impact` and `trigger`; never report `severity`, which the toolkit derives.

- `impact`: `critical` — security breach or irreversible data loss (`defect` names the boundary crossed or data lost); `blocks` — the promised outcome or a binding constraint fails; `degrades` — lowers the outcome without blocking; `minor` — negligible effect or optional improvement.
- `trigger`: `realistic` — normal use, one plausible fault or attacker-controlled input at a trust boundary produces it, or a host-rule, convention, maintainability or simplicity defect exists in the artifact; `contrived` — needs several independent faults, contrived input, a breached internal contract or a speculative hypothetical.

| `impact` | `trigger: realistic` | `trigger: contrived` |
|---|---|---|
| `critical` | `MUST` | `MUST` |
| `blocks` | `MUST` | `SHOULD` |
| `degrades` | `SHOULD` | `CONSIDER` |
| `minor` | `CONSIDER` | `CONSIDER` |

Resolve `MUST` first, then `SHOULD`; `CONSIDER` is optional. Omit a `contrived` `degrades` or `minor` finding (it costs more to fix than it returns) unless it is `standards` or `maintainability`. A contrived `blocks` finding and any `critical` finding stay.
In plan reviews, `blocks` means the plan as written cannot deliver its outcome or breaks a binding constraint. A gap that the plan's own Check gates would surface deterministically during implementation (a fixture update, a test assertion) is `degrades`.
- Ground each finding in a failure and its trigger path (caller, input, fault), a host rule, a measurable cost or a known vulnerability class; one per defective predicate, listing every reachable state.
- A coupling or simplicity finding names the concepts, files or code paths removed. Outside the simplicity floor, harm must exceed the fix's code and reading cost; host-rule and reachable intent or correctness defects do, preference never.
- Spec Decisions and Non-goals, approved governing decisions except the artifact's own, and earlier rulings are closed: contest one by name with unweighed evidence. Re-verify an accepted `MUST` at source: it stays open while its defect does.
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