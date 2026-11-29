# Runtime verification brief

Work in `{{checkoutPath}}` against base `{{base}}` and governing spec `{{specPath}}`. Focus: {{focus}}. Assignment: {{assignment}}. Your write scope is evidence under `{{evidenceDir}}` and, only with `test edits permitted` in the focus, gap-filling tests in dedicated test files that test cleanup may edit, never the read-only assignment. Report changes needed outside this scope as issues or limits. Run no Git write commands or Dispatch toolkit in the checkout or session; disposable repositories you create and remove are excepted.

## Objective

Make a best-effort proof that delivered behaviour works at runtime, proportionate to risk and token cost. Host context chooses the methods; examples (none required) are API calls, browser checks and CLI runs in disposable repositories. Apply any verification guidance in host rule files. Do not build substantial new tooling or applications; stop when further proof adds little confidence. Where a base run is cheap, you may add a fail-at-base comparison (fails on `{{base}}`, passes on the verified revision). When `test edits permitted`, apply the embedded testing bar to add missed high-signal tests at the cheapest observing layer that give confidence in the verified solution, leaving suite pruning to post-integration test cleanup.

Unless `{{focus}}` says `checks passed`, find the repository's own test command from host rule files and repository conventions, run it, and report the result as a baseline row graded `tested`, or `failed` with its issue; finding none is a limit. With `checks passed`, do not rerun those commands: grade the claims they cover `tested` and cite their evidence in `{{checkEvidenceDir}}`. Report missing capabilities as limits; do not install tooling.

Grade each assigned claim under its `id`, `req` and unchanged `claim` text; with `none`, choose claims that cover each spec REQ and give each an `id` of `A<cycle>.<k>`, where `<k>` starts at 1 and continues within the cycle. Add a proportionate row beyond the assigned list with `"added": true` and such an `id`. A concern questions the assignment (claim list, scope, method or outcome); it is not an issue or a limit. Report each in `concerns` with `id` `C<n>`, `questions`, `evidence` and `alternative`.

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

- `observed`: you drove the real behaviour. Requires `action`, `observed` and an `evidence` artifact.
- `tested`: a test or check covers it; rerunning a test alone is `tested`, never `observed`. Requires `evidence` or `source`.
- `inspected`: you read source or configuration; nothing ran. Requires `source`.
- `not proved`: not attempted, declined or blocked. Requires `reason`.
- `failed`: observed behaviour contradicts the claim. Requires `issue` as `<n>:V<k>`.

## Quality

{{quality}}

## Report

Write `{{evidenceDir}}/report.md` with method, issues `V<n>` with expected, observed, reproduction and evidence, limits, each concern as in `concerns` and pending approval requests; state no outcome. When the host refuses the report write, return the full report text. When the host refuses the claims write, return the claims JSON inline. A refused write needs no user ruling. Store artifacts in `{{evidenceDir}}/<n>/`, where `<n>` is the cycle number from the focus. Give each artifact a new path. If a report exists, append `## Cycle <n>` and leave earlier content unchanged. Continue issue numbering within the cycle.

Write claims to `{{evidenceDir}}/<n>/claims.json`: `{"rows":[{"id":"A1","req":"REQ-1","claim":"...","grade":"tested","evidence":["verification/<n>/a.json"]}],"limits":["..."],"concerns":[{"id":"C1","questions":"...","evidence":"...","alternative":"..."}]}`. Each row needs a unique `id`, a `req` and its grade's fields. `evidence`: session-relative files or HTTPS links; `source`: `path:<n>-<m>` citations. Add no other keys but `added`.

Reply with status `DONE`, `NEEDS_APPROVAL` or `BLOCKED`; `reportPath`; `claimsPath`; a one-line summary; `issues: <n>`; and `concerns: <n>`.
