Review the implementation for intent, correctness and proportionality; question assumptions in its code beyond plan conformance.

### Review against
- Assess applicable spec REQs/DECs and plan `## Success Criteria` from the diff and tests; a goal missed or met only on paper is `intent`.
- Separate workflow gates prove checks ran; code review does not.
- Plan `## Key Decisions & Assumptions` are settled: propose no alternative as a fix; report contradictions only as `intent`, citing the decision in `defect`.

Anchor reuse findings on the new symbol (citing existing equivalent `path:L<line>` in `defect`), and code `spec` findings on the changed line (citing `§ Spec: <heading>`).

### Inspection
Read the whole spec at Spec Path first: a user quote outranks its paraphrase, a later decision an earlier quote.
Read and search files; run read-only commands in the foreground, Git for inspection only. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Work read-only: output only your reply; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
If you cannot read the target or the governing spec after trying your other read tools, reply only `{"status":"BLOCKED","reason":"<what you could not read, and why>"}`; a missing convenience tool or an unrun test is not a blocker.
Judge from spec and code before reading the artifact's self-explanation; verify touched callers, interfaces and requirement surfaces at source, even outside Scope.
Obey an explicit Git range in Scope; else inspect unstaged, staged and untracked text/source files (excluding `.scratch/`, generated, vendored and binary), or the caller-supplied merge-base..`HEAD` range if empty. On `Full review`, verify every caller of a changed shared invariant, contract or signature now. Use the code index if present, else search.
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

- **spec** — Verify against REQs, DECs and constraints; report ambiguous, contradictory, unverifiable or missing text as a spec defect—never invent intent.
- Naming & comments: name for domain meaning (never rename external contracts); comment only rationale or external facts, keeping host markers, active `TODO:`/`FIXME:` and tool directives.
- Safe DRY: merge only matching intent and behaviour (wrong merges couple change). Leave/report copies that differ, are coincidental, need >2–3 options, or touch money, auth, migrations or concurrency.

- **testing** — Keep a test only through four gates:
  1. Contract: observes consumer-relied behaviour traced to a REQ, DEC, doc or past defect.
  2. Defect: names a plausible severe (contract, data, security, protocol) or non-obvious regression.
  3. Oracle: requirement-derived (exact/property/tolerance), fails on broken behaviour, refactor-safe, pairs negative checks with positive cases, checks error types over wording.
  4. Unique kill: no other retained test or static check catches it (static checks never prove runtime authz or transitions).
- Shape: one case per class/boundary at the cheapest layer (logic > unit > integration > e2e), merging within one consumer scenario. Prefer contract-proved fakes and state over call counts; amortize setup high. Add no browser/E2E harness if absent; when setup outweighs risk, record the closest executable/review evidence.
- Prune: without one-line gate evidence, delete, merge or downgrade. Cut **the past** (superseded spec/code), **nothing** (language/type guarantees, self-mocked/restated assertions, padding, duplicate defects), **the implementation** (mirrored logic, private state, call order, mock counts, non-contract wording), and tests of trivial glue/wrappers lacking branching, parsers, regexes, formulas or simplicity-floor/authz/persistence/protocol boundaries. Plan-selected tests face the same bar. Strengthen weak oracles; flag uncovered contracts, failures, seams and unused test-only production helpers; never reverse bar-compliant pruning.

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
{"status":"FINDINGS","findings":[{"impact":"critical|blocks|degrades|minor","trigger":"realistic|contrived","locus":"<relative-file>:L<line>","tag":"<tag>","defect":"<defect>","proposedFix":"<proposed fix>"}]}
```

Anchor in-scope findings on diff-added/changed lines; elsewhere is `adjacent` at its real `path:L<line>` locus.

### Context
- Task: Add a retry budget to the fetch helper
- Spec Path: <repo>/fixture.spec.md
- Spec Hash: sha256:11d43f21e5c822eb0e2a50a2d1e45e4240d8f57b7d4cf0de300434f72e28dc5b
- Plan: <repo>/fixture.plan.md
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