# ADR 0015: Subagent routing and single-sourced dispatch rules

- **Status**: Accepted
- **Date**: 2026-11-04
- **Updated**: 2026-12-15
- **Audience**: Maintainers
- **Absorbs**: ADR 0022 (single-sourced delegation brief)

## Context

Heavy reading, routine utility work and multi-increment designs bloat orchestrator context and token spend when run inline on the lead model. Shelling out to the session host's own CLI for a review or delegate voice hid the voice from the host UI; running it as a native subagent trades optional CLI sandbox containment for prompt-scoped write boundaries that need post-round verification.

Launch rules also lived in four homes: `SKILL.md` (`Launch and continue` and the role table), a prose string in the writer brief renderer, nesting and `solo` variants in the explorer brief, and a read pointer to host files in child orchestrator briefs. The copies drifted, and explorer briefs carried rules their recipients could not apply plus a `solo` flag that the orchestrator set before it had read anything.

## Decision

### Capability tiers, roles and offload guard

The orchestrator acts as the user's deputy ([ADR 0012](0012-orchestrator-user-deputy.md)) and carries principle-first routing (separate **Tier** and **Role** tables and one offload guard) inline in [`SKILL.md`](../../skills/dispatch/SKILL.md#routing), so every branch has it without an extra reference read. Three transport- and permission-neutral capability tiers supply the workers: `Utility` (`utility`, fixed per host with required `context-limit`, never falling back to coding models), `Coding` (`coding`, scaled by level) and `Reasoning` (`reasoning`, scaled by level). Outside `implement`, the base layer may assign workspace edits to utility workers or writers with explicit non-overlapping paths, no Git write commands and no file shared between two writers; the orchestrator verifies the disk and diff after they return.

- **Explorer (`utility`):** research, triage, evidence finding, sweeps, grounding maps ([ADR 0014](0014-ground-first-intent-and-evidence-based-level.md)) and advisory `brief fix-review-lite` passes; writes only its assigned map (nested partial maps included) or replies inline.
- **Utility worker (`utility`):** assigned write-mode tasks such as runtime verification (`brief verifier`), post-integration test pruning (`brief test-cleanup`), large map corrections and deterministic mechanical integration fixes within assigned paths; no Git writes and no toolkit except `lint run` on an assigned map.
- **Writer (`coding`):** plan tasks and remaining integration review fixes ([ADR 0008](0008-task-based-plans-and-bounded-parallel-writers.md)); its brief carries no dispatch rules, so it launches under host defaults.
- **Reviewer or voice (`reasoning`):** serves `review run` and user-requested `delegate run`; its brief says to edit no files and launch no subagents, so cheap-model misses cannot filter into every review voice. CLI platform delegates run headless with read and write access inside the optional `sandbox`; the no-edit line follows the work, not the launch mode.
- **Orchestrator:** keeps the deputy role that `SKILL.md` states (decide what evidence settles within approved scope; consult the user only at user gates) plus spec and plan authoring, submitted-change inspection, `focus` bullets, small map and integration fixes, standalone review fixes, small inline reads and edits, and inline retro note merges.

### One role-tagged dispatch-rules template

- **Template:** [`dispatch-rules.md`](../../skills/dispatch/references/templates/dispatch-rules.md) owns launch mechanics (exact `launchAs` launch, self-contained brief, await without polling, continuation, replies as claims, no-launch-tool fallback), the two-writer rule, and each role's launch permissions and write boundary. `<!-- role: ... -->` markers list the roles that keep each block: `host`, `child-orchestrator` and `explorer`; host files and `windows.md` carry the same tags, and the `windows.md` encoding block also carries `verifier`. A contract test fails on untagged rule text, so no rule drops silently.
- **Renderer:** `renderDispatchRules` (`scripts/toolkit/dispatch-rules.ts`) keeps the role's template blocks, then the same-role blocks of the platform's host file, `windows.md` on `win32` and, for `host` and `child-orchestrator`, the diagnostics rules when enabled. Lead explorer and child orchestrator briefs embed its output; writer briefs omit it. No brief tells its recipient to read a host file. `platform: null` renders the template alone.
- **Host rules at session start:** `session init` and `session reactivate` print the `host` render as `hostRules` and return `instructions` that say to follow it, so a run starts with no file read. `<session>/.state/briefs/host.md` (`# Host brief` and the same text) stays as a copy for recovery after compaction. The rules render before the host is recorded, so a render fault records no host and `session reactivate` retries both. `doctor run` returns no `instructions`.
- **Diagnostics for every verb:** with diagnostics enabled, the renderer appends [`diagnostics.md`](../../skills/dispatch/references/diagnostics.md), with absolute links, for `host` and `child-orchestrator` only, so every verb applies the retro collection rules at its final handoff. Writer, verifier and explorer briefs never carry them, because retro is an orchestrator duty. With diagnostics disabled no diagnostics bytes load; an unreadable or invalid config reads as disabled and `doctor` reports `config-invalid`. `report complete` and `worktree deliver` carry no `diagnosticsRules` field, so the rule keeps one home.
- **Lead explorers:** an explorer that the orchestrator or a child orchestrator launches is a lead and may nest one level; a nested explorer launches nothing. The explorer decides after reconnaissance, which is better informed than a flag set before any reading (the old `solo` value is removed). Nesting is a rare safety valve for one very large topic, because the orchestrator already launches one explorer per independent topic. A lead hands off only an independent sub-topic that saves more reading than a nested explorer's startup cost (its brief, rules and recon). The shared-contract coverage explorer applies only when the lead nests. A nested map explorer launches write-capable, because it writes its partial map, and a nested research explorer read-only, because it replies inline; the host and child-orchestrator rules instead launch map explorers, writers, verifiers and reply-file reviewers write-capable and research explorers read-only (Antigravity: `TypeName: self` and `research`).
- **Routing stays in `SKILL.md`:** the tier and role tables, offload thresholds and orchestrator-owned work stay there; launch mechanics and write boundaries live in the template. `SKILL.md` keeps a `Launch and continue` heading that points to `hostRules`.
- **Fix bars leave the explorer slice:** `brief fix-review-lite` reads the `code` quality slice, so explorer briefs omit the `Fix bar` and `Proportionality` lines.
- **Goldens:** `npm run maintain` regenerates one golden per brief type in `tests/fixtures/brief-golden/`, rendered from fixed inputs with placeholders for machine paths; `npm test` reports drift and names the command.
- **CLI platform delegates:** keep "launch no subagents"; the platform argument is the only preparation for later change.

### Child orchestrators for design increments

Each design increment runs in its own parent-owned session through a child orchestrator on every supported host ([child orchestrators](../../skills/dispatch/references/platforms.md#child-orchestrators)). Only `claude` child orchestrators inherit the parent's model and effort; every other host documents no inheritance, so the parent passes `--parent-model-effort <text>` and the child launches with those settings (Antigravity maps only `Model`). There is no capability handshake: a child that cannot launch agents returns `blocked`, and the parent runs that increment itself. The parent keeps the design session, user gates, every `by: "user"` record and deviation rulings; the increment session lands its own caller commit.

The parent derives each launch instead of assembling it. `session seed-increment` creates or reuses the increment session from the design session, and `brief orchestrator --increment <id>` (adding `--parent-model-effort <text>` on a host that does not inherit) writes the child brief from the design ledger and `parseDesign`; the parent passes no brief values. The parent appends `increment` records for the launch, the landed commit and walkthrough, and a block. Ready increments run as parallel child orchestrators only when their `Parallel with` and `Conflicts with` fields allow it (each admits the other and neither lists the other): `status show --resume` admits an increment beside the active ones, and both the seed and brief steps refuse `increment-unsafe` otherwise. `worktree deliver` serializes the caller commits ([ADR 0013](0013-toolkit-and-ledger.md)). A blocked increment waits for the user and never holds back an unrelated increment.

### Same-platform reasoning voices as native subagents

Every review or delegate voice whose platform equals the session host runs as a native subagent (in primary targets and reserves) with no host-CLI fallback ([native slots](../../skills/dispatch/references/platforms.md#native-slots)):

- The first `review run` or `delegate run` call returns native slot descriptors (`slot`, `provider`, `promptPath`, `replyPath`, `attempt` `<slot>#<nonce>`, `cwd`, `launchAs`) without launching CLIs. After the orchestrator launches every native slot and keeps its handle, an immediate rerun starts the CLI wave in parallel (`cliWave: "pending"`) and settles each valid reply already on disk; a final rerun serves the replies not yet on disk. Failed or `BLOCKED:` native attempts are reported with `--native-failed '<attempt>=<reason>'` and cascade to reserves, then `failed`.
- Native voices have no CLI sandbox and rely on the prompt write boundary (`replyPath` only), so rounds with a native voice snapshot and compare each review checkout before launch and after replies arrive, and report any difference in `repositoryChanges` ([review coverage](../../skills/dispatch/references/review-coverage.md#repository-changes-from-native-voices)).

### Universal topic-based continuation

One continuation rule covers every role: continue any retained agent with a concise targeted reaction when a follow-up depends on its prior reading, keeping its model, write boundary and reply rules; follow-ups return inline unless writing newly assigned paths and never overwrite an existing `replyPath`, `reportPath` or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling prior work), or for a new review round, which keeps evaluation independent across rounds. Verb-specific cycle and increment rules live in their verb guides. Dispatch defines no cache-TTL clock rule because agent cache state is unobservable and host TTLs vary.

## Consequences

- Heavy reading and mechanical work move off the lead model; same-platform voices run visibly in the host UI beside the CLI wave; checkout comparison guards native voice write boundaries without a host CLI sandbox.
- Each rule has one home, and each brief holds only the rules its recipient can apply. A maintainer edits launch text in one file and reads the result in the goldens.
- A missing or unreadable host, OS or diagnostics file fails the render closed with a `ToolError` naming the file.
