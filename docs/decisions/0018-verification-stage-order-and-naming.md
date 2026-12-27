# ADR 0018: Verification stage order and naming

- **Status**: Accepted
- **Date**: 2026-11-13
- **Updated**: 2026-12-27
- **Audience**: Maintainers
- **Absorbs**: ADR 0024 (verification re-check, pre-delivery gates, evidence-backed proof)

## Context

`verify` can mean the verb (runtime proof), a command run or a plan field. A verification stage that does not order checks, runtime proof, review and fixes repeats slow commands and can let an unverified fix reach the caller branch.

## Decision

### Naming

- **One name per concept** across the toolkit, plans, prose and the [glossary](../../skills/dispatch/references/glossary.md), which defines check, verification stage, runtime verification, verify type, lane, verifier lead and verifier.
- **Commands:** `check run` executes the plan's commands, and `Evidence: check` marks a criterion that they prove.

Rejected: compatibility aliases for `verify run`, `Verify:` and `Evidence: verify` (each keeps `verify` naming a second concept).

### Stage order and rationale

The implement procedure owns the full order: its [build part](../../skills/dispatch/references/verbs/implement.md#procedure) runs from writers to landing, and its [finish part](../../skills/dispatch/references/verbs/implement-finish.md#procedure) through delivery, report, and cleanup. The decisions below fix its shape.

1. **Two full runs, affected tests between:** the guide lands every task with `worktree land --no-check` and runs a landed task's affected tests before a dependent task starts, because that writer builds on the landed tree. One full `check run` of the plan's commands on the integrated tree surfaces cross-task regressions before runtime proof. Accepted fixes then run only the affected tests, and one more full run after review signs off proves the final tree when HEAD moved. It saves about 10 minutes per run and still proves the delivered code in full; a break outside the affected tests appears later. Rejected: a full run after each change (earliest detection, about 10 minutes more per run).
2. **Checks, then both read-only stages:** Checks run first, so failing checks or a failing repository baseline prevent outcome `proved` until fixed and waste no runtime proof. The orchestrator repairs `inspect` misses before that run, so the verifier brief credits it, then starts the verifier lead and code review 1 together. Neither the orchestrator nor a writer edits the integration checkout until both settle. Why: both stages judge one tree, and review 1 no longer waits for the verifier. Rejected: serial stages (the two slowest read-only stages add up).
3. **One batch of accepted fixes:** The accepted issues and findings of both stages, with the tests or static checks a writer adds for them, land as one batch and one pass of the affected tests. The verifier lead reports a missed test or lint, type or format rule as a concern or issue and a writer adds it, because a role that also changes the tested tree blurs what it proved. Code review judges a test that the batch adds by the same testing bar as any other.
4. **No test cleanup stage:** `implement` runs no test-pruning stage between the checks and the read-only stages. A writer deletes each of its own tests that misses the testing bullet before it replies, and code review enforces the four retention gates and `Prune` ([ADR 0009](0009-quality-bar-and-context-packs.md)). Why: the stage cost a worker launch, extra check runs and a large share of the toolkit's rules, and removed almost no tests: in the 14 retained runs of 2026-12-22 and 2026-12-23 that recorded a cleanup, 13 removed no test and one merged five table cases. Rejected: run the stage only on a large test diff (keeps all of its code, and size does not predict yield: a 23-file run removed nothing) and give writers the four gates and `Prune` (adds that text to every writer brief, while the bullet already carries the criteria a writer needs).
5. **Review signs off first, then verification once:** An accepted MUST fix gets a later round, any other fix a lite review ([ADR 0005](0005-review-rounds-policy.md)). Verification signs off on the reviewed HEAD: a cycle that still has an accepted issue records its proof after the lead re-checks the batch; a cycle that already proved the pre-fix HEAD closes each later fix with a `verification-recheck` or a `late-fix:<commit>` `unaffected` ruling. The final full `check run` comes before that re-check, so its brief credits it.
6. **Late fixes:** A fix recorded after the commit that the first proof tested shows one state: `re-checked` (a verification record `covers` it), `unaffected` (a ruling records why) or `unaddressed`. The window starts at the tested commit, not at the proof record, because with overlapped stages a fix can precede the record. A sync repair is a late fix; after a caller sync, a resolution or repair that changes proved behaviour needs the same re-check, and every one needs checks and the lite review of [ADR 0013](0013-toolkit-and-ledger.md).

### Re-check and pre-delivery gates

- **Explicit opening:** The orchestrator appends `integrate` `verification-recheck` before it continues the retained verifier lead for a targeted re-check. The record needs no report, claims or claim row.
- **One home for the rules:** [`help verification re-check`](../../skills/dispatch/references/toolkit.md#verification-re-check) alone holds the records and closing rules, and the [finish guide](../../skills/dispatch/references/verbs/implement-finish.md) holds when to re-check, the order and the reasons, so the two cannot disagree.
- **Two ways to close:** a later verification record that is not `no-op`, at the expected head, with no open issue, that `covers` every unaddressed fix; or an `unaffected` ruling for every fix that was unaddressed at the opening, with no commit after it.
- **No vacuous close:** An empty set of unaddressed fixes never closes a re-check through rulings. Rejected: closing a re-check through a `no-op` record (ambiguous, and vacuous with no unaddressed fix).
- **Gates before the caller branch:** [`worktree deliver`](../../skills/dispatch/references/toolkit.md#worktree-deliver) refuses `verification-required` and `story-required` before it writes the caller branch, so no refusal arrives after the caller commit exists. `verification-required` covers an open re-check, a verification record with an open item and an unaddressed late fix on a required path. `story-required` covers a run without a valid walkthrough story ([ADR 0027](0027-portable-html-walkthrough.md)).
- **Required path:** a non-doc file, a test, test-support or `Test paths:` path, a file of a task that owns a `check` criterion, or a path that no plan task declares. Only declared docs that no check pins are exempt, though the [finish guide](../../skills/dispatch/references/verbs/implement-finish.md) still closes them.

### Standalone `verify` gating and proof standards

Standalone `verify` runs `check run` first only when `status show` reports both a bound plan and a session integration. Otherwise the verifier lead discovers the repository's own test command from host rule files and repository conventions, runs it once, and reports it as a baseline row (a failure is an issue; finding none is a limit), keeping the stage stack-neutral without requiring a named host section or tool.

A [`verify`](../../skills/dispatch/references/verbs/verify.md) of a revision other than HEAD runs report-only in a temporary detached worktree under the session's `.state/`, which the orchestrator adds and then removes. It is the one exception to the [Git boundary](../../skills/dispatch/references/templates/quality-bar.md#shared), because it changes no branch, index or caller file.

The verifier lead brief holds principles for choosing proof, verify types as examples and short proof standards, with no external URL, tool or host-layout assumption. The lead grades each claim `observed`, `tested`, `inspected`, `not proved` or `failed` in a claims file; the toolkit derives the recorded outcome from the grades. `proved` means every claim is `observed`, a `tested` row backed by a written `evidence` file (`source` alone cannot grade `tested`) or a sourced `inspected` row that names no REQ, and every REQ in scope has a row; any other grade, or a REQ with no row, gives `partial`, and `no-op` stays for a stage that launches no lead. A `tested` row needs its evidence file because the grade claims a run, and a source citation shows only code.

### Default reuse and its `--no-reuse` boundary

- **Reuse by default:** [`check run`](../../skills/dispatch/references/toolkit.md#check-run) serves a stored pass only for the exact same clean Git tree, because a pass on an unchanged tree proves what a rerun would, and slow reruns dominated audited runs.
- **Boundary:** The tested tree covers Git-visible files only. It excludes gitignored files, environment variables, databases, services and the clock, so `--no-reuse` is needed after any of them changed.
- Rejected: opt-in reuse (callers that forgot the flag paid for redundant runs; the safe default is the exact-tree match).

### Verifier input defaults and claims lint

- **No required value:** [`brief verifier`](../../skills/dispatch/references/toolkit.md#brief-verifier) takes `constraints` only for a hard limit, a user concern or a non-obvious non-goal, never for probe methods. Every other value defaults only from a record that exists.
- Rejected: a required `focus` value (it led orchestrators to prescribe fuzzers and test scripts that biased the lead and inflated its turns).
- **Claims lint before return:** The lead runs [`lint run`](../../skills/dispatch/references/toolkit.md#lint-run) on its claims file before it returns. The check is read-only and names every gap at once. Rejected: surfacing those gaps only at `ledger append`, where the lead has already returned and each retry costs a round trip.

### Verifier lead, credited checks and role limits

One fresh verifier lead on the utility tier at every level plans, runs, shares out and judges the runtime proof; the orchestrator launches it once and rules on its report. Fresh context removes the bias of the agent that managed the build, and the tier sets only model and cost (utility, like the explorer lead, since the sampled leads launched no verifiers and coding-tier rates cost up to 10-20 times more per token): write and launch limits follow the role. Depth scales with the run `level` that the brief renders and with the proof gap that credited checks leave: with unit-tested pure logic and no changed OS, process, external or instruction boundary, the lead finishes on credited `tested` rows and host verifications. An `inspected` row leaves a requirement `partial`, so it finishes only a claim that names no requirement. The lead and its verifiers write only probes, proof and reports under the session verification directory; the lead alone launches, and when a host cannot launch subagents the single fallback in its dispatch rules applies.

- **Verify types:** The brief lists verify types as examples of proof, never steps or a required set, so a new type is one line and a repository may add its own through its rule files. Static checks and tests are types like any other, which usually arrive credited.
- **Host verifications:** The verifier lead reads the host rule files that apply to the changed paths, and the documents that they name for verification, and runs each verification whose subject the change touches, with a claim row whose `req` names the rule file and the instruction. It finds them by meaning, under any heading or none, so a host asks in ordinary prose. The lead owns them because it already reads the host rules with fresh context, also runs in standalone `verify` and costs no new launch. A judgment on text or code is proved by reading, so an `inspected` row that names no REQ passes; an `inspected` row for a REQ still gives `partial`. Rejected: the orchestrator turning them into plan criteria (costs every run, leaves standalone `verify` out, copies can go stale); code review as their only home (it cannot run anything); a marked section or config key (burdens each host); keeping every `inspected` row `partial` (the outcome stops carrying a signal); grading a reading `observed` (false evidence).
- **Credited checks:** The brief lists each plan check whose latest `check run` evidence passed on the exact tested tree, and the lead reruns none. Without one, the lead runs the repository's own checks once and credits that run; a plan whose commands earned no credit warns `missing`, `dirty` or `stale` so the orchestrator can run `check run` first. The brief owns credited checks from ledger records, and no free-text `constraints` value alters credit.
- **The lead derives claims and shares work:** It reads the spec and the diff, under one safety rule: lanes that change one resource run in turn, within `write-concurrency`. Rejected: claims seeded from plan criteria (they repeated what checks already tested). Rejected: a declared lane schedule (the sampled runs never used more than one lane).
- **Skip rule:** The orchestrator skips the stage only for a change that affects neither runtime behaviour nor instructions that agents or users follow and that no verification in the host rules covers, and records the reason, because a free skip decision lets the managing agent's bias back in; the cheap utility lead makes a small gap check cost little.
- **Rejection rule:** The orchestrator returns its rejected issues to the retained lead in one message and the lead replies once; the user decides a remaining disagreement before delivery. In the sampled runs the orchestrator alone rejected every issue, and one reply is a cheap check on that.
- **Re-check:** The retained lead re-checks only the claims that a fix touched on a newly rendered brief, which carries current credited checks, file names and IDs. A narrow fix (a unit-tested regression or a wording edit) grades from the new tests or the diff without re-probing. A fresh lead starts only when the host cannot continue the first, because IDs repeated across fresh verifiers caused ledger conflicts.
- **Every report kept:** The record lists every report of its cycle, because a second report of one cycle would otherwise drop from the proof view.

## Consequences

Agents and maintainers can distinguish checks from runtime verification by name. Standalone `verify` reports check status alongside runtime proof. `implement` runs the full checks on the integrated tree and on the final tree, keeping each run's evidence tied to its tree. Unverified fixes stop before they reach the caller branch. The overlap costs one more verifier-lead turn when the fix batch changes proved behaviour.
