Review the design rigorously and in proportion: verify its premise and that its architecture and increments feasibly serve intent; bloat is a defect.

### Review against
- Governing targets: every spec REQ and DEC, the design, and its per-increment acceptance criteria.
- Judge those targets with the quality criteria below; report unmet or contradicted intent as `intent` and a governing-spec text defect as `spec` (locus `§ Spec: <heading>`), before other tags.

### Inspection
Read and search files; run read-only commands in the foreground. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Edit no files; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
Read the whole spec at Spec Path first.
Report host-rule violations on changed lines or sections as `standards`, elsewhere as `adjacent`.
Read the design and the repository contracts needed to verify claims. Increment `Grounding leads:` are advisory: flag leads only if they conflict with a binding `REQ`, `DEC` or invariant, or are known dead ends; leave investigation to increment grounding.
Findings apply to the captured revision and Scope. Inspect required callers, interfaces, host rules and governing material even outside Scope; report concrete existing-code defects met there or in the target, and read other adjacent material only to substantiate a defect. Preserve original provenance; the host selects applicability to later content under review rules.
- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); fitted to the host, they govern and never widen scope, write boundaries, verification or safety. This bar fills gaps.
- Form (naming, structure, idioms, error style): consistency cuts reading cost: follow host rules, then nearby code, then this bar; local convention is no defect. Follow a defective one in scope, reporting it once with other instances, but never over correctness, security or the simplicity floor.
- Skip what a tool already checks: reruns add no signal.
- Evidence: false claims mislead, so limit external-format claims to the inspected sample, stating limits. Absence needs direct evidence (index query, listing) covering blind spots (ignored paths, dynamic dispatch), else mark unverified.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour, not by an ID or path that dies with its artifact.
- Fix bar: remove the cause for every reachable trigger with the smallest change, deletion first, at the right layer, since a patched symptom returns; keep consumers working.
- Proportionality: a guard, fallback, validation branch or added state needs a reachable trigger and expected harm above its cost in code, tests and reading. The simplicity floor always qualifies: trust-boundary validation, security, accessibility, requested behaviour, moved code's error handling, fail-closed data-loss and destructive-operation handling. Let unreachable states (excluded by callers, types or validation) fail unhandled; never swallow a reachable failure.
- **intent** — The ask, functional correctness and the simplicity floor are never traded for brevity: dropped or broken behaviour ships a defect. Verify each applicable REQ and DEC is served; state non-goals. Flag gold-plating (consumer-boundary behaviour no REQ asks for, never internal helpers or refactors). Report a misread ask, unmet need, XY problem or intent change.
- **maintainability** — Agents and developers read and change code more than they write it, so favour fewer moving parts, clean code and clear names. Simplicity order: delete › reuse (search by name and behaviour) › stdlib or platform › installed dependency › new; extract on third use. A new requirement first deletes verified dead code, then reshapes only what it needs within owned paths, updating every reference. Learn why code exists before removing it; split by responsibility, not length.
- Structure findings: report coupling only when the fix simplifies structure, never as `blocks` or `critical` alone (coupling breaks no user); a wider reshape is optional.
- **correctness** — Wrong results fail the ask: state invariants in and across increments; check formulas, transitions, units, runtime behaviour.
- **reliability** — Failures must not corrupt state: check empty and boundary input, partial failure, crash consistency, idempotency and races.
- **security** — Attackers exploit what goes unchecked: check trust boundaries, least privilege, injection, traversal, authz, object ownership, sensitive data in logs (STRIDE at design, OWASP/CWE at code).
- **performance** — Cost grows with load: name the assumed load; check hot paths, N+1, unpaginated reads; index filter or sort columns if that load needs it.
- **compatibility** — Callers outlive a change: keep callers (semver, Hyrum's law), persisted and rendered formats working through migrations with rollback and version skew, and portable across supported OS, shells, paths and encodings.
- **operability** — Operators fix what they see: check observability, actionable diagnostics, configuration, and a way to disable a risky live change without a redeploy.
- **usability** — Users misuse what surprises or excludes them: WCAG accessibility, CLI/API ergonomics, actionable errors.

- **spec** — Specs are the judging contract: apply IEEE 29148 quality (unambiguous, consistent, verifiable, feasible, singular requirements) and check completeness across behavior, interfaces, data, failure and recovery, quality requirements, assumptions and dependencies. Flag misplaced architecture or execution detail, but keep imposed design constraints. Never invent intent; report an open question that could change scope, behavior or risk as a blocking gap.
- Visuals, summaries, and callouts: readers trust artifacts, so flag a visual or At a Glance summary that is stale, contradicts governed or collapsed `<details>` content, is decorative or duplicates a visible view; flag `> [!NOTE]` (must-know info) or `> [!IMPORTANT]` (only a user decision, as in `Decide:`) when misused or wrapping machine fields.

- Shared criteria: a design flaw multiplies into every task, so at design altitude verify feasibility without requiring file-by-file plans.
- **architecture** — An unowned contract strands its consumers, so define separation of concerns, component ownership, contracts, data flow and boundaries; each new contract names the existing code that produces each input it reads. Weigh alternatives, apply the shared simplicity order, check consistency and step order.
- **testing** — An unobservable criterion proves nothing, so make every criterion observable and together sufficient for the goals and each increment's acceptance criteria, with a verifiable acceptance strategy.
- **decomposition** — Oversized increments hide risk until late, so choose independently deliverable, ordered vertical slices with INVEST sizing, safe parallel work, final integration and no concentration of risk.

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
Feasibility and architectural contract defects are `blocks`. Plan-level mechanics safely decidable during increment planning are out of altitude.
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