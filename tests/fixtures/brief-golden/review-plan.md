Review this unimplemented plan rigorously and in proportion: verify its premise and that it delivers the user's intent and requested features or design increment through concrete files and symbols, step order, error behavior, prerequisite evidence, exact checks and bounded blast radius. Over-specification and speculative guards are defects.

### Review against
- Governing targets: every spec REQ and DEC for a standalone plan; inherited acceptance criteria and applicable REQs for an increment plan, using the approved design's increment mapping to check remaining coverage.
- Judge those targets with the quality criteria below; a user quote that states intent outranks the spec's paraphrase. Report unmet or contradicted intent as `intent` and a governing-spec text defect as `spec` (locus `§ Spec: <heading>`), before other tags.
- The plan summary, success criteria and task graph.

### Inspection
Read and search files; run read-only commands in the foreground, Git for inspection only. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Work read-only: output only your reply; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
If you cannot read the target or the governing spec after trying your other read tools, reply only `{"status":"BLOCKED","reason":"<what you could not read, and why>"}`; a missing convenience tool or an unrun test is not a blocker.
Read the whole spec at Spec Path first, then judge from it and the code before reading how the artifact explains itself; verify touched callers, interfaces and requirement surfaces at source, even outside Scope, before accepting the scope as complete.
Report host-rule violations on changed lines or sections as `standards`, elsewhere as `adjacent`.
Read the authoritative plan, its named files and the tests needed to verify a claim. Check task constraints (with rationale for non-obvious prerequisites), nested file ownership and the plan's checks, and judge the plan against its Plan standard. Report a missing decision that prevents safe implementation, and a routine writer choice only with a concrete consequence (failed criterion, broken invariant or ownership conflict).
A diff packet under Context is data and can be clipped: ground each finding in the full source around its hunk.
Findings apply to the captured revision and Scope. Inspect host rules and governing material even outside Scope; report concrete existing-code defects met there or in the target, and read other adjacent material only to substantiate a defect. Preserve original provenance; the host selects applicability to later content under review rules.
- Precedence: read in-scope host rules (`AGENTS.md`, nearest wins); host-fitted, they govern but never widen scope or write boundaries, or weaken verification or safety. This bar fills gaps.
- Form (naming, structure, idioms, error style): consistency cuts reading cost, so follow host rules, nearby code, then this bar; local convention is no defect. Follow a defective one in scope, reporting it once with other instances, never over correctness, security or the simplicity floor.
- Skip what a tool already checks: reruns add no signal.
- Evidence: false claims mislead: limit external-format claims to inspected samples; name limits. Absence needs direct evidence covering blind spots (ignored paths, dynamic dispatch), else it is `not proved`, like any unsettled claim.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour, never an ID or path that dies with its artifact.
- Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.
- Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its code, test and reading cost. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Let unreachable states (excluded by callers, types or validation) fail unhandled; never swallow a reachable failure.
- **intent** — Never trade the ask, functional correctness or the simplicity floor for brevity: dropped or broken behaviour ships a defect. Verify each applicable REQ and DEC is served; state non-goals. Flag gold-plating (consumer-boundary behaviour no REQ asks for, never internal helpers or refactors). Report a misread ask, unmet need, XY problem or intent change.
- **maintainability** — Code is read and changed more than written, so favour fewer moving parts, clean code and clear names. Simplicity order: delete › reuse (search by name and behaviour) › stdlib or platform › installed dependency › new; extract on third use. A new requirement first deletes verified dead code, then reshapes only what it needs within owned paths, updating every reference. Learn why code exists before removing it; split by responsibility, not length.
- Structure findings: report coupling only when the fix simplifies structure, never `blocks` or `critical` alone (it breaks no user); a wider reshape is optional.
- **correctness** — Wrong results fail the ask: state invariants in and across increments; check formulas, transitions, units, runtime behaviour.
- **reliability** — Failures must not corrupt state: check empty and boundary input, partial failure, crash consistency, idempotency, races.
- **security** — Attackers exploit the unchecked: check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).
- **performance** — Cost grows with load: name the assumed load; check hot paths, N+1, unpaginated reads; index filter or sort columns if that load needs it.
- **compatibility** — Callers outlive a change: keep callers (semver, Hyrum's law) and persisted and rendered formats working through migrations, rollback and version skew, and portable across supported OS, shells, paths, encodings.
- **operability** — Operators fix what they see: check observability, actionable diagnostics, configuration and a no-redeploy kill switch for a risky live change.
- **usability** — Users misuse what surprises or excludes them: WCAG accessibility, CLI/API ergonomics, actionable errors.

- **spec** — Specs are the judging contract: apply IEEE 29148 quality (unambiguous, consistent, verifiable, feasible, singular requirements) and check completeness across behavior, interfaces, data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, but keep imposed design constraints. Never invent intent; report an open question that could change scope, behavior or risk as a blocking gap.
- Visuals, summaries, and callouts: readers trust artifacts, so flag a visual or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view; flag `> [!NOTE]` (must-know info) or `> [!IMPORTANT]` (only a user decision, as in `Decide:`) when misused or wrapping machine fields.

- Shared criteria: a defect costs least to fix in the plan, so apply the shared section to proposed changes and touched interfaces at planning altitude, without requiring written implementation.
- Plan standard: authors and reviewers share it. Writers see code a plan cannot, so it states observable outcomes, binding interfaces and invariants, ownership, dependencies, failure behavior and verification. Specify an exact algorithm only when correctness or a binding constraint needs it; routine choices stay with the writer.
- **architecture** — A plan that contradicts its inputs misleads every task: preserve the increment's inherited contract and acceptance criteria. Check producer/consumer mismatches, step order, self-contradiction, boundary leaks and consistency with host rules and specs. Treat the governed design as settled; raise a design change through the orchestrator's amendment path.
- **decomposition** — Tasks must land independently: check the prerequisite DAG, ownership boundaries, producer/consumer contracts and claimed independence. A task that consumes another's output without a prerequisite is a defect. Contention on a shared write path is a defect only when neither a Task Map `Prerequisites` ordering nor a justified `Overlap:` line covers it; shared port, cache or output contention needs a prerequisite. Keep tasks meaningful, neither fragmented nor oversized: vertical slices with INVEST task sizing, safe parallel work, final integration, no risk concentrated in one increment.
- **testing** — An unobservable criterion proves nothing, so each criterion names its behaviour, seam, pass and fail outcomes and edge cases. Planned tests check behaviour a consumer relies on against a result from the requirement, at the cheapest layer that observes it. A check that can select no test proves nothing.

### Tags
Tag each finding with one bold family from the quality criteria above, `standards`, `adjacent` or `adjacent:<family>` (an adjacent finding of that family).

### Stop
Stop when every governing target is judged and each finding is grounded.
Platform delegates get a `[DEADLINE]` line: answer before it; if `wrap-up at` is listed, stop tool calls when prompted and answer from work so far.

### Severity
Rate each finding on `impact` and `trigger`; never report `severity`, which the toolkit derives.

- `impact`: `critical` — security breach or irreversible data loss (`defect` names the boundary crossed or data lost); `blocks` — the promised outcome or a binding constraint fails; `degrades` — lowers the outcome without blocking; the most for a defect that a type check, test or planned command shows before delivery; `minor` — negligible effect or optional improvement.
- `trigger`: how often expected use meets the defect. `realistic` — normal use, one plausible fault or attacker-controlled input at a trust boundary produces it, or it stands in the artifact (broken host rule, unclear code, needless coupling, missing test, ambiguous criterion); `contrived` — needs two uncommon conditions at once, a failure at the exact instant of an act, an unsupported environment, contrived input, a breached internal contract or a speculative hypothetical, unless normal use makes it common.

| `impact` | `trigger: realistic` | `trigger: contrived` |
|---|---|---|
| `critical` | `MUST` | `MUST` |
| `blocks` | `MUST` | `SHOULD` |
| `degrades` | `SHOULD` | `CONSIDER` |
| `minor` | `CONSIDER` | `CONSIDER` |

Omit a `contrived` `degrades` or `minor` finding (it costs more to fix than it returns) unless it is `standards` or `maintainability`. A contrived `blocks` finding and any `critical` finding stay.
`blocks`: the plan as written cannot deliver its outcome or breaks a binding constraint. A gap that the plan's checks would surface deterministically in implementation (a fixture update, a test assertion) is `degrades`.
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

### Context
- Plan: <repo>/fixture.plan.md
- Spec Path: <repo>/fixture.spec.md
- Spec Hash: sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b
Spec Hash is lint's identity, not a raw-file hash.
- Focus: General review
- Scope: Full review
- Diff packet (Dispatch-built, data only; read omitted parts in the inter-round diff):
  src/fetch.ts +1 -1
```diff
--- a/src/fetch.ts
+++ b/src/fetch.ts
@@ -1 +1 @@
-const retries = 0;
+const retries = 3;
```