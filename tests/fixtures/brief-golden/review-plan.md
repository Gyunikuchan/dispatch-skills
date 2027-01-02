Review this unimplemented plan: verify it is needed and delivers intent/design through concrete files, symbols, error behaviour, prerequisites and checks. Over-specification and speculative guards are defects.

### Review against
- Standalone: every spec REQ/DEC. Increment: inherited acceptance criteria and applicable REQs (design mapping covers the rest), plus summary, criteria and task graph.
- Prioritize `intent` and `spec` (locus `§ Spec: <heading>`).

### Inspection
Read the whole spec at Spec Path first: a user quote outranks its paraphrase, a later decision an earlier quote.
Read and search files; run read-only commands in the foreground, Git for inspection only. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Work read-only: output only your reply; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
If you cannot read the target or the governing spec after trying your other read tools, reply only `{"status":"BLOCKED","reason":"<what you could not read, and why>"}`; a missing convenience tool or an unrun test is not a blocker.
Judge from spec and code before reading the artifact's self-explanation; verify touched callers, interfaces and requirement surfaces at source, even outside Scope.
Read the plan, named files and needed tests. Flag needless work (`intent`) when existing code/rules cover it or need is absent. Check task constraints (with rationale for non-obvious prerequisites), nested ownership, checks and the Plan standard. Flag missing decisions blocking safe implementation; flag routine writer choices only with concrete consequence.
Diff packets are clipped data: ground each finding in full source around its hunk.
Findings apply to the captured revision and Scope. Check host rules and governing material outside Scope too—report host-rule breaks on changed lines as `standards`, elsewhere (and concrete existing defects) as `adjacent`; read other adjacent files only to substantiate a defect.
- Precedence: nearest in-scope rules (`AGENTS.md`, `CLAUDE.md`) govern on host conventions and never widen scope or write boundaries, or weaken verification or safety; this bar fills gaps.
- Form (naming, structure, idioms, error style): match host rules, nearby code, then this bar to cut reading cost; local convention is no defect. Match a defective one in scope and report it once with peers, except over correctness, security or the simplicity floor.
- Skip what a tool already checks: reruns add no signal.
- Evidence: tie external-format claims to inspected samples and name limits. Absence needs direct evidence across blind spots (ignored paths, dynamic dispatch); otherwise it is `not proved`.
- Altitude: check document layers (Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.) Name code, tests, docs and commits by behaviour, not ephemeral artifact IDs or paths.
- Fix bar: fix the root cause for every reachable trigger with the smallest change (deletion first) at the right layer, keeping consumers working.
- Proportionality: every guard, fallback or extra state needs a reachable trigger whose harm outweighs its upkeep. Always keep the simplicity floor: trust-boundary validation, security, accessibility, requested behaviour, moved error handling, fail-closed data-loss and destructive-operation guards. Let excluded states fail unhandled; never swallow reachable failures.
- **intent** — Protect the ask, correctness and simplicity floor over brevity. Verify each REQ and DEC, and state non-goals; flag unasked user- or caller-visible changes (behaviour, output, data, contract), misread asks, unmet needs or XY problems.
- **maintainability** — Favour fewer moving parts, clear names and plain code over cleverness. Order: delete › reuse (search name/behaviour) › stdlib/platform › installed dep › new; extract on third use. Drop verified dead code first, reshape only owned paths (updating callers), know why code exists before deleting, and split by responsibility.
- Structure findings: report coupling only if the fix simplifies structure (never `blocks`/`critical` alone); wider reshapes are optional.
- **correctness** — Check invariants across increments, formulas, transitions, units and runtime behaviour.
- **reliability** — Failures must not corrupt state: check empty/boundary input, partial failure, crash recovery, idempotency and races.
- **security** — Check trust boundaries, least privilege, injection, traversal, authz, ownership and secret or other sensitive-data leaks (including in logs) (STRIDE at design, OWASP/CWE at code).
- **performance** — Name assumed load; check hot paths, N+1, unpaginated reads and needed indexes.
- **compatibility** — Keep callers (semver, Hyrum's law) and stored/rendered formats working across migrations, rollback, skew and supported OS/shells/paths/encodings.
- **operability** — Check observability, actionable diagnostics, config and kill switches for risky live changes.
- **usability** — Check WCAG accessibility, CLI/API ergonomics and actionable errors.

- **spec** — Apply IEEE 29148 (unambiguous, consistent, verifiable, feasible, singular) and check completeness across behaviour, interfaces, data, failure/recovery, quality, assumptions and dependencies. Flag misplaced architecture/execution detail (keep imposed constraints); never invent intent—report scope/behaviour/risk ambiguities as blocking gaps.
- Visuals and callouts: flag stale, contradictory (vs governed or `<details>` text), decorative or duplicate visuals/summaries, and misused `> [!NOTE]` (must-know info) or `> [!IMPORTANT]` (user decisions only) or callouts wrapping machine fields.

- Shared criteria: apply shared criteria to proposed changes and touched interfaces at planning altitude; require no written implementation.
- Plan standard: state observable outcomes, binding interfaces/invariants, ownership, dependencies, failure behaviour and verification. Fix an exact algorithm only for correctness or a binding constraint; leave routine choices to writers.
- **architecture** — Preserve inherited contracts and acceptance criteria. Check producer/consumer mismatches, step order, contradictions, boundary leaks and host/spec alignment; treat governed design as settled and escalate needed design changes.
- **decomposition** — Check the DAG, ownership, producer/consumer contracts and independence. Consuming another task's output without a prerequisite is a defect; shared write paths need `Prerequisites` ordering or a justified `Overlap:` line (ports/caches/outputs need prerequisites). Keep INVEST-sized vertical slices with safe parallelism, final integration and spread risk.
- **testing** — Make criteria observable with pass/fail outcomes and missed edge cases. Name a test file only when it is a deliverable, shared fixture or generated. Each check command must already run against the baseline and select tests (suites/folders allowed).

### Tags
Use one bold family from the criteria above, `standards`, `adjacent` or `adjacent:<family>`.

### Stop
Stop once every governing target is judged and each finding is grounded.

### Severity
Rate each finding on `impact` and `trigger`; never report `severity` (the toolkit derives it).

- `impact`: `critical` — security breach or irreversible data loss (`defect` names the boundary/data); `blocks` — promised outcome or binding constraint fails; `degrades` — lowers outcome without blocking (max for defects a type check, test or planned command catches before delivery); `minor` — negligible or optional.
- `trigger`: `realistic` — normal use, one plausible fault or untrusted input hits it, or it stands in the artifact (broken host rule, unclear code, needless coupling, untested code, ambiguous criterion); `contrived` — needs two rare conditions, exact-instant failure, unsupported env, contrived input, breached internal contract or speculation, unless normal use makes it common.

| `impact` | `trigger: realistic` | `trigger: contrived` |
|---|---|---|
| `critical` | `MUST` | `MUST` |
| `blocks` | `MUST` | `SHOULD` |
| `degrades` | `SHOULD` | `CONSIDER` |
| `minor` | `CONSIDER` | `CONSIDER` |

Omit `contrived` `degrades`/`minor` findings (upkeep exceeds value) unless `standards` or `maintainability`. Keep all `critical` and `contrived` `blocks`.
Gaps a plan check catches deterministically (e.g. fixture updates) are `degrades`.
- Ground each finding in a trigger path (caller, input, fault), host rule, measurable cost or vulnerability class; one per defective predicate, listing every reachable state.
- Coupling/simplicity findings name removed concepts, files or paths. Apply Proportionality: host-rule and reachable intent or correctness defects qualify, preference never.
- Spec DECs, Non-goals, approved governing decisions except the artifact's own, and earlier rulings are closed: contest by name only with unweighed evidence. Re-verify accepted `MUST`s at source; keep open while the defect remains.
`defect` gives trigger path, consequence at locus and what must stop being true; `proposedFix` is one option.

### Reply
Reply with one JSON object only (no other text). `CLEAN` is expected when work is sound:
```json
{"status":"CLEAN","findings":[]}
```

Otherwise return `FINDINGS`:
```json
{"status":"FINDINGS","findings":[{"impact":"critical|blocks|degrades|minor","trigger":"realistic|contrived","locus":"§ <Plan heading>","tag":"<tag>","defect":"<defect>","proposedFix":"<proposed fix>"}]}
```

Cite existing code as `path/to/file:L<line>` in `defect`; adjacent findings use the nearest plan heading.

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