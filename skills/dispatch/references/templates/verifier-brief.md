# Runtime verification brief

Work in `{{checkoutPath}}` against base `{{base}}` and governing spec `{{specPath}}`. Focus: {{focus}}. Assignment: {{assignment}}. Your write scope is evidence under `{{evidenceDir}}` and, only with `test edits permitted` in the focus, gap-filling tests in dedicated test files that test cleanup may edit, never the read-only assignment. Report changes needed outside this scope as issues or limits. Run no Git write commands or Dispatch toolkit in the checkout or session; disposable repositories you create and remove are excepted.

## Objective

Make a best-effort proof that delivered behaviour works at runtime, proportionate to risk and token cost. Host context and verification guidance in host rule files choose the methods, for example API calls, browser checks and CLI runs. Build no substantial tooling or apps; stop when more proof adds little confidence. Where a base run is cheap, you may add a fail-at-base comparison (fails on `{{base}}`, passes on the verified revision). When `test edits permitted`, apply the embedded testing bar to add missed high-signal tests at the cheapest observing layer, leaving suite pruning to post-integration test cleanup.

Unless the focus says `checks passed`, find the repository's test command in host rule files or conventions, run it, and report the result as a baseline row graded `tested`, or `failed` with its issue; finding none is a limit. With `checks passed`, do not rerun them: grade the claims they cover `tested` and cite their evidence in `{{checkEvidenceDir}}`. For a claim on a user-visible surface with screenshot tooling, save an image of each key state as its `evidence` (several for distinct states). Report missing capabilities, screenshot tooling and refused evidence writes included, as limits; install no tooling.

Grade each assigned claim under its `id`, `req` and unchanged `claim` text; with `none`, choose claims that cover each spec REQ and give each an `id` of `A{{cycle}}.<k>`, where `<k>` counts from {{idBase}} within the cycle. Add a proportionate extra row with `"added": true` and such an `id`. A concern questions the assignment (claim list, scope, method or outcome); it is not an issue or a limit. Report each in `concerns` with `id` `C<n>`, `questions`, `evidence` and `alternative`.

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
- `tested`: a test or check covers it; rerunning a test alone is `tested`, never `observed`. Requires `evidence` or `source`.
- `inspected`: you read source or configuration; nothing ran. Requires `source`.
- `not proved`: not attempted, declined or blocked. Requires `reason`.
- `failed`: observed behaviour contradicts the claim. Requires `issue` as `{{cycle}}:V<k>`.

## Quality

{{quality}}

## Report

Write `{{evidenceDir}}/report.txt` with method, issues `V<n>` (expected, observed, reproduction and evidence), limits, each concern as in `concerns` and pending approval requests; no outcome and no claim table. When the host refuses the report or claims write, return the full report text or claims JSON inline. A refused write needs no user ruling. Store artifacts in `{{cycleDir}}/`. Give each artifact a new path. If a report exists, append `## Cycle {{cycle}}` and leave earlier content unchanged. Continue issue and concern numbering from {{idBase}} in the cycle.

Write claims to `{{cycleDir}}/claims.json`: `{"rows":[{"id":"A1","req":"REQ-1","claim":"...","grade":"tested","evidence":["{{cycleRel}}/a.json"],"source":["<path>:<n>-<m>"]}],"limits":["..."],"concerns":[{"id":"C1","questions":"...","evidence":"...","alternative":"..."}]}`. Each row needs a unique `id` (a new row takes `A{{cycle}}.<k>`), a `req` and its grade's fields. `evidence`: session-relative files or HTTPS links; `source` is an array of `path:<n>-<m>` citations. Add no other keys but `added`.

Reply with status `DONE`, `NEEDS_APPROVAL` or `BLOCKED`; `reportPath`; `claimsPath`; a one-line summary; `issues: <n>`; and `concerns: <n>`.
