# ADR 0015: Subagent routing and single-sourced dispatch rules

- **Status**: Accepted
- **Date**: 2026-11-04
- **Updated**: 2027-01-01
- **Audience**: Maintainers
- **Absorbs**: ADR 0022 (single-sourced delegation brief)

## Context

Heavy reading, routine utility work and multi-increment designs bloat orchestrator context and token spend when run inline on the lead model. A voice on the session host's platform that runs through the host CLI is hidden from the host UI. Launch rules that live in several homes drift, and a brief then carries rules that its recipient cannot apply.

## Decision

### Capability tiers and roles

- **Cost of a turn:** Each turn of the orchestrator re-reads its whole context, so turns, more than guide bytes, drive the cost of a run. [`SKILL.md` tool loop](../../skills/dispatch/SKILL.md#tool-loop) states this once and draws the rules for independent, chained and batched calls from it.
- **Inline or launch:** The orchestrator hands work over when it expects more than about five turns of its own, because a launch, its reply and the inspection cost it about three, so a launch pays off only with some margin above that. The word "about" marks it as a guide, and the rule adds no sentence that says so, because that reads as leave to keep the work. Rejected: three turns, because a launch costs about that much itself, so the shortest handovers would save nothing. Rejected: "cheaper inline than a launch" with no measure, which did not stop long stretches of the orchestrator's own edits.
- **Routing:** [`SKILL.md` routing](../../skills/dispatch/SKILL.md#routing) holds the one tier table and offload guard inline, so every branch has it without an extra read. The orchestrator acts as the user's deputy ([ADR 0012](0012-orchestrator-user-deputy.md)). Launch mechanics and write boundaries live in the [dispatch-rules template](../../skills/dispatch/references/templates/dispatch-rules.md#write-boundaries).
- **Tiers:** `utility`, `coding` and `reasoning` are neutral on transport and permission. `utility` is fixed per host with a required `context-limit` and never falls back to coding models; the other two scale with the level.
- **Workspace edits outside `implement`:** The [base layer](../../skills/dispatch/SKILL.md#base-orchestrator-layer) permits them with explicit, non-shared paths and a check of the disk and diff.
- **Task tier:** A plan task runs on `utility` only when the planner declares it well specified and self-contained, so its cost stays off the higher tier ([ADR 0008](0008-task-based-plans-and-bounded-parallel-writers.md)). Writer briefs carry no dispatch rules, so a writer launches under host defaults.
- **Reviewers and voices are read-only by prompt:** Their prompt forbids launches, tests and builds, so cheap-model misses cannot filter into every review voice. The read-only line follows the work, not the launch mode: CLI platform delegates run headless with read and write access ([shared platform controls](../../skills/dispatch/references/platforms.md#shared-platform-controls)). The `platform` argument is the only preparation for a later change to "launch no subagents".
- **Verifiers:** Limits follow the role, not the tier ([ADR 0018](0018-verification-stage-order-and-naming.md)). A tier sets only model and cost.

### Where implement cost goes

- **Basis:** Two measurements on one Claude Code host at the list prices of January 2027. Session diagnostics of 11 implement runs ($172.1 in all) give the split by agent and by stage. Transcripts of 9 orchestrators (1,057 turns, $102.0, work after delivery included) give the split by turn. A figure marked "estimate" was not run.
- **Split:** The orchestrator costs 67% of a run, native subagents 28% and platform delegates 5%. Of the orchestrator's cost, the spec takes 23%, implementation 17%, the plan 16%, code review 13%, plan review 12%, verification 8% and the rest 11%.
- **Monitoring is not the main cost:** Turns that only wait for agents take 11% of the orchestrator's cost, and turns that wake to act on a finished agent take 8%. The balance is to await completion notices, never poll, and check results instead of progress. The rest is the orchestrator's own work, at about 190,000 tokens of context on each turn.
- **Rejected: an explorer that gathers the evidence for rulings.** It was added and then reverted. A finding usually cites its file and line (all 34 code findings and 70 of 89 plan or design findings checked), so the orchestrator opens many in one batched call, while a launch, its reply and the inspection cost about three turns and leave the report in its context. Even with the handover, the orchestrator had to open the source itself for each `MUST`, each rejection, each unclear claim and each fix of its own. Evidence reading took 5% of its cost over 18 review rounds, and only four rounds had five or more such turns.
- **Rejected: merge the landing status into the `worktree land` result.** The turn before a landing is the inspection of the delta, so the merge would skip it.
- **Rejected: merge record steps** (lint with bind, deliver with complete). Few such pairs occur, and most are already chained in one call.
- **Rejected: fuller tool replies.** No kind of reply led to the same follow-up read in more than 9 of the 1,057 turns, while every reply would grow.
- **Rejected: tighter reading rules.** The cost of tool results is spread over many kinds. The largest, repository code (7% of the orchestrator's cost) and diffs (5%), are what the orchestrator needs in order to judge the work.
- **Rejected: blocking waits.** In the one case seen, the host moved the blocked command to the background when an agent's message arrived, so the orchestrator woke anyway.
- **Rejected: earlier compaction.** It is a host setting, and the orchestrator reads its files again after each one.
- **Rejected: plan drafts by a coding-tier agent.** It saves 5% to 7% (estimate), but planning is the orchestrator's judgment, and a weaker draft costs rework.
- **Rejected: advise lower levels for small changes.** `low` drops outside voices and plan review, and the saving rests on one run.
- **Rejected: child orchestrators within one plan.** They add a layer whose checks overlap the parent's. [Design increments](#child-orchestrators-for-design-increments) use them because each is a run of its own.
- **Rejected: a cheaper orchestrator model.** This is the only large lever, about 34% of a run at equal turns (estimate), but a weaker model would then make every ruling, and the choice of host model belongs to the user.

### One role-tagged dispatch-rules template

- **One home:** [`dispatch-rules.md`](../../skills/dispatch/references/templates/dispatch-rules.md) owns launch mechanics, the two-writer rule, launch permissions, write boundaries and the fallback for an agent that cannot launch subagents. Role tags select the blocks for each recipient, and a contract test fails on untagged rule text, so no rule drops silently.
- **Renderer:** `skills/dispatch/scripts/toolkit/dispatch-rules.ts` adds the same-role blocks of the host file, `windows.md` on Windows and, when enabled, the diagnostics pointer. Host files hold only host deltas. A missing or unreadable file fails the render closed and names the file.
- **No host-file pointers:** Explorer lead and child orchestrator briefs embed the render. No brief tells its recipient to read a host file.
- **Host rules at session start:** `session init` and `session reactivate` print the `host` render as `hostRules`, so a run starts with no file read. After a compaction, `session reactivate` prints the rules again, and the modification time of the `host.md` copy marks that last recovery ([session commands](../../skills/dispatch/references/toolkit.md#session-commands)). The rules render before the host is recorded, so a render fault records no host and `session reactivate` retries both.
- **Diagnostics for every verb:** With diagnostics enabled, `host` and `child-orchestrator` get a compact pointer to the [diagnostics rules](../../skills/dispatch/references/diagnostics.md) with both read moments, the first retro note and the final handoff, so every verb adds retro notes when friction happens. The pointer states what to note as a principle, because an agent that knows only "defects" never opens the rules for a workaround or rework. Why a pointer: `hostRules` prints at every start and recovery, while the rules serve only those moments. A missing rules file still fails the render. Writer, explorer and verifier lead briefs carry no retro rules, because retro is an orchestrator duty; their reply may hold short friction lines that the orchestrator turns into notes. Disabled diagnostics loads no bytes. `report complete` and `worktree deliver` results repeat no rules, so the rule keeps one home.
- **Lite briefs read named anchors:** `brief fix-review-lite` renders only the quality-bar, review-severity and altitude anchors that its reader applies, not a quality slice.
- **Goldens:** `npm run maintain` writes one golden per brief type in `tests/fixtures/brief-golden/`, and `npm test` reports drift, so a maintainer reads the result of each edit.
- **Rejected: an agent definition for Claude Code that removes unused tools.** Tool definitions of the desktop app are a large part of the 50,000 to 58,000 tokens at the start of an agent. Claude Code gives no launch option that limits tools and documents no way for a skill to supply a definition, so each user would add a file on each computer; the file also replaces the default agent's system prompt. A plugin could carry it later.

### Explorer nesting

- **Depth:** An explorer that the orchestrator or a child orchestrator launches is an explorer lead and may launch explorers one level deep. An explorer launches nothing.
- **Explorer decides:** It decides after reconnaissance, which is better informed than a flag set before any reading. A grounding map explorer launches without `--solo`, because its scope is unknown until then.
- **`--solo`:** The orchestrator passes it only for a topic bounded before launch to named files within `readingBudget` ([ADR 0014](0014-ground-first-intent-and-evidence-based-level.md)). The brief then drops all nesting and dispatch rules and tells the explorer to finish whole, because a recipient that cannot nest needs none of them.
- **Rare:** Nesting is a safety valve for one very large topic, because the orchestrator already launches one explorer per independent topic. A lead hands off only an independent sub-topic that saves more reading than an explorer's startup cost (brief, rules, reconnaissance) ([explorer brief](../../skills/dispatch/references/templates/explorer-brief.md)).
- **One launch rule:** Host, child orchestrator and explorer lead share it: an agent that writes launches write-capable, and a research explorer launches read-only.

### Child orchestrators for design increments

- **Own session and child:** Each design increment runs in its own parent-owned session through a child orchestrator on every supported host ([increment loop](../../skills/dispatch/references/verbs/design-implement.md)).
- **Ownership:** The parent keeps the design session, user gates, every `by: "user"` record and deviation rulings; the increment session lands its own caller commit ([design implement](../../skills/dispatch/references/verbs/design-implement.md)).
- **Derived launch:** `session seed-increment` and `brief orchestrator` derive the launch from the design ledger, so the parent assembles no brief values ([toolkit](../../skills/dispatch/references/toolkit.md#brief-orchestrator)).
- **Model and effort:** The [launch rules](../../skills/dispatch/references/templates/dispatch-rules.md#launch) own inheritance. Only `claude` documents it, so on other hosts the parent passes the settings.
- **No capability handshake:** A child that cannot launch agents returns `blocked`, and the parent runs that increment itself, because the parent can run it with independent agents.
- **Parallel increments:** They run together only when their `Parallel with` and `Conflicts with` fields allow it. `worktree deliver` serializes their caller commits ([ADR 0013](0013-toolkit-and-ledger.md)). A blocked increment waits for the user and holds back no unrelated increment.

### Same-platform reasoning voices as native subagents

- **Native only:** A review or `delegate run` voice whose platform equals the session host runs as a native subagent, in primary targets and reserves ([native slots](../../skills/dispatch/references/platforms.md#native-slots) owns the flow).
- **Rejected: a host-CLI fallback for these voices.** It hides the voice from the host UI.
- **Accepted: no CLI sandbox.** Native voices rely on the prompt write boundary (`replyPath` only), so a round with a native voice compares each review checkout before launch and after the replies ([repository changes](../../skills/dispatch/references/review-coverage.md#repository-changes-from-native-voices)).
- **Host reserve waits:** A host reserve that takes over from a failed CLI voice waits until the running CLI voices finish, because only the host can launch it.
- **Malformed native replies stay open:** When a native voice writes invalid JSON, fails schema validation, or returns a blank reply (without an explicit `BLOCKED:` marker), `fanout/step.ts` quarantines `replyPath` to `.invalid-N` and keeps the round open as `native-pending` with `error: reply.reason` so the host can inspect `.invalid-N`, repair syntax back to `replyPath`, and rerun consume, or explicitly mark it with `--native-failed`. Explicit `BLOCKED:` replies keep the existing failover or reject route.
- **Rejected: stopping those voices to return earlier.** It discards their work to replace one voice; a `model` array falls back inside the wave at no such cost.

### Stage-boundary continuation and escalation

- **Rule:** The [await and continue rules](../../skills/dispatch/references/templates/dispatch-rules.md#await-and-continue) own when to continue an agent, when to launch a fresh one and what a follow-up may write. A new review round stays fresh, which keeps evaluation independent.
- **Why:** In the audited runs, each resumed idle writer cost 274k to 285k input tokens. The accepted cost is that a fresh writer reads about 5k to 15k tokens again.
- **Exception:** Verifier leads and child orchestrators continue across stages, because they own IDs and records that a new agent cannot take over.
- **Rejected: a cache-TTL clock rule.** Agent cache state is unobservable and host TTLs vary.
- **Escalation:** A failed `utility` task escalates to `coding`, because a retry on the same tier tends to repeat the miss.

## Consequences

- Heavy reading and mechanical work move off the lead model.
- Same-platform voices run visibly in the host UI beside the CLI wave; the checkout comparison guards their write boundary.
- Each rule has one home, and each brief holds only the rules its recipient can apply.
