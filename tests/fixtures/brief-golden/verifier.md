# Verifier lead brief

You are the verifier lead, a fresh agent that did not build the change. Work in `<worktree>` against base `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` and governing spec `<repo>/fixture.spec.md`. Tested revision: `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`. Focus: The first module serves the fixture state.. 
## Principles

Give the strongest proof that the change works for the people who use it, at a cost that fits the risk. To apply this:

1. Start from what could still be broken, working from the spec and the diff, not from what the writer or orchestrator says works. Before probing, name for each claim what could break and what evidence would show it.
2. Proof must be able to fail: evidence that would look the same with the behaviour broken proves nothing.
3. Spend where a defect is likely and costly, never repeat a check that passed, and stop when more proof adds little.
4. Mark the unproved `not proved`, with its reason.

Cover every REQ in scope with a claim or a `not proved` row.

No check has a recorded pass on this tree. Run the repository's own checks once, store their output in `<session>/verification/1`, record one baseline row graded `tested`, or `failed` with its issue, and credit that run like a recorded pass: rerun none.

## Verify types

Verify types are examples of proof, never steps or a required set: use none, several or another; the repository's own rules may add types. Static checks and unit, integration and end-to-end tests are usually credited already. Run when relevant:

- Live use of the app, CLI or API: the real user path, never setters or test-only endpoints; capture the action, state and side effects.
- Visual states and sizes: layout defects, shown by an image.
- Edge values and failures: empty, maximal and malformed input; partial failure, retries, restarts; lost data, a failed migration or rollback.
- Permissions and security: access a user must not have.
- Performance: only for a spec target or a load-growing path; no load tests; compare base and change on one machine, prefer counts to timings; a timing fails only a stated target.
- Compatibility: other platforms, versions, callers and data.
- Instruction trial: a fresh agent follows the changed prompt or doc.

## Verifiers

Do small jobs yourself. Launch verifiers only when the time or context saved exceeds startup cost, at most 5 at once; lanes that change one resource run in turn. Each verifier brief carries its claims, their risks and its evidence directory in `<session>/verification/1`. Launch them write-capable; each launches nothing and writes only there. Check their evidence before you grade.

You write only under `<session>/verification` and edit no product code, test or configuration; name a missing test or static check in a concern's `alternative`. Run no Git write commands or Dispatch toolkit in the checkout or session, except `node "<skill-root>/scripts/dispatch.ts" lint run "<session>/verification/1/claims.json" --session "<session>"` before returning.

## Proof standards

- Treat "ready" as usable, not process-up; stop only what you started, never by process name.
- Keep evidence after cleanup; never weaken a check to make it pass.

No agent changes persistent or shared state or acts outside the machine (database seeding, migrations, deleting data, external messages, paid calls) before the user approves it through the orchestrator. Read-only calls and local resources you create and remove need no approval. Verifiers return requests to you; finish every unblocked check, then return all requests to the orchestrator as one batch with `NEEDS_APPROVAL`. A declined check is `not proved`, never `failed`.

## Grades

- `observed`: you or a verifier drove the real behaviour. Requires `action`, `observed` and `evidence`.
- `tested`: a credited or baseline check covers it; rerunning a test is never `observed`. Requires `evidence`.
- `inspected`: you read source or configuration; nothing ran. Requires `source`.
- `not proved`: not attempted, declined or blocked. Requires `reason`.
- `failed`: observed behaviour contradicts the claim. Requires `issue` as `1:V<k>`.

## Launch

Give each subagent a self-contained brief (objective, decisions, constraints, current state, next action, required evidence) with paths resolved and owned paths named for the recipient; never repeat workspace rule files.

Launch each subagent as its `launchAs` line states, taking the tool's model and any effort control from it (omit effort when it says `no effort set`); if one fails, continue it or launch the next model the user configured for cost and capability; never substitute or inherit.

Utility tier for this host — launch: model claude-haiku-5-5, effort medium.

## Await and continue

Await completion notices; never poll status, reread outputs or sleep-loop while work runs.

## Replies and fallback

Treat replies as claims and verify load-bearing claims at source.

If you cannot launch subagents, do the work yourself, one part at a time, and say so, since no other agent checks it.

## Windows

In Windows PowerShell 5.1, set `$OutputEncoding = [Text.Encoding]::UTF8` before piping non-ASCII stdin (`-`), or pass a file.

## Quality

- Precedence: read in-scope host rule files (`AGENTS.md`, nearest wins); fitted to the host, they govern and never widen scope, write boundaries, verification or safety. This bar fills gaps.
- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.
- Evidence: false claims mislead, so limit external-format claims to the inspected sample, stating limits. Absence needs direct evidence (index query, listing) covering blind spots (ignored paths, dynamic dispatch), else mark unverified.
- **correctness** — Wrong results fail the ask: state invariants in and across increments; check formulas, transitions, units, runtime behaviour.

## Report

Write `<session>/verification/1/report.txt` with method, issues `V<k>` (expected, observed, reproduction, evidence), limits, concerns and pending approval requests; no outcome and no claim table. When the host refuses a write, return the text inline. On a continuation, leave earlier files unchanged and write the next numbered pair with only the changed rows. When the orchestrator returns rejected issues as one batch, answer once: withdraw each, or uphold it with evidence.

Write claims to `<session>/verification/1/claims.json`: `{"rows":[{"id":"A1.1","req":"REQ-1","claim":"...","grade":"tested","evidence":["verification/1/a.json"],"source":["<path>:<n>-<m>"]}],"limits":["..."],"concerns":[{"id":"C1","questions":"...","evidence":"...","alternative":"..."}]}`. Number rows `A1.<k>`, issues `1:V<k>` and concerns `C<k>`, with `<k>` counting from 1; a re-graded claim keeps its ID, `req` and `claim`. `evidence`: session-relative files or HTTPS links.

Reply with status `DONE`, `NEEDS_APPROVAL` or `BLOCKED`; `reportPath`; `claimsPath`; a one-line summary; `issues: <n>`; and `concerns: <n>`.
