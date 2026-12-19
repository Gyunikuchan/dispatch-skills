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

- **Merge risk:** <low | med | high>[ — <plan Risk reason>]
  - <merge-readiness signal> — see <section>
- <authored focus bullet> — Evidence: <relative href>

## Visuals

See [plan visuals](<relative href>#at-a-glance).

## Behaviour Changes

| Task | Outcome | Files |
| --- | --- | --- |
| [T<n> — <task title>](<relative href>#<task heading slug>) | <Task Map outcome> | <n> |

<details>
<summary>Changed files (<n>)</summary>

- **T<n> — <task title>**
  - `<relative-path>` · <created | modified | deleted>
- **Unplanned changes**
  - `<relative-path>` · <created | modified | deleted>

</details>

## Verification & Runtime Proof

- **Status:** <complete | exceptions recorded>
- **Test cleanup:** deleted <n> · merged <n> tests
- **Inspected (<n>):**
  - <SC> · Orchestrator ruling: <rationale>
- **Manual (<n>):**
  - <SC> · User evidence: <evidence>; quote: <quote>
- **Waived (<n>):**
  - <SC> · Reason: <reason>; quote: <quote>
- **Missing (<n>):**
  - <SC> · <reason>
- **Outcome:** <outcome> (cycle <n>)
- **Reason:** <reason>
- **How it was tested:**
  - Checks run (<n>): `<command>`
  - Waived by the user, not passing (<n>): `<command>`
  - Orchestrator inspection, no command run (<n>): `<SC>`
  - Declared but not run (<n>): `<command>`
  - Test seams: <entry point>
  - Runtime claims (<n>): <grade> <n> · not proved <n> · failed <n>
  - Coverage limits: <n> recorded, see Limits & warnings | none
- **Failed claims:**
  - <ID> (<REQ>): <claim> — <issue>
- **Re-check open:**
  - cycle <n> at `<head>`: <reason>
- **Unresolved concerns:**
  - <ID> (cycle <n>): <questions>. Evidence: <evidence>. Alternative: <alternative>. Disposition: none

<details open>
<summary>Claims (<n>)</summary>

| ID | REQ | Claim | Grade | Detail | Cycle | Evidence | Source |
| --- | --- | --- | --- | --- | --- | --- | --- |
| <ID> | <REQ> | <claim> | <grade> | <action → observed, reason or issue> | <n> | [<name>](<relative href>) | `<citation>` |

</details>

<details>
<summary>Evidence screenshots (<n>)</summary>

- <ID>: ![<name>](<relative href>)

</details>

<details>
<summary>Limits & warnings</summary>

- Limit, cycle <n>: <limit>
- Warning: <warning>

</details>

<details>
<summary>Concerns</summary>

- <resolved concern with its disposition>

</details>

<details>
<summary>Fixes & no-ops</summary>

- Fix `<commit>`: <reason> — unaddressed | re-checked in cycle <n> | unaffected: <rationale>
- No-op, cycle <n>: <reason>

</details>

<details>
<summary>Run metadata</summary>

- **HEAD:** `<full HEAD>`[ plus uncommitted changes]
- **Spec:** `<spec path>` · <12-character hash>
- **Report:** [<report>](<relative href>)
- **Reports:**
  - [<report>](<relative href>)
- **Cycles:**
  - cycle <n>: <span> · reports returned <v> · briefs rendered <b>

</details>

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

- **Round <n>**[ (`<review>`), multi-review only]: <n> findings (<severity counts> · <ruling counts>) — [full findings](<relative path>)
  <details open>[ `<details>` once every finding has a ruling]
  <summary>Round <n> details (<n>)</summary>

  | ID | Severity | Source | Status | Ruling |
  | --- | --- | --- | --- | --- |
  | R1-F001 | MUST | <model/effort> | Accepted | <first ruling line> |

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
- Risk: the plan's Risk line gives the Merge risk tier and, after its em dash, the reason; the renderer adds the merge-readiness signals. State the risk in one line.
- Task Map: each task's outcome cell fills the Outcome column of the task table; write it as observable behaviour.
- `focus` bullets: each `{text, evidence}` bullet appears under Review Focus; cite evidence on every bullet.
- `focus.visual`: Markdown that replaces the linked plan or design visuals. Use it when a linked visual is stale or misleading against the delivered state. Distinguish proposed diagrams from observed delivery, cite actual before/after evidence without inventing a baseline, and keep a one-line text summary with each diagram.
- Verification & Runtime Proof: derived from criterion statuses, plan checks and the proof record, with no authored input; without a proof record it shows `Runtime proof: Not recorded.` The open part lists failed claims, open re-checks and unresolved concerns; `Claims` opens only when a claim failed; screenshots sit under `Evidence screenshots`; `Fixes & no-ops` folds every late fix, unaddressed first. Review Focus names unproved claims and unaddressed fixes.
- Inspected criteria: the `inspection:SC<n>` ruling rationale shows as the orchestrator ruling; write it so a reader can judge the criterion from it.
