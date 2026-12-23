# Workspaces and results

Dispatch keeps independent review and implementation inside your current agent workflow. Your host agent remains responsible for checking evidence, making rulings, and reporting the result.

## Spec, design and plan

Dispatch follows **Spec → Design (optional) → Plan → Implementation**. Each layer cites upstream decisions to keep them in one place.

| Layer | Purpose |
| --- | --- |
| **Spec** (mission brief) | Why the work matters: problem, requirements, acceptance conditions, constraints, alternatives, and your decisions. |
| **Design** (optional strategy) | Architecture, component boundaries, risks, and ordered delivery increments. Optional `Grounding leads:` carry tentative hints to increment planning. |
| **Plan** (tactics) | Concrete tasks, file ownership, prerequisites, `[SC<n>]` criteria, and the checks (commands) that prove them. |
| **Implementation** | Code and routine mechanics chosen by the implementation writers. |

The **Walkthrough** is the post-execution debrief. It records delivered behavior, file changes, verification evidence, deviations, follow-ups, and review resolutions.

- **Clarifying intent:** For `plan` and `design`, [spec authoring](../spec-authoring.md) grounds your request on problem, approach, scope, and cost/risk. It lays out 2–3 approach options with a recommendation (including the simplest worth considering, each with its trade-off, limitation and risk), asks only decisions that change scope, behavior, or risk, and skips questions when nothing is open (for the other lenses it proposes an alternative only when materially better, otherwise stating in one line why the premise holds). After you confirm the spec, Dispatch grounds the confirmed scope before writing a standalone plan or design.
- **One canonical spec:** Every work verb uses one governing spec (reusing a supplied artifact's spec or authoring one in the session folder; a review with no spec also uses the map beside the diff and labels inferred requirements). A resolved supplied spec keeps its path, including across sessions, and any stray planning output is merged into it.
- **Confirmation and approval gates:** You confirm the spec's exact contents before design or plan authoring at every level. You also approve the resulting design or plan before implementation at every level whose `plan-review` targets are not `0`; where they are `0`, Dispatch proceeds after spec confirmation and links the artifacts at handoff. For `implement`, that approval (or the spec confirmation where plan approval is skipped) covers the one local commit that delivery makes (one per increment for a design), never a push. When you approve all increments of a design, Dispatch approves each child plan for you once it lints clean, has no open escalation and passes plan review. Standalone code review adds no spec approval gate; design and plan reviewers check governing intent as part of their review.
- **Shared visibility:** Authors and reviewers read the whole spec (and authors read the same quality bar as reviewers). Writers read a spec of up to 16 KB whole; for a larger spec they read its constraints, non-goals and the requirements and decisions their task cites, and the whole spec only when their change reaches other behaviour or their task cites none. They also read the plan's shared context, their assigned task details and the context map entries that cite their task's files.
- **If intent changes mid-run:** Your host records the decision in the spec and checks its new contents. Required approvals must cover the new version; completed work and logs stay intact. See [recovery guidance](troubleshooting.md#resolve-spec-and-intent-changes).

## Who does what

Every run starts in the **base layer**: your host agent first grounds the request with explorers, then spreads independent work across parallel fresh subagents and checks their claims at the source. A verb (`design`, `plan`, `implement`, `review` or `verify`) adds its workflow only when you name it. The host draws on three configured tiers:

| Tier | Config key | Scaling | Purpose & examples |
| --- | --- | --- | --- |
| **Utility** | `utility` | Fixed per platform + `context-limit` | Checkable, self-contained work without design choices: heavy reading, grounding, triage, verification (lead and verifiers), test cleanup, small, mechanical and prose fixes, plan tasks that declare `- Tier: utility` |
| **Coding** | `coding` | Model per run level | Other edits: plan tasks (the default writer tier), coupled logic, design choices, work that failed on `utility` |
| **Reasoning** | `reasoning` | Targets per run level | Judgment that no check settles: independent reviews and dispatched analysis (`review run` / `delegate run`) |

Outside `implement`, the host may assign workspace edits to utility workers or writers with explicit non-overlapping paths, no Git write commands and no file shared between two writers; it checks the disk and diff after they return. `implement` keeps its isolated worktrees, ledger and approval gates.

- **Orchestrator (your host agent):** Dispatches work, verifies claims at source, makes rulings, and keeps user gates and spec/plan authoring.
- **Explorer lead and explorer (`utility`):** An explorer lead is the explorer that your host agent or a child orchestrator launches. It maps the codebase (writing only its assigned map and running `lint run` on it) or returns concise cited research replies, and launches explorers only when expected reading exceeds its reading budget (1 KB per 1,000 tokens of `context-limit`); an explorer launches nothing.
- **Utility worker (`utility`):** Runs assigned write-mode tasks such as [test cleanup](../templates/test-cleanup-brief.md) (on a large test diff, several workers clean file-disjoint lanes in parallel, up to `write-concurrency`), large map corrections, and small, mechanical or prose fixes inside assigned paths with no Git writes.
- **Verifier lead (`utility`) and verifier (`utility`):** A fresh verifier lead, which did not build the change, works out what could still be broken, proves it itself or through verifiers when that pays, judges the evidence and returns one report. The verifiers it launches run shared-out jobs and launch nothing. Both write proof and reports under the session's `verification/` folder and never edit product code, tests or configuration.
- **Writer (`coding`, or `utility` by task):** Implements plan tasks in isolated worktrees (or scoped base-layer edits). A task runs on `coding` unless the plan marks it `- Tier: utility` because it is well specified and self-contained; if it then fails its checks or code review, it moves to `coding`.
- **Reviewer / voice (`reasoning`):** Evaluates targets directly without launching explorers; platform delegates run headless with read and write access (inside the optional `sandbox`) and a read-only line in the prompt, and a same-platform native voice writes only its reply file (with checkout edits flagged by the round diff).

A retained agent is continued only for an immediate follow-up in the stage it worked; a later stage or a late fix gets a fresh, short brief, while a verifier lead and a child orchestrator continue across stages. A new review round launches fresh reviewers, except that a confirmation-only round resumes each source reviewer's platform delegate session where it can ([await and continue](../templates/dispatch-rules.md#await-and-continue)).

## What happens during implementation

1. **Plan & tasks:** After spec settlement and scope grounding, the plan defines tasks with owned paths, prerequisites, criteria, and checks. Ready tasks run in isolated worktrees (concurrently up to `write-concurrency`, default `5`).
2. **Integrate & check:** After each task finishes, your host agent inspects the delta and evidence, lands accepted work with one call (`worktree land`), which lands the tasks in order. The agent passes `--no-check` to skip the plan checks there unless a task not yet launched depends on a landed one.
3. **Clean up, then verify & review:** Dispatch runs every plan check once on the integrated tree, then test cleanup (parallel lanes on a large diff), then runtime verification and code review at the same time. Their accepted fixes land as one batch, review signs off first and verification second. A later fix that changes proved behaviour gets a targeted re-check. Last, each `review` criterion waits for your decision on the tree you judged; a later commit voids it. You can also waive one failing check by its exact command, which excuses it on every tree.
4. **Recover safely:** Interruptions resume from retained handles without relaunching duplicate writers, and already-delivered sources return the recorded outcome.

## Session folder

Each chat stores its primary session under `.scratch/dispatch-skills/<folder>/`:

- **Top level:** `session.db` (manifest, ledger, tool-internal records and leases; see [Inspect a session database](troubleshooting.md#inspect-a-session-database)) and human deliverables (specs, designs, plans, walkthroughs, reports, and optional `diagnostics.md`).
- **`.state/`:** Tool internals (prompts, logs, and `.state/evidence/` with `index.json`, the latest passing evidence per check command) and `.state/scratch/` for helper scripts, intermediate data, and backups.
- **Continuity:** Continuing in the same chat reuses the session folder; design runs link separate increment sessions from the primary design session. On every host, each increment runs in a child orchestrator that gets the parent's model by the host's rule (Claude Code inherits model and effort; the other hosts set them explicitly, and Antigravity maps only `Model`); a child that cannot launch agents returns `blocked` and the parent runs that increment itself.

## What Dispatch verifies

Dispatch records evidence for every plan criterion, cleans up redundant tests, verifies runtime behavior alongside code review, and runs final checks before reporting completion. Open decisions or failed checks are surfaced explicitly rather than marked complete.

Internal task and integration commits stay in Dispatch's worktrees; final delivery lands the verified source as **one local commit** on your current branch (no push or PR; see [design delivery](implement.md#design-delivery) for increments). Review with `git show`, undo with `git revert`, or restore any file from `refs/dispatch/<id>/delivered-source` with `git restore --source=refs/dispatch/<id>/delivered-source -- <path>`.

## Optional session diagnostics

When `diagnostics` is `true`, Dispatch writes a cumulative `diagnostics.md` retrospective at each verb's final handoff (or `report complete`; a design report also covers each completed increment session) with a compact executive dashboard (`Summary` with the cost of cache rebuilds, `Findings` ranked by what is at stake, `Spend & Turns` with inline share bars and User/LLM/Tool turns, `Cost drivers` with one row per host or subagent and its cost by token class, and `Review health`, which lists rounds past the cap by cause), 4 collapsed `<details>` deep-dive sections, and estimated `~$` costs (using `references/pricing.json` and any [`pricing` overrides](configuration.md#override-rates-for-cost-estimates)). Your host agent writes terse retro notes itself when friction happens, completes them at the final handoff and may use a research explorer when investigating logs or chat. A note that the report refuses is named in the command's `warning`, so the agent can repair it. With diagnostics on, every verb receives the diagnostics and retro instructions in `hostRules` (and in child orchestrator briefs) at session start and applies them as it works and at its final handoff; with diagnostics off, none of those bytes load. The report stays in the session folder and is never uploaded automatically.

<details>
<summary>How token &amp; cost measurement works</summary>

- **Platform delegate usage:** Captured CLI attempts retain reported platform usage; Dispatch reads each Claude, Codex, OpenCode, and Antigravity platform delegate's own session data (including nested subagents), falling back to reported totals if incomplete, except for a launch whose output was cut. An OpenCode read whose only gap is an unrecorded step keeps the session usage instead.
- **Host usage:** Claude Code, Codex, OpenCode, and Antigravity host transcripts measure host and native subagent tokens at any nesting depth for every host session with a diagnostics capture, each read on its own platform (OpenCode reads `opencode.db`). When verbs run in separate host sessions or switch hosts, one report adds all of them; a host session the render cannot read shows as the coverage reason `host sessions unread <n>`.
- **Unavailable metrics:** Native timing and usage recorded per Dispatch slot, and unsupported measurements, render as `—`. See [Troubleshooting](troubleshooting.md#understand-diagnostics-coverage) for measurement limits and [the toolkit reference](../toolkit.md#diagnostics-render) for cost columns.

</details>

See [Troubleshooting](troubleshooting.md) for interrupted runs, failed checks, and diagnostics coverage.
