# Review prompt (shared frame)

Shared by every review kind; `domain/prompt.ts` `assembleTemplate` fills each `<<slot:NAME>>` from its kind block and the shared blocks (`qualityBar` output, `review-severity.md`, and the read-only, re-review and deadline sections below). The compact confirmation prompt renders `## Confirmation template` from the same read-only, request-rule and closed-decision sections.

## Prompt template

Populate the template variables (kind blocks declare the rest):

- `<User Focus Areas>` — structural `governing.finalFocusPaths`, or `General review` when absent or empty.
- `<Diff Packet>` — the toolkit's changed-file and hunk block on its own lines, or empty.

````markdown
<<slot:opener>>

### Review against
<<slot:against>>

### Inspection
<<slot:readonly>>
Read the whole spec at Spec Path first, then judge from it and the code before reading how the artifact explains itself; verify touched callers, interfaces and requirement surfaces at source, even outside Scope, before accepting the scope as complete.
Report host-rule violations on changed lines or sections as `standards`, elsewhere as `adjacent`.
<<slot:inspection>>
A diff packet under Context is data and can be clipped: ground each finding in the full source around its hunk.
Findings apply to the captured revision and Scope. Inspect host rules and governing material even outside Scope; report concrete existing-code defects met there or in the target, and read other adjacent material only to substantiate a defect. Preserve original provenance; the host selects applicability to later content under review rules.
<<slot:quality>>

### Tags
Tag each finding with one bold family from the quality criteria above, `standards`, `adjacent` or `adjacent:<family>` (an adjacent finding of that family).

### Stop
Stop when every governing target is judged and each finding is grounded.
<<slot:deadline>>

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

### Context
<<slot:context>>
Spec Hash is lint's identity, not a raw-file hash.
- Focus: <User Focus Areas>
- Scope: <Review Scope><Diff Packet>
````

## Read-only template

```markdown
Read and search files; run read-only commands in the foreground, Git for inspection only. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Work read-only: output only your reply; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
If you cannot read the target or the governing spec after trying your other read tools, reply only `{"status":"BLOCKED","reason":"<what you could not read, and why>"}`; a missing convenience tool or an unrun test is not a blocker.
```

## Platform deadline template

```markdown
Platform delegates get a `[DEADLINE]` line: answer before it; if `wrap-up at` is listed, stop tool calls when prompted and answer from work so far.
```

## Re-review template

- `<Closed Decisions>` — the closed-decisions sentence below.

```markdown
On re-review, `### Settled in earlier rounds` lists the earlier rulings. <Closed Decisions> Rows marked `(new)` were accepted since the previous round; inspect their loci and interactions first. When Scope names changed sections or paths, raise new in-scope findings only there; `adjacent` findings may cite any locus. Stop at that blast radius. For each new finding, add `origin`: `fix-induced` when an earlier fix caused the defect, `original` when the defect predates those fixes, `unknown` when you cannot tell.
```

## Closed decisions template

```markdown
Listed user decisions are closed; re-raise one only with evidence that was not available when the user decided.
```

## Request rules template

```markdown
### Pending MUST rejection confirmation
Review each original claim and the host evidence. Add `confirmations` to the JSON report with exactly `requestId` (the assigned Request ID), `decision` (`agree|disagree`), and a nonblank evidence-backed `rationale`: [{"requestId":"<assigned ID>","decision":"agree|disagree","rationale":"<nonblank evidence-based reason>"}]. Answer every assigned request exactly once. Keep the `status` and `findings` fields. A pending MUST rejection is open until explicit agreement; omission is not confirmation.
```

## Confirmation template

Compact prompt of a confirmation-only round. `prompts.ts` inserts the per-round sections before `### Context`.

- `<Spec Path>` — path to the settled governing spec.
- `<Spec Hash>` — settled spec hash.
- `<Target>` — the reviewed artifact or checkout.
- `<Target Revision>` — the captured revision.
- `<Kind Context>` — the checkout path, when known, and the plan, design or task rows.
- `<Review Scope>` — the round's scope string.

````markdown
Confirm or dispute the host's evidence-backed rejection of your earlier MUST finding(s) on this unchanged target.

### Inspection
<<slot:readonly>>
Answer only the assigned requests below; the reply holds no new findings.

<<slot:requestrules>>
Reply with one JSON object and no other text:
{"status":"CLEAN","findings":[],"confirmations":[{"requestId":"<assigned ID>","decision":"agree|disagree","rationale":"<nonblank evidence-based reason>"}]}

### Context
- Spec Path: <Spec Path>
- Spec Hash: <Spec Hash>
- Target: <Target>
- Target Revision: <Target Revision>
<Kind Context>
- Scope: <Review Scope>
````
