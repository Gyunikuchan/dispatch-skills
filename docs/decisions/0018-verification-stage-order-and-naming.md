# ADR 0018: Verification stage order and naming

- **Status**: Accepted
- **Date**: 2026-11-13
- **Updated**: 2026-12-22
- **Audience**: Maintainers

## Context

The verification surface previously overloaded `verify` across three concepts: the `verify` verb (runtime proof by a verifier subagent), the `verify run` tool action (plan criterion and contract commands), and the `Verify:` / `Evidence: verify` plan fields. Standalone `verify` ran no test command, `implement` ran every criterion command (including slow gates) after every task integration, and the verifier brief gave only one line of proof guidance.

## Decision

### Naming

Each concept has one name across the toolkit, plans, prose, and [glossary](../../skills/dispatch/references/glossary.md):

| Concept | Name |
| --- | --- |
| Command runner | `check run` (clean-tree reuse by default; `--no-reuse` opts out) |
| Plan criterion evidence class | `Evidence: check` (the plan's command list names the commands) |
| Static analysis, builds and tests that `check run` executes | checks |
| Whole verification stage (`verify` verb) | verification stage |
| Proof from exercising delivered behaviour | runtime verification (planned and judged by the verifier lead) |
| Kind of proof | verify type |
| One verifier's share of a cycle | lane |
| Utility-tier agent that plans, shares out and judges the proof | verifier lead |
| Utility-tier agent that the lead launches | verifier |

`verify`, `dispatch-verify`, `## Verification Plan`, `### Manual Verification`, `verification` ledger records, and `verification/` directories keep their names. `verify run`, `Verify:`, and `Evidence: verify` are removed with no compatibility aliases.

### Stage order and rationale

The [implement procedure](../../skills/dispatch/references/verbs/implement.md#procedure) owns the full order, from writers through delivery, report, and cleanup. The decisions below fix its shape.

1. **Land without checks; one full check run before runtime verification:** the guide lands with `worktree land --no-check`, because one full run on the integrated tree covers every task's tree and repeating slow gates on each integration costs more than it finds. A land keeps its check only when a task not yet launched depends on the landed one, because that writer starts from the landed tree and a failure would build on a broken base. One `check run` of the plan's commands on the integrated tree before the verifier launches ensures cross-task regressions surface before runtime proof and routes failures to repair.
2. **Checks, then test cleanup, then both read-only stages:** Checks run first, so failing checks or a failing repository baseline prevent outcome `proved` until fixed and waste no runtime proof. Test cleanup runs next, on the integrated writer tests, so verification and review see the final retained suite. The orchestrator reruns `check run` only when a commit moved HEAD since the last one, so the verifier brief credits it, then starts the verifier lead and code review 1 together. Neither the orchestrator nor a writer edits the integration checkout until both settle. Why: both stages judge one tree, and review 1 no longer waits for the verifier. Rejected: cleanup after the two stages (deleted tests would get only a lite review) and serial stages (the two slowest read-only stages add up).
3. **One batch of accepted fixes:** The accepted issues and findings of both stages, with the tests or static checks a writer adds for them, land as one batch and one check pass. The verifier lead reports a missed test or lint, type or format rule as a concern or issue and a writer adds it, because a role that also changes the tested tree blurs what it proved. A test added by the batch needs no second cleanup, because code review judges it by the same testing bar.
4. **Cleanup leaves every plan check its tests:** `worktree commit --test-cleanup` takes only the counts `{deleted, merged}` and needs no earlier check evidence. The cleanup brief tells the worker to keep every name that a plan check selects and the only test of a check, because the check runs again on the result, and to report a check that should lose its tests as a concern. A cleanup with zero counts records the same `test-cleanup` phase, committing only when the tree is dirty, so a zero-count rewrite is no late fix.
5. **Review signs off first, then verification once:** An accepted MUST fix gets a later round, any other fix a lite review ([ADR 0005](0005-review-rounds-policy.md)). Verification signs off on the reviewed HEAD: a cycle that still has an accepted issue records its proof after the lead re-checks the batch; a cycle that already proved the pre-fix HEAD closes each later fix with a `verification-recheck` or a `late-fix:<commit>` `unaffected` ruling. `check run` reruns only when HEAD moved since the last one.
6. **Late fixes:** A fix recorded after the commit that the first proof tested shows one state: `re-checked` (a verification record `covers` it), `unaffected` (a ruling records why) or `unaddressed`. The window starts at the tested commit, not at the proof record, because with overlapped stages a fix can precede the record ([ADR 0024](0024-software-factory-contracts.md)). An unaddressed late fix that touches a required path (a non-doc, test or `Test paths:` path, a file of a task that owns a `check` criterion, or one outside every plan `Changes:` and `Test paths:`) gates delivery: `worktree deliver` refuses `verification-required` and names each commit, as it does for an open `verification-recheck` or a verification record with an open item. A fix that touches only declared non-test docs needs no resolution at the gate, though the guide closes it. A sync repair is a late fix; after a caller sync, a resolution or repair that changes proved behaviour needs the same re-check, and every one needs checks and the lite review of [ADR 0013](0013-toolkit-and-ledger.md). See the [implementation sequence](../../skills/dispatch/references/verbs/implement.md).

### Standalone `verify` gating and proof standards

Standalone `verify` runs `check run` first only when `status show` reports both a bound plan and a session integration. Otherwise the verifier lead discovers the repository's own test command from host rule files and repository conventions, runs it once, and reports it as a baseline row (a failure is an issue; finding none is a limit), keeping the stage stack-neutral without requiring a named host section or tool.

The verifier lead brief holds principles for choosing proof, verify types as examples and short proof standards, with no external URL, tool or host-layout assumption. The lead grades each claim `observed`, `tested`, `inspected`, `not proved` or `failed` in a claims file; the toolkit derives the recorded outcome from the grades. `proved` means every claim is `observed` or a `tested` row backed by a written `evidence` file (`source` alone cannot grade `tested`) and every REQ in scope has a row; any other grade, or a REQ with no row, gives `partial`, and `no-op` stays for a stage that launches no lead.

### Default reuse and its `--no-reuse` boundary

`check run` runs each listed command once, because a repeated command is a plan lint defect. Cross-call reuse is the default and serves a stored strict pass only for the exact same clean Git tree whose log still hashes to the recorded value, because a pass on an unchanged tree proves what a rerun would and slow reruns dominated audited runs. The tested tree covers Git-visible files only and excludes gitignored files, environment variables, databases, services and the clock, so `--no-reuse` (also on `worktree land`) executes every command after any of them changed. The former opt-in `--reuse` flag is removed with no alias, because callers that forgot it paid for redundant runs and the safe default is the exact-tree match.

### Verifier input defaults and claims lint

`brief verifier` needs no value: the optional `constraints` (JSON or `--constraints`) is omitted when the spec and diff suffice and passed only for a hard safety or environment limit, an explicit user concern or a non-obvious non-goal, never for probe methods ([toolkit](../../skills/dispatch/references/toolkit.md#brief-verifier)); `--focus` is removed with no alias, because a required `focus` led orchestrators to prescribe fuzzers and test scripts that biased the lead and inflated its turns. `--cycle`, `--checkout-path`, `--base` and `--spec-path` set the other fields, and flags beside a JSON input refuse. When a value is absent it defaults only from a record that exists: `checkoutPath` from the open integration, `base` from `currentBase`, `specPath` from `bind.spec`, and `cycle` from an open `verification-recheck`, else the highest recorded cycle plus one, else `1` under an open integration (a standalone run without one names its cycle). A missing value with no default refuses `invalid-input`. `assignmentPath` and `testEdits` refuse as unknown values. Every validation and warning runs before the first write. `ledger append` runs the claims checks inline, so it refuses the malformed rows and missing evidence files that `lint run <claims file>` names, joined in one refusal. The lead still runs `lint run <claims file>` before it returns (the host agent lints a corrections file the same way before it records the result): the check is read-only, parses the claims grammar and names every gap at once. Rejected: surfacing those gaps only at `ledger append`, where the lead has already returned and each retry costs a round trip ([ADR 0024](0024-software-factory-contracts.md)).

### Verifier lead, credited checks and role limits

One fresh verifier lead on the utility tier at every level plans, runs, shares out and judges the runtime proof; the orchestrator launches it once and rules on its report. Fresh context removes the bias of the agent that managed the build, and the tier sets only model and cost (utility, like the explorer lead, since the sampled leads launched no verifiers and coding-tier rates cost up to 10-20 times more per token): write and launch limits follow the role. Depth scales with the run `level` that the brief renders and with the proof gap that credited checks leave: with unit-tested pure logic and no changed OS, process, external or instruction boundary, the lead finishes on `tested` or `inspected` rows. The lead and its verifiers write only probes, proof and reports under the session verification directory; the lead alone launches, and when a host cannot launch subagents the single fallback in its dispatch rules applies.

- **Verify types:** The brief lists verify types as examples of proof, never steps or a required set, so a new type is one line and a repository may add its own through its rule files. Static checks and tests are types like any other, which usually arrive credited.
- **Credited checks:** The brief lists each plan check whose latest `check run` evidence passed on the exact tested tree, and the lead reruns none. Without one, the lead runs the repository's own checks once and credits that run; a plan whose commands earned no credit warns `missing`, `dirty` or `stale` so the orchestrator can run `check run` first. The brief owns credited checks from ledger records, and no free-text `constraints` value alters credit.
- **No assignment, no `lanes`, no `testEdits`:** The orchestrator no longer seeds claims from plan criteria, because they repeated what checks already tested. The lead derives claims from the spec and the diff and shares work out itself under one safety rule: lanes that change one resource run in turn, within `write-concurrency`. The sampled runs never used more than one lane, so the declared schedule and its warnings did not pay for their upkeep.
- **Skip rule:** The orchestrator skips the stage only for a change that affects neither runtime behaviour nor instructions that agents or users follow, and records the reason, because a free skip decision lets the managing agent's bias back in; the cheap utility lead makes a small gap check cost little.
- **Rejection rule:** The orchestrator returns its rejected issues to the retained lead in one message and the lead replies once; the user decides a remaining disagreement before delivery. In the sampled runs the orchestrator alone rejected every issue, and one reply is a cheap check on that.
- **Re-check:** The retained lead re-checks only the claims that a fix touched on a newly rendered brief, which carries current credited checks, file names and IDs. A narrow fix (a unit-tested regression or a wording edit) grades from the new tests or the diff without re-probing. A fresh lead starts only when the host cannot continue the first, because IDs repeated across fresh verifiers caused ledger conflicts.
- **Every report kept:** A verification record stores `reports`, each `report*.txt` of its cycle folder in run order, then each explicit path not yet listed, and the proof view lists every path that `report` or `reports` of its records names, because a second report of one cycle would otherwise drop from the view. A record without `reports` reads as before and shows its `report`.

## Consequences

Agents and maintainers can distinguish checks from runtime verification by name. Standalone `verify` reports check status alongside runtime proof. `implement` skips redundant check runs while keeping each run's evidence tied to its tree, and reruns `check run` whenever HEAD moved since the last run (evidence binds to the tree, so an unmoved HEAD keeps it). The overlap costs one more verifier-lead turn when the fix batch changes proved behaviour. Pre-existing plans using `Verify:` or `Evidence: verify` fail `lint run` until updated.
