# Walkthrough template

Toolkit report tools render this reviewer-first debrief. See [review rules](../review-rules.md) for findings and resolution records.

```markdown
# <task title>

## At a Glance

- **What:** <plan At a Glance What>
- **Delivery:** <branch> · <12-character commit> | not delivered[ (<integrated>/<total> tasks integrated)]
- **Artifacts:** [spec](<relative href>) · [plan](<relative href>)[ · [design](<relative href>)]
- **Summary:** <satisfied>/<total> criteria satisfied · <n> files changed · <n> open findings · <n> deferred follow-ups

<details>
<summary>Detailed counts</summary>

- **Counts:** <satisfied>/<total> criteria (verified <n>[ · inspected <n>] · manual <n> · waived <n> · missing <n>); <n> files (<n> new · <n> modified · <n> deleted); <n> recorded edits; <n> unplanned paths; <n> open escalations; <n> deferred rulings; <n> deferred escalations; <n> findings (<n> open)

</details>

## Review Focus

- <Risk; one-line pointers to items needing human attention; authored focus bullets cite evidence.>

## Visuals

See [plan visuals](<relative href>#at-a-glance).

## Behaviour Changes

### T<n> — <task title>

- <Task Map outcome> ([plan task](<relative href>#<task heading slug>))

<details>
<summary>Changed files (<n>)</summary>

- `<relative-path>` · <created | modified | deleted>
- `<relative-path>` · <created | modified | deleted>

</details>

### Unplanned changes

- <observable behavior, or None.>

<details>
<summary>Changed files (<n>)</summary>

- `<relative-path>` · <created | modified | deleted>

</details>

## Verification

- **Status:** <complete | exceptions recorded>

### Inspected

- <SC> · Orchestrator ruling: <rationale>

### Manual

- <SC> · <reason>

### Waived

- <SC> · <reason>

### Missing

- <SC> · <reason>

## Runtime Proof

- **Outcome:** <outcome> (cycle <n>)
- **Reason:** <reason>
- **Re-check open:**
  - cycle <n> at `<head>`: <reason>

<details>
<summary>Run metadata</summary>

- **HEAD:** `<full HEAD>`[ plus uncommitted changes]
- **Spec:** `<spec path>` · <12-character hash>
- **Report:** [<report>](<relative href>)
- **Reports:**
  - [<report>](<relative href>)
- **Cycles:**
  - cycle <n>: <span> · verifiers returned <v> · briefs rendered <b>

</details>

- **Grades:** <grade> <n> · <grade> <n>

<details>
<summary>Claims (<n>)</summary>

| ID | REQ | Claim | Grade | Detail | Cycle | Evidence | Source |
| --- | --- | --- | --- | --- | --- | --- | --- |
| <ID> | <REQ> | <claim> | <grade> | <action → observed, reason or issue> | <n> | ![<name>](<relative href>) | `<citation>` |

</details>

- **Limits:**
  - cycle <n>: <limit>
- **Concerns:**
  - <ID> (cycle <n>): <questions>. Evidence: <evidence>. Alternative: <alternative>. Disposition: <ruling — rationale | none>
- **Warnings:**
  - <warning>
- **Later no-op records:**
  - cycle <n>: <reason>
- Fix `<commit>`: <reason> — re-checked in cycle <n>
- Fix `<commit>`: <reason> — unaffected: <rationale>
- Fix `<commit>`: <reason> — unaddressed

<details>
<summary>Artifacts (<n>)</summary>

- [<artifact>](<relative href>)

</details>

## Deviations & Follow-ups

- Follow-up: <open escalation or follow-up>

<details>
<summary>Deviations (<n>)</summary>

- Deviation: <recorded plan edit and diff reference>

</details>

## Review Findings & Resolutions

<n> findings across <n> rounds (<n> open)

- <coverage status, if applicable>

<details>
<summary>Findings table (<n>)</summary>

| Review | ID | Round | Severity | Source | Status | Ruling |
| --- | --- | --- | --- | --- | --- | --- |
| <review ID> | R1-F001 | 1 | MUST | <model/effort> | Accepted | <first ruling line> |

- Round <n> (<review ID>): <n> findings — [findings](<relative path>)

</details>

## Appendix

<details>

<summary>Audit records</summary>

### Provenance

- Spec: [<path>](<relative href>) · sha256:<12-character hash>
- Plan: [<path>](<relative href>) · sha256:<12-character hash>
- Design: [<path>](<relative href>) · sha256:<12-character hash> (when bound)
- Integration: <source branch and ref>

### Verified Evidence

| SC    | Evidence                     |
| ----- | ---------------------------- |
| SC<n> | <eligible recorded evidence> |

### User-Attributed Records

- <record with verbatim quote, or None.>

</details>
```

## Field notes

The renderer owns layout, ordering and folding. These author inputs reach the walkthrough:

- At a Glance: the plan's `What` states the delivered behaviour in one line; the walkthrough repeats it.
- Risk: the plan's Risk line opens Review Focus; state the risk in one line.
- Task Map: each task's outcome cell becomes the one visible line under its `### T<n> — <task title>` heading; write it as observable behaviour.
- `focus` bullets: each `{text, evidence}` bullet appears under Review Focus; cite evidence on every bullet.
- `focus.visual`: Markdown that replaces the linked plan or design visuals. Use it when a linked visual is stale or misleading against the delivered state. Distinguish proposed diagrams from observed delivery, cite actual before/after evidence without inventing a baseline, and keep a one-line text summary with each diagram.
- Inspected criteria: the `inspection:SC<n>` ruling rationale shows as the orchestrator ruling; write it so a reader can judge the criterion from it.
