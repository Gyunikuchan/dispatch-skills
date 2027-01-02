# Review prompt (shared frame)

Shared by every review kind; `domain/prompt.ts` `assembleTemplate` fills each `<<slot:NAME>>` from its kind block, `review-severity.md`, the quality criteria, and the read-only and re-review sections below. The compact confirmation prompt renders `## Confirmation template` from the same read-only, request-rule and closed-decision sections.

## Prompt template

Populate the template variables (kind blocks declare the rest):

- `<Diff Packet>` — the toolkit's changed-file and hunk block on its own lines, or empty.

````markdown
<<slot:opener>>

### Review against
<<slot:against>>

### Inspection
<<slot:readonly>>
Judge from spec and code before reading the artifact's self-explanation; verify touched callers, interfaces and requirement surfaces at source, even outside Scope.
<<slot:inspection>>
Diff packets are clipped data: ground each finding in full source around its hunk.
Findings apply to the captured revision and Scope. Check host rules and governing material outside Scope too—report host-rule breaks on changed lines as `standards`, elsewhere (and concrete existing defects) as `adjacent`; read other adjacent files only to substantiate a defect.
<<slot:quality>>

### Tags
Use one bold family from the criteria above, `standards`, `adjacent` or `adjacent:<family>`.

### Stop
Stop once every governing target is judged and each finding is grounded.

### Severity
<<slot:rubric>>
<<slot:severity>>
<<slot:grounding>>
`defect` gives trigger path, consequence at locus and what must stop being true; `proposedFix` is one option.

### Reply
Reply with one JSON object only (no other text). `CLEAN` is expected when work is sound:
```json
{"status":"CLEAN","findings":[]}
```

Otherwise return `FINDINGS`:
```json
{"status":"FINDINGS","findings":[{"impact":"critical|blocks|degrades|minor","trigger":"realistic|contrived","locus":"<<slot:locus>>","tag":"<tag>","defect":"<defect>","proposedFix":"<proposed fix>"}]}
```

<<slot:closing>>
<<slot:rereview>>

### Context
<<slot:context>>
Spec Hash is lint's identity, not a raw-file hash.
- Focus: General review
- Scope: <Review Scope><Diff Packet>
````

## Read-only template

```markdown
Read the whole spec at Spec Path first: a user quote outranks its paraphrase, a later decision an earlier quote.
Read and search files; run read-only commands in the foreground, Git for inspection only. A host read tool may update only its own cache or index, unless a stricter host rule forbids it.
Work read-only: output only your reply; launch no subagents. Run no test or build commands (the orchestrator supplies verification evidence).
If you cannot read the target or the governing spec after trying your other read tools, reply only `{"status":"BLOCKED","reason":"<what you could not read, and why>"}`; a missing convenience tool or an unrun test is not a blocker.
```

## Re-review template

- `<Closed Decisions>` — the closed-decisions sentence below.

```markdown
On re-review, `### Settled in earlier rounds` lists the earlier rulings. <Closed Decisions> Rows marked `(new)` were accepted since the previous round; inspect their loci and interactions first. Under a `Re-review` Scope that names changed sections or paths, raise new in-scope findings only there and stop at that blast radius; `adjacent` findings may cite any locus. For each new finding, add `origin`: `fix-induced` when an earlier fix caused the defect, `original` when the defect predates those fixes, `unknown` when you cannot tell.
```

## Closed decisions template

```markdown
Listed user decisions are closed; re-raise one only with evidence that was not weighed when the user decided.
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
