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

- Layout: follow the skeleton's section order and [authoring rules](quality-bar.md#spec). Keep one visible Summary line and one Counts line under Detailed counts. Omit `What` when the plan states none. `Delivery` reads `<branch> · <12-character commit>` when delivered, `not delivered (<integrated>/<total> tasks integrated)` when tasks are integrated only, else `not delivered`.
- Review Focus: after Risk, list open escalations, deferred rulings and escalations, open findings, manual/waived/missing criteria, one orchestrator-inspection line per inspected criterion, review fixes marked verified but not re-reviewed or not verified, unplanned paths, rejected MUST/SHOULD findings, downgraded findings, and intent-class edits as one-line pointers to their owning sections. Keep authored `focus` bullets with evidence links. When no derived item applies (inspection lines excepted), state on the Risk line that delivery matched the plan and all criteria are verified, or satisfied when any is inspected.
- Visuals: render a recorded `focus.visual` replacement; otherwise link plan At a Glance visuals, or parent design visuals when the plan has none. Omit the section when neither has a visual. Task/section-local views are not collected. Check linked visuals against delivered state and replace stale or misleading views through `focus.visual`. Distinguish proposed diagrams from observed delivery; cite actual before/after evidence when useful without inventing a baseline. Keep one-line text summaries with diagrams.
- Behaviour Changes: give each task its `### T<n> — <task title>` heading and one visible Task Map outcome linked to its plan task, followed by a `Changed files (<n>)` `<details>` block with compact `path · action` lines. Do not add per-file headings or repeat task titles. Put unplanned paths under Unplanned changes; omit empty entries.
- Verification: show one status line. Keep Inspected (an orchestrator inspection ruling), Manual, Waived and Missing criteria visible outside `<details>`; omit empty subsections and the `inspected` count at 0. Keep verified evidence in the Appendix.
- Runtime Proof: show the latest non-`no-op` integration verification record (else the latest record). Outcome, Reason and Re-check open stay visible; `Run metadata` folds HEAD, Spec, Report, Reports and Cycles. Grades counts rows per grade in the order `failed`, `not proved`, `inspected`, `tested`, `observed` and omits zero counts; the Claims block holds the claim table in stored order, open when a row is `failed` or embeds an image, else closed; embed image evidence and link other evidence. Cycles lists each cycle of the view with its wall clock (`12m 4s`, `no verifier launched`, `start not recorded` or `pending`); omit it when none.
- Runtime Proof lines: write `- **Limits:** none` for no limits; omit empty Concerns, Warnings, Later no-op and Fix lines, and the Artifacts block when it holds none; Fix lines list fix commits after the first proof, each in one state form: `re-checked`, `unaffected` with its recorded reason or `unaddressed`; keep only the true form per commit. `No claim rows recorded.` replaces a rowless table; `Not recorded.` replaces the section when no integration record exists. Records of another tree (`target: other`) give the section in `<session>/verification-summary.md` with the metadata unfolded, not here.
- Deviations & Follow-ups: show open escalations, deferred rulings and deferred escalations first. Collapse recorded edits with diff references, unplanned paths, and review fixes with their status under Deviations when present. Use `None.` when both lists are empty.
- Review Findings & Resolutions: show the summary and coverage outside details. Collapse rows and round links under Findings table when rows exist. With no rows, keep round links or the no-review message visible.
- Appendix: keep verified evidence, user-attributed records and quotes, and provenance with linked spec, plan and bound design paths, 12-character hashes, and integration source/ref.
