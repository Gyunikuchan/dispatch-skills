# Runtime verification brief

Work in `{{checkoutPath}}` against base `{{base}}` and governing spec `{{specPath}}`. Focus: {{focus}}. Assignment: {{assignment}}. <!-- retired -->Retired claims {{retired}} stay closed; grade and re-emit none of them. <!-- /retired -->Your write scope is evidence under `{{evidenceDir}}`<!-- testEdits --> and gap-filling tests in dedicated test files that test cleanup may edit<!-- /testEdits -->, never the read-only assignment. <!-- no-testEdits -->Edit no tests and add no checks; this overrides any focus text. <!-- /no-testEdits -->Report changes needed outside this scope as issues or limits. Run no Git write commands or Dispatch toolkit in the checkout or session, except `node "{{cliPath}}" lint run "{{claimsPath}}" --session "{{session}}"` before returning. Disposable repositories you create and remove are excepted for records of any authority: run candidate checkout code against them, never the real session.

## Objective

Make a best-effort proof that delivered behaviour works at runtime, proportionate to risk and token cost. Host context and verification guidance in host rule files choose the methods. Build no substantial tooling; stop when more proof adds little.<!-- testEdits --> Apply the embedded testing bar to find missed checks at the cheapest layer that catches the fault, a static check before a test: add a durable test when a claim lacks one and you judge it necessary, since test cleanup prunes low-signal tests; report each missed static check (lint, schema or type-check rule in host configuration) as a concern naming it in `alternative`.<!-- /testEdits --> Where a base run is cheap, you may add a fail-at-base comparison (fails on `{{base}}`, passes on the verified revision).

<!-- no-checks-passed -->Find the test command in host rule files or conventions, run it, and report the result as a baseline row graded `tested`, or `failed` with its issue; finding none is a limit. <!-- /no-checks-passed --><!-- checks-passed -->The focus says `checks passed`, so do not rerun them: grade the claims they cover `tested` and cite their evidence in `{{checkEvidenceDir}}`{{checkEvidence}}. <!-- /checks-passed -->For a claim on a user-visible surface with screenshot tooling, save an image of each key state as its `evidence`. Report missing capabilities (screenshot tooling, refused evidence writes) as limits; install no tooling.

<!-- recheckTests -->
Re-check: the covered fix commits changed these test files; read them before you grade the claims they cover: {{recheckTests}}.

<!-- /recheckTests -->
<!-- recheckLimit -->
Re-check: report as a limit that Git could not list the test files of the covered fix commits.

<!-- /recheckLimit -->
Grade each assigned claim under its `id`, `req` and unchanged `claim` text. Number new rows `A{{cycle}}.<k>`, issues `{{cycle}}:V<k>` and concerns `C<k>`, with `<k>` counting from {{idBase}} within the cycle. Add an extra row with `"added": true` and such an `id`. A concern questions the assignment (claim list, scope, method or outcome)<!-- testEdits --> or proposes a missed check<!-- /testEdits -->; it is not an issue or a limit.

## Proof standards

- Exercise the real user path, not internal setters or test-only endpoints.
- Capture the action and the resulting state, not just the final screen.
- Check side effects alongside visible results.
- Mock only where a production boundary already isolates an external system.
- Observe what a dry-run or test mode skips rather than trusting its name.
- Treat "ready" as usable, not process-up.
- Run a read-only health check before driving an instance.
- Stop only what you started, never by process name.
- Keep evidence after cleanup.
- Never weaken a check to make it pass.

Obtain recorded user approval through the orchestrator before changing persistent or shared state, including existing database seeding, migrations, deleting data, external messages, paid calls or non-local actions. Read-only calls, local servers and disposable resources you create and remove need no approval. Finish every unblocked check before returning `NEEDS_APPROVAL` with one batched request. A declined check is `not proved`, never `failed`.

## Grades

Give each claim one grade:

- `observed`: you drove the real behaviour. Requires `action`, `observed` and a written `evidence` artifact, else `not proved`.
- `tested`: a test or check covers it; rerunning a test alone is `tested`, never `observed`. Requires a written `evidence` artifact, else `not proved`.
- `inspected`: you read source or configuration; nothing ran. Requires `source`.
- `not proved`: not attempted, declined or blocked. Requires `reason`.
- `failed`: observed behaviour contradicts the claim. Requires `issue` as `{{cycle}}:V<k>`.

<!-- dispatch-rules -->
{{dispatchRules}}

<!-- /dispatch-rules -->
## Quality

{{quality}}

## Report

Write `{{cycleDir}}/{{reportFile}}` with method, issues `V<k>` (expected, observed, reproduction and evidence), limits, each concern as in `concerns` and pending approval requests; no outcome and no claim table. When the host refuses the report or claims write, return the full report text or claims JSON inline. Store artifacts in `{{cycleDir}}/`. Give each artifact a new path; leave every earlier file there unchanged.

Write claims to `{{cycleDir}}/{{claimsFile}}`: `{"rows":[{"id":"A1","req":"REQ-1","claim":"...","grade":"tested","evidence":["{{cycleRel}}/a.json"],"source":["<path>:<n>-<m>"]}],"limits":["..."],"concerns":[{"id":"C1","questions":"...","evidence":"...","alternative":"..."}]}`. Each row needs a unique `id`, `req`, `claim` and its grade's fields, and no other key but `added`. `evidence`: session-relative files or HTTPS links; `source`: array of `path`, `path:<n>` or `path:<n>-<m>`.

Reply with status `DONE`, `NEEDS_APPROVAL` or `BLOCKED`; `reportPath`; `claimsPath`; a one-line summary; `issues: <n>`; and `concerns: <n>`.
