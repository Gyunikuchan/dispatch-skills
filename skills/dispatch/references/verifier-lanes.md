# Verifier lanes

Load this procedure only when [verify](verbs/verify.md) step 3 finds two or more independent lanes. One verifier is the default. Fan out only when `focus` says `checks passed` and the expected saving exceeds the orientation cost of the extra verifiers. Without `checks passed`, write no `lanes` entry and render one brief. The verifier launches no subagent; the orchestrator launches every lane verifier.

## Build lanes

Add `lanes` to the cycle's `assignment.json` beside `claims` and `uncovered`. Each entry holds `claims` (assigned claim IDs), `resources` and, optionally, `testEdits`:

```json
"lanes": [
  { "claims": ["A1", "A2"], "resources": ["db", "port 5432"], "testEdits": true },
  { "claims": ["A3"], "resources": [] },
  { "claims": ["A4"], "resources": "unknown" }
]
```

- Put each claim in one lane. Put claims that bind or change the same mutable resource in one lane: they run in sequence there.
- Name as a resource each local server, port, account, database, file and checkout path that a claim builds, writes, binds or changes. Lane verifiers share one checkout, so a build output or a server in it is a resource.
- `resources` is a list of names, `[]` when the lane uses no mutable resource, or `unknown` when the resources of a claim are not known. An `unknown` lane owns every resource while it runs, so it runs alone. A missing `resources` reads as `unknown`.
- `testEdits: true` marks the one lane per wave that may add tests; a missed static check goes in a concern. A missing `testEdits` reads as false. The `brief verifier` call value is a ceiling and defaults to `false`: a lane adds tests only when the call and the lane both set `true`. `focus` text grants no such scope.
- Name one resource in one lane only. Name a shared resource by one spelling; the tool does not detect two names for one resource.

## Render and launch

Render [brief verifier](toolkit.md#brief-verifier) once with the usual values and `assignmentPath`. With two or more lanes and an effective `write-concurrency` above 1, the result adds `lanes` (per lane: `lane`, `briefPath`, `bytes`, `evidenceDir`) and `waves` (lists of lane numbers); `briefPath` and `bytes` name lane 1. Each lane brief holds its focus, lane directory and ID base. With an effective `write-concurrency` of 1, the result renders one brief, adds no `lanes` or `waves`, and returns the limit-1 warning listed below.

- **Refusal:** `lanes <a> and <b> both name resource <name>` refuses with `invalid-input` and writes nothing. Put the claims that use the resource in one lane, then render again.
- **Warnings:** `claim <id> is in no lane`, `claim <id> is in lanes <a>, <b>`, `lane <n> names no assigned claim`, `assignment lanes cannot be parsed: <problem>; one brief rendered`, and `write-concurrency is 1; lanes ignored; one brief rendered`. Correct the assignment or `write-concurrency` and render again. A warning never stops the render.
- Launch one wave and await every verifier in it before the next wave. A wave holds at most `write-concurrency` lanes (default 5), at most one `testEdits` lane, and an `unknown` lane alone.
- A continuation counts as a launch: continue a lane verifier only when the wave rules allow it beside the verifiers that run; else wait until they return.
- Each lane owns its lane directory `<session>/verification/<cycle>/lane-<n>/` with `report.txt`, `claims.json` and artifacts. No lane writes in another lane directory.
- A render again renders every lane. Launch only the lanes you relaunch; `briefs rendered` counts every rendered brief.

## Run the cycle

- Each lane verifier stops a claim that touches a resource its lane does not list, grades it `not proved` and reports a concern. An `unknown` lane names each mutable resource that a claim binds or changes in a concern. Rule each such concern; place the claim in a lane that lists the resource for the next cycle.
- Make no fix or commit while a lane verifier of the cycle runs; the lanes share one checkout and one record `head`. Rule and fix issues after every launched lane returns, then continue each lane verifier whose claims a fix touches.
- Handle a lane's `NEEDS_APPROVAL` under verify step 4, and continue that lane's verifier. A continued verifier keeps its lane directory and writes its continuation files there as [verify](verbs/verify.md) step 3 says; a render of a reopened cycle names them in the lane brief.
- A lane counts as not returned when its verifier ends without a claims file (failed, stopped or `BLOCKED`). The wave gate and the fix gate wait until every launched lane has returned or ended.

## Record

Append one `integrate` verification record for the cycle:

- `claims`: each claims file of a returned lane that no earlier record names, earliest first. A later file of one lane replaces its rows by ID; two lanes never repeat an ID, or the append refuses.
- `report`: the notes of the lowest-numbered returned lane. `artifacts`: the other notes files of returned lanes.
- The append grades `not proved` each claim assigned to a lane launched without a claims file, even when a carried row holds it. With no returned lane, name an empty corrections file `{}` as `corrections` and `report`.
