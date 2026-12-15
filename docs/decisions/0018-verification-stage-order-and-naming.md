# ADR 0018: Verification stage order and naming

- **Status**: Accepted
- **Date**: 2026-11-13
- **Updated**: 2026-12-14
- **Audience**: Maintainers

## Context

The verification surface previously overloaded `verify` across three concepts: the `verify` verb (runtime proof by a verifier subagent), the `verify run` tool action (deterministic plan criterion and contract commands), and the `Verify:` / `Evidence: verify` plan fields. Standalone `verify` ran no test command, `implement` ran every criterion command (including slow gates) after every task integration, and the verifier brief gave only one line of proof guidance.

## Decision

### Naming

Each concept has one name across the toolkit, plans, prose, and [glossary](../../skills/dispatch/references/glossary.md):

| Concept | Name |
| --- | --- |
| Deterministic command runner | `check run` (with `--criteria` or `--task`) |
| Plan criterion command field and evidence class | `Check:`, `Evidence: check` |
| Layer 1 deterministic work | checks |
| Whole verification stage (`verify` verb) | verification stage |
| Layer 2 runtime proof | runtime verification (executed by the verifier) |

`verify`, `dispatch-verify`, `## Verification Plan`, `### Manual Verification`, `verification` ledger records, and `verification/` directories keep their names. `verify run`, `Verify:`, and `Evidence: verify` are removed with no compatibility aliases.

### Stage order and rationale

The [implement procedure](../../skills/dispatch/references/verbs/implement.md#procedure) owns the full order, from writers through delivery, report, and cleanup. The decisions below fix its shape.

1. **Task-scoped checks per integration; all checks before runtime verification:** Running only the integrated task's criteria avoids repeating slow gates on every integration while keeping immediate feedback on task scope. `worktree land` checks the union of the tasks it lands once; the final land passes `--no-check`, because the all-criteria run that follows covers its tree. Running `check run` across all criteria and the contract row before launching the verifier ensures cross-task regressions surface before runtime proof and routes failures to repair.
2. **Checks before runtime verification:** Deterministic checks are the first layer of the verification stage. Failing checks or a failing repository baseline prevent outcome `proved` until fixed, avoiding wasted runtime proof on broken builds or tests.
3. **Runtime verification before test cleanup; pre-cleanup check run by changed-path class:** The verifier adds tests that writers missed and proposes static checks (lint, type or format rules) that would catch missed defects; it never adds them itself. Any gap-filling tests added by the verifier are committed before test cleanup runs, so cleanup evaluates them alongside writer tests under the retention gates. Before test cleanup launches, the orchestrator runs `check run --affected`, which classifies the paths changed since the last all-criteria run and runs the matching check scope ([check run](../../skills/dispatch/references/toolkit.md#check-run)). On a clean tree that equals the tree of its current passing evidence for every automated criterion, it returns `skipped` (reason `unchanged`) and runs and records nothing, so a verification that edited nothing costs no repeat run.
4. **Cleanup evidence from unchanged earlier trees:** `worktree commit --test-cleanup` accepts a removed criterion's latest passing, clean evidence with a matching `commandDigest` from an earlier tree in the integration when neither its own declared `Changes:`/`Tests:` paths nor any undeclared path differs between that evidence tree and the pre-cleanup tree; otherwise it refuses `test-cleanup-evidence-required` and names the stale criteria. The `test-cleanup` record records `trees: {<criterion>: <tree>}` for each removed criterion, and status, report, and delivery read removed-criterion evidence from its recorded tree. A cleanup with zero counts records the same `test-cleanup` phase with `trees: {}`, committing only when the tree is dirty, so a zero-count rewrite is no late fix.
5. **All-criteria checks and code review after test cleanup:** Test cleanup runs on the settled post-verification tree before code review, so reviewers inspect the final retained test suite and production code together. Once review converges, the all-criteria `check run` reruns only when HEAD moved since the step 6 all-criteria run, so every non-removed criterion proves current-tree evidence; otherwise the step 6 evidence stands and the rerun is skipped.
6. **Targeted re-check after repairs:** A check-failure repair committed after runtime verification or an accepted review fix triggers a re-check when it changes proved behaviour. After `check run` passes on the new HEAD and all review rounds settle, the orchestrator appends an `integrate` `verification-recheck` record and one targeted re-check covers those changes together before delivery ([ADR 0024](0024-software-factory-contracts.md)). A fix commit that lands after the first proof shows one state: `re-checked` (a verification record `covers` it), `unaffected` (a `late-fix:<commit>` ruling records why) or `unaddressed`. An unaddressed late fix that touches a required path (a non-doc, test or plan-pinned path, or one outside every plan `Changes:` and `Tests:`) gates delivery: `worktree deliver` refuses `verification-required` and names each commit, as it does for an open `verification-recheck` or a verification record with an open item. A fix that touches only declared non-test docs needs no resolution. A sync repair is a late fix; after a caller sync, a resolution or repair that changes proved behaviour needs the same re-check, and other resolutions need checks and the lite review of [ADR 0013](0013-toolkit-and-ledger.md). See the [implementation sequence](../../skills/dispatch/references/verbs/implement.md).

### Standalone `verify` gating and proof standards

Standalone `verify` runs `check run` first only when `status show` reports both a bound plan and a session integration (passing `checks passed` in the verifier focus). Otherwise, the verifier discovers the repository's own test command from host rule files and repository conventions, runs it, and reports it as a baseline row (a failure is an issue; finding none is a limit), keeping the stage stack-neutral without requiring a named host section or tool.

The verifier brief embeds ten stack-neutral proof standards inline with no external URL or host-layout assumption. The verifier grades each claim `observed`, `tested`, `inspected`, `not proved` or `failed` in a claims file; the toolkit derives the recorded outcome from the grades. `proved` means every claim is `observed` or a `tested` row backed by a written `evidence` file (`source` alone cannot grade `tested`); any other grade gives `partial`, and `no-op` stays for a stage with no verifier launch.

### Command deduplication and opt-in `--reuse` boundary

Within a single `check run`, passing, clean, Git-non-mutating commands (`cmdClean && before === after && exit === 0`) deduplicate per `(command, tree)` unless `--fresh` is passed (for commands sharing mutable gitignored or external state). Cross-call reuse requires opt-in `--reuse` (mutually exclusive with `--fresh`) and validates the cached entry against the exact same clean Git tree (`testedTree === headTree === cached.tree`), because `testedTree` covers Git-visible files only and excludes gitignored files, environment variables, and external services.

### Verifier input defaults and claims lint

`brief verifier` needs only `focus`. When a value is absent it defaults only from a record that exists: `checkoutPath` from the open integration, `base` from `currentBase`, `specPath` from `bind.spec`, and `cycle` from an open `verification-recheck`, else the highest recorded cycle plus one, else `1` under an open integration (a standalone run without one names its cycle). A missing value with no default refuses `invalid-input`. When the cycle has no `assignment.json`, `brief verifier` writes `verification/<cycle>/assignment.json` and renders the brief in the same call: seeds come from the bound plan's criteria (one per criterion naming a scoped REQ, one per scoped REQ no criterion names; spec REQs alone without a parsing plan) and carry forward the open rows of the proof record, so a re-check starts from the unresolved claims. Every validation and warning runs before the first write. `ledger append` runs the same claims checks inline, so it refuses the assignment mismatches and missing evidence files that `lint run <claims file>` names, joined in one refusal. The verifier still runs `lint run <claims file>` before it returns: the check is read-only, parses the claims grammar and names every gap, including a missing evidence file, at once. Rejected: surfacing those gaps only at `ledger append`, where the verifier has already returned and each retry costs a round trip ([ADR 0024](0024-software-factory-contracts.md)).

### Parallel verifier lanes

The orchestrator may split one verification cycle into lanes in the assignment file; the verifier launches no subagent. With two or more lanes, `brief verifier` renders one brief per lane, each naming its own `lane-<n>` evidence directory, and returns launch waves: at most `write-concurrency` verifiers at once (default 5), at most one lane that may edit tests, and a lane with unknown resources alone. It refuses only a lane set that names one mutable resource in two lanes; every other lane condition is a warning. A `write-concurrency` of 1 renders one brief for a lane set that passes that refusal. The orchestrator fans out only when `focus` says `checks passed`; without it, it writes no `lanes` entry and renders one brief, so a named revision or a run without a bound integration uses one verifier. A continuation of a lane verifier counts as a launch under the wave rules. Each lane verifier stops a claim that touches a resource its lane does not list, grades it `not proved` and reports a concern. One verifier stays the default. The verification record, merge and metrics are unchanged: one record names every returned lane's claims file. The [lane rules](../../skills/dispatch/references/verifier-lanes.md) hold the procedure.

## Consequences

Agents and maintainers can distinguish checks from runtime verification by name. Standalone `verify` reports deterministic test status alongside runtime proof. `implement` skips redundant full check runs before test cleanup while keeping removed-criterion proof tied to unchanged code and keeping a post-cleanup all-criteria run before delivery whenever HEAD moved since the pre-verification run (evidence binds to the tree, so an unmoved HEAD keeps it). Pre-existing plans using `Verify:` or `Evidence: verify` fail `lint run` until updated.
