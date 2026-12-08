# ADR 0015: Native subagent and same-platform voice routing

- **Status**: Accepted
- **Date**: 2026-11-04
- **Updated**: 2026-12-08
- **Audience**: Maintainers

## Context

Heavy reading, routine utility work, and multi-increment designs bloat orchestrator context and token spend when executed inline on the lead model. In addition, shelling out to the session host's own CLI for a review or delegate voice hid the voice from the host UI, whereas running it as a native subagent trades optional CLI sandbox containment for prompt-scoped write boundaries that need post-round verification.

## Decision

### Capability tiers, roles, and offload guard

The orchestrator acts as the user's deputy ([ADR 0012](0012-orchestrator-user-deputy.md)) and carries principle-first routing (separated **Tier** and **Role** tables and a merged offload guard with no standalone `## Context guard`) inline in [`SKILL.md`](../../skills/dispatch/SKILL.md#routing) so every branch has it without an extra reference read. Launch, continuation and write-boundary text lives in the role-tagged [delegation template](../../skills/dispatch/references/templates/dispatch-rules.md); the host reads it from the brief that `session init` writes ([ADR 0022](0022-single-sourced-delegation-brief.md)). Three transport- and permission-neutral capability tiers supply the workers: `Utility` (`utility`, fixed per host with required `context-limit`, never falling back to coding models), `Coding` (`coding`, scaled by level), and `Reasoning` (`reasoning`, scaled by level). Outside `implement`, the base layer may assign workspace edits to utility workers or writers with explicit non-overlapping paths, no Git write commands and no file shared between two writers; the orchestrator verifies the disk and diff after they return.

- **Explorer (`utility`):** Handles research, triage, finding evidence, sweeps, grounding maps ([ADR 0014](0014-ground-first-intent-and-evidence-based-level.md)), and advisory plan/design `brief fix-review-lite` passes, writing only its assigned map (including nested partial maps) or replying inline.
- **Utility worker (`utility`):** Handles assigned write-mode tasks such as runtime verification (`brief verifier`), post-integration test pruning (`brief test-cleanup`), large map corrections, and deterministic mechanical integration fixes within assigned paths, with no Git writes and no toolkit except `lint run` on an assigned map.
- **Writer (`coding`):** Handles plan tasks and remaining integration review fixes ([ADR 0008](0008-task-based-plans-and-bounded-parallel-writers.md)); its brief does not mention nested subagents, so it follows host defaults.
- **Reviewer / voice (`reasoning`):** Serves `review run` and user-requested `delegate run`; its brief says to edit no files and launch no subagents (so cheap-model misses cannot filter into every review voice). CLI delegates run headless with read and write access inside the optional `sandbox`; the no-edit line follows the work, not the launch mode.
- **Orchestrator:** Retains `# Dispatch` duties (decisions, rulings, ledger, user gates) plus spec/plan authoring, submitted-change inspection, `focus` bullets, small map/integration fixes, standalone review fixes, small inline reads/edits, and terse inline retro note merges.

### Child orchestrators for design increments

Each design increment runs in its own parent-owned session via a child orchestrator on every supported host, inheriting the parent's model and effort through the host's reference file ([child orchestrators](../../skills/dispatch/references/platforms.md#child-orchestrators)). There is no capability handshake: a child that cannot launch agents returns `blocked`, and the parent runs that increment itself. The parent retains the design session, user gates, every `by: "user"` record, and deviation rulings; the increment session lands its own caller commit.

The parent derives each launch instead of assembling it. `session seed-increment` creates or reuses the increment session from the design session, and `brief orchestrator --increment <id> --parent-model-effort <text>` writes the child brief from the design ledger and `parseDesign`; the parent passes no brief values. The parent appends `increment` records for the launch, the landed commit and walkthrough, and a block. Ready increments run as parallel child orchestrators only when their `Parallel safety` fields allow it: `status show --resume` admits an increment beside the active ones, and both the seed and brief steps refuse `increment-unsafe` otherwise. `worktree deliver` serializes the caller commits ([ADR 0013](0013-toolkit-and-ledger.md)). A blocked increment waits for the user and never holds back an unrelated increment.

### Same-platform reasoning voices as native subagents

Every review or delegate voice whose provider equals the session host runs as a native subagent (in primary targets and reserves) with no host-CLI fallback ([native slots](../../skills/dispatch/references/platforms.md#native-slots)):

- The first `review run` or `delegate run` call returns native slot descriptors (`slot`, `provider`, `promptPath`, `replyPath`, `attempt` `<slot>#<nonce>`, `cwd`, `launchAs`) without launching CLIs. After the orchestrator launches every native slot and retains its handle, an immediate rerun starts the CLI wave in parallel (`cliWave: "pending"`) and settles each valid reply already on disk, and a final rerun serves the replies not yet on disk. Failed or `BLOCKED:` native attempts are reported via `--native-failed '<attempt>=<reason>'` and cascade to reserves, then `failed`.
- Because native voices lack CLI sandboxes and rely on prompt write boundaries (`replyPath` only), rounds with a native voice snapshot and compare each review checkout before launch and after replies arrive, reporting any difference in `repositoryChanges` ([review coverage](../../skills/dispatch/references/review-coverage.md#repository-changes-from-native-voices)).

### Universal topic-based continuation

`SKILL.md` omits any per-role `May be continued` column and applies one universal continuation rule: continue any retained agent (native subagents today, and future resumable delegates or reviewers via session resume or ACP) with a concise targeted reaction when a follow-up depends on its prior reading, keeping its model, write boundary, and reply rules; follow-ups return inline unless writing newly assigned paths and never overwrite an existing `replyPath`, `reportPath`, or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling prior work), or for a new review round (preserving independent evaluation across rounds). Verb-specific cycle and increment rules live in their verb guides. Dispatch defines no cache-TTL clock rule because agent cache state is unobservable and host TTLs vary.

## Consequences

Heavy reading and mechanical work move off the lead model, same-platform voices run visibly in the host UI alongside the CLI wave, and checkout comparison guards native voice write boundaries without a host CLI sandbox.
