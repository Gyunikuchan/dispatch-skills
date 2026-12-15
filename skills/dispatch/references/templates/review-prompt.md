# Review prompt (shared frame)

Shared by every review kind; `domain/prompt.ts` `assembleTemplate` fills each `<<slot:NAME>>` from its kind block and the shared blocks (`qualityBar` output, `review-severity.md`).

## Prompt template

Populate the template variables (kind blocks declare the rest):

- `<User Focus Areas>` — structural `governing.finalFocusPaths`, or `General review` when absent or empty.
- `<Tool Turn Budget>` — toolkit-computed advisory turn target.

````markdown
<<slot:opener>>

### Review against
<<slot:against>>

### Inspection
Read and search files; run read-only commands in the foreground. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Edit no files; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
Read the whole spec at Spec Path first.
Report host-rule violations on changed lines or sections as `standards`, elsewhere as `adjacent`. A form pattern that matches established local convention is not a finding; when the convention is defective, report it once and name the other instances in `defect`. Skip checks that configured linters, formatters or type checkers enforce.
<<slot:inspection>>
Findings apply to the captured revision and Scope. Inspect required callers, interfaces, host rules and governing material even outside Scope; report concrete existing-code defects met there or in the target, and read other adjacent material only to substantiate a defect. Preserve original provenance; the host selects applicability to later content under review rules.
<<slot:quality>>

### Tags
Tag each finding with one bold family from the quality criteria above, `standards`, `adjacent` or `adjacent:<family>` (an adjacent finding of that family).

### Budget
Stop early when grounded; exceed the advisory tool-turn target only for an evidenced in-scope risk.
<<slot:deadline>>
<<slot:budget>>

### Severity
<<slot:rubric>>
<<slot:severity>>
<<slot:grounding>>
`defect` states the trigger path, the consequence at the locus and what must stop being true; `proposedFix` is one option; the author may fix differently.

### Reply
Reply with one JSON object of all findings, last in the reply (own line or final fenced block).
When all requirements, invariants, and boundaries hold, return `CLEAN` — a clean review on sound work is the expected high-signal outcome:
```json
{"status":"CLEAN","findings":[]}
```

Otherwise use status `FINDINGS`, every field per finding:
```json
{"status":"FINDINGS","findings":[{"impact":"critical|blocks|degrades|minor","trigger":"realistic|contrived","locus":"<<slot:locus>>","tag":"<tag>","defect":"<defect>","proposedFix":"<proposed fix>"}]}
```

<<slot:closing>>
<<slot:rereview>>
<<slot:preregister>>

### Context
<<slot:context>>
Spec Hash is lint's identity, not a raw-file hash.
- Focus: <User Focus Areas>
- Scope: <Review Scope>
- Advisory Tool Turn Target: <Tool Turn Budget>
````

## Platform deadline template

```markdown
Platform delegates get a `[DEADLINE]` line: answer before it; if `wrap-up at` is listed, stop tool calls when prompted and answer from work so far.
```

## Re-review template

```markdown
On re-review, `### Settled in earlier rounds` lists the earlier rulings. Listed user decisions are closed; re-raise one only with evidence that was not available when the user decided. Rows marked `(new)` were accepted since the previous round; inspect their loci and interactions first. When Scope names changed sections or paths, raise new in-scope findings only there; `adjacent` findings may cite any locus. Stop at that blast radius. For each new finding, add `origin`: `fix-induced` when an earlier fix caused the defect, `original` when the defect predates those fixes, `unknown` when you cannot tell.
```

## Pre-registration template

```markdown
Before opening the artifact or the context map, read the code that the spec's REQs touch and list 3-5 expected changes and risks in plain text outside the JSON reply. Then judge the artifact against the spec and that list: an omitted expected change or an unexpected one is a candidate finding to verify at source.
```
