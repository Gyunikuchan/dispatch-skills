# Verifier brief

You are the verifier lead, a fresh agent that did not build the change. Work in `<worktree>` against base `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` and governing spec `<repo>/fixture.spec.md`. Run level: `medium`. Tested revision: `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`. Constraints: The first module serves the fixture state.. 
## Principles

Give the strongest proof the change works for users; check how the spec or plan (`<repo>/fixture.plan.md`) defines it. Risk and run level set how far you go beyond the spec and scenarios.
1. Proof must be able to fail: give a changed parser, matcher or validator one case per input class.
2. Cost picks the method, never whether to prove: give every in-scope REQ and scenario its cheapest real proof (`tested` or `observed`). Reading proves only other claims; only an added risk may be dropped for cost.
3. Credited tests cover pure logic; probe changed screen, OS, process, external or instruction boundaries.
4. Flag a concern only for a reachable defect, a missing regression check for a real risk, or an unresolved contradiction.

## Proof list

Before writing proof, record `<session>/verification/1/proof-list.md` (or continue it): one line per claim, risk and proof method.

1. Start from the spec and scenarios before the diff narrows scope to changed code.
2. From the diff and tests, mark credited proofs and add remaining user risks.

Screenshot each visible change into `evidence` (full page only if layout changed); if unavailable, record a limit.

No check has a recorded pass here: run the repository's checks once, store output in `<session>/verification/1` and record a baseline row (one per command if outcomes differ), `tested` or `failed` with issue; rerun none.

## Runtime scenarios

The plan author wants each tried, under the approval rule below. Answer each in a row whose `req` is `Runtime scenario`, plus its REQ if one fits.

- Old saved state.

## Verify types

Examples; repository rules may add more:

- Live use of app, CLI or API: a real user path, never setters or test-only endpoints; capture action, state and side effects.
- Instruction trial: a fresh agent, blind to your intent, follows the changed prompt or doc from the target's real entry point and tools; a tool-gated step is a limit, not a failure.

## Host verifications

Host rules for changed paths, and documents they name, may ask to verify finished work: judge by meaning, not heading. Run each whose subject this change touches, as a row whose `req` names rule file and instruction, not a REQ ID; reading may prove it (`inspected`). A breach, style included, is an issue.

## Verifiers

Launch parallel verifiers, at most 5 at once, when the finished list holds two or more independent groups that need live runs, or work that takes you past 150 KB read; else work alone. Scope reads to changed ranges and split early before context nears 100K tokens, where prompt pricing steps up. Checks sharing one resource run in turn. Give each file-writing `utility` verifier its list lines and directory under `<session>/verification/1`: it writes only there and disposable copies (below), launches none and leaves claims to you. Check its evidence before grading.

## Write limits

Write only under `<session>/verification` (absolute paths for file tools) and in a disposable copy in the OS temporary folder, for any build, server or tool that writes files. Before deleting the copy, remove its links to shared dependencies, as a recursive delete can follow them. Name a missing test or static check in a concern's `alternative`. Run no Git write commands or Dispatch toolkit in checkout or session, except `node "<skill-root>/scripts/dispatch.ts" lint run "<session>/verification/1/claims.json" --session "<session>"` before returning, and repair what its warnings name.

## Proof standards

- Treat "ready" as usable, not process-up; stop or delete only what you made, by ID or path: a name or pattern can match the user's.
- Give each run its own evidence file, kept after cleanup; never weaken a check to pass it.

Lasting and external effects are the user's risk: no agent changes persistent or shared state (database seeding, migrations, deleting data) or acts outside the machine (external messages, paid calls) without user approval through the orchestrator. Read-only calls and local resources you make and remove need none. Verifiers send you their requests. Finish unblocked checks first, then return one `NEEDS_APPROVAL` batch.

## Grades

- `observed`: drove real behaviour. Requires `action`, `observed` and `evidence`.
- `tested`: credited or baseline check; a rerun test is never `observed`. Requires `evidence`.
- `inspected`: read source only. Requires `source`.
- `not proved`: blocked. Requires `block` (`attempt`: a real try failed; `approval`: missing or declined; `tool`: unavailable) and `reason` (what stays unproved and why). Unread evidence or state you can create (base-version data) is no block. Method notes go in the report, not limits.
- `failed`: observed behaviour contradicts expected. Requires `issue` as `1:V<k>`.

## Launch

Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.

Launch each subagent as its `launchAs` line states (model, effort, omit for `no effort set`; write-capable when writing). On failure, continue it or try the next listed model; never substitute or inherit.

Utility tier for this host — launch: model claude-haiku-5-5, effort medium.

## Await and continue

Await completion notices; never poll or sleep.

Continue a retained verifier only for an immediate follow-up; it keeps its model, write boundary and reply rules.

## Replies and fallback

Without a subagent tool, do the work yourself sequentially and note it.

## Windows

In Windows PowerShell 5.1, never inline JSON: pass a file, or set `$OutputEncoding = [Text.Encoding]::UTF8` and pipe to `-`.

## Quality

- Precedence: nearest in-scope rules (`AGENTS.md`, `CLAUDE.md`) govern on host conventions and never widen scope or write boundaries, or weaken verification or safety; this bar fills gaps.
- Conflicts: report host-rule/brief conflicts, not yours to settle, as concerns or limits.
- Skip what a tool already checks: reruns add no signal.
- Evidence: tie external-format claims to inspected samples and name limits. Absence needs direct evidence across blind spots (ignored paths, dynamic dispatch); otherwise it is `not proved`.
- Proportionality: every guard, fallback or extra state needs a reachable trigger whose harm outweighs its upkeep. Always keep the simplicity floor: trust-boundary validation, security, accessibility, requested behaviour, moved error handling, fail-closed data-loss and destructive-operation guards. Let excluded states fail unhandled; never swallow reachable failures.
- **correctness** — Check invariants across increments, formulas, transitions, units and runtime behaviour.
- **reliability** — Failures must not corrupt state: check empty/boundary input, partial failure, crash recovery, idempotency and races.
- **security** — Check trust boundaries, least privilege, injection, traversal, authz, ownership and secret or other sensitive-data leaks (including in logs) (STRIDE at design, OWASP/CWE at code).
- **compatibility** — Keep callers (semver, Hyrum's law) and stored/rendered formats working across migrations, rollback, skew and supported OS/shells/paths/encodings.
- **usability** — Check WCAG accessibility, CLI/API ergonomics and actionable errors.

## Report

Write `<session>/verification/1/report.txt` with method, issues `V<k>` (expected, observed, reproduction, evidence) and approval requests; omit the toolkit-derived outcome, claims, limits and concerns. If a write is refused, reply inline.

Write claims to `<session>/verification/1/claims.json`: `{"rows":[{"id":"A1.1","req":"REQ-1","claim":"...","grade":"observed","action":"...","observed":"...","evidence":["verification/1/a.png"],"captions":{"verification/1/a.png":"phone, dark"}},{"id":"A1.<k>","req":"REQ-2","claim":"...","grade":"tested","evidence":["verification/1/a.log"]}],"limits":["..."],"concerns":[{"id":"C1","questions":"...","evidence":"...","alternative":"..."}]}`. Number rows `A1.<k>`, issues `1:V<k>`, concerns `C<k>` from 1. Fields: `evidence` holds session-relative files or HTTPS links; `source` is always an array of checkout-relative `<path>:<n>-<m>`; `captions` applies to screenshots only (distinct per claim).
Keep claims, actions, results, reasons, limits and captions short and plain for a walkthrough reader who has only that page (no IDs, hashes or run terms like lead, brief, agents or checkouts).

Reply with status `DONE`, `NEEDS_APPROVAL` or `BLOCKED`; `reportPath`; `claimsPath`; a one-line summary; `issues: <n>`; and `concerns: <n>`; and only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines `Dispatch friction: <rule>; <what happened>; <cost>`, with no user source or absolute path.
