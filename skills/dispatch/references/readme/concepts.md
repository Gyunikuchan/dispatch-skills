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

The **Walkthrough** is the post-execution debrief for people: one HTML page with what changed and why, its proof, the risks and what to check ([the walkthrough page](implement.md#the-walkthrough-page)).

- **Clarifying intent:** For `plan` and `design`, [spec authoring](../spec-authoring.md) grounds your request on problem, approach, scope, and cost/risk. When a decision is open and your host has `grilling`, it first questions you with it, before it shows any option or writes the spec; otherwise it asks once, when you confirm the spec. When the request is ambiguous or a real trade-off exists, it lays out two or three approaches with a recommendation (the simplest viable one first, each with its trade-off, limitation and risk); a clear request with one viable approach states that approach and why. It asks only decisions that change scope, behavior, or risk, and skips questions when nothing is open. When Dispatch asks you to confirm the spec, it starts grounding that scope while you read; it writes a standalone plan or design only after you confirm, and updates that grounding if your reply changes the spec.
- **One canonical spec:** Every work verb uses one governing spec (reusing a supplied artifact's spec or authoring one in the session folder; a review with no spec also uses the map beside the diff and labels inferred requirements). A resolved supplied spec keeps its path, including across sessions, and any stray planning output is merged into it.
- **Confirmation and approval gates:** You confirm the spec's exact contents before design or plan authoring at every level. You also approve the resulting design or plan before implementation at every level whose `plan-review` targets are not `0`; where they are `0`, Dispatch proceeds after spec confirmation and links the artifacts at handoff. For `implement`, that approval (or the spec confirmation where plan approval is skipped) covers the one local commit that delivery makes (one per increment for a design), never a push. When you approve all increments of a design, Dispatch approves each child plan for you once it lints clean, has no open escalation and passes plan review. A plan's approval is asked while its review still runs and covers later fixes that keep your intent, which are reported to you; writers wait for the review to settle, and a design is approved after its review. Standalone code review adds no spec approval gate; design and plan reviewers check governing intent as part of their review.
- **Shared visibility:** Authors and reviewers read the whole spec (and authors read the same quality bar as reviewers). Writers read a spec of up to 16 KB whole; for a larger spec they read its constraints, non-goals and the requirements and decisions their task cites, and the whole spec only when their change reaches other behaviour or their task cites none. They also read the plan's shared context, their assigned task details and the context map entries that cite their task's files.
- **If intent changes mid-run:** Your host records the decision in the spec and checks its new contents. Required approvals must cover the new version; completed work and logs stay intact. See [recovery guidance](troubleshooting.md#resolve-spec-and-intent-changes).

## Who does what

Every run starts in the **base layer**: your host agent first grounds the request with explorers, then spreads independent work across parallel fresh subagents and checks their claims at the source. A verb (`design`, `plan`, `implement`, `review` or `verify`) adds its workflow only when you name it or ask Dispatch to apply the result of an open plan or design run. The host draws on three configured tiers:

| Tier | Config key | Scaling | Purpose & examples |
| --- | --- | --- | --- |
| **Utility** | `utility` | Fixed per platform + `context-limit` | Checkable, self-contained work without design choices: heavy reading, grounding, triage, verification (lead and verifiers), small, mechanical and prose fixes, plan tasks that declare `- Tier: utility` |
| **Coding** | `coding` | Model per run level | Other edits: plan tasks (the default writer tier), coupled logic, design choices, work that failed on `utility`, claims that the verifier lead could not prove |
| **Reasoning** | `reasoning` | Targets per run level | Judgment that no check settles: independent reviews and dispatched analysis (`review run` / `delegate run`) |

Outside `implement`, the host may assign workspace edits to utility workers or writers with explicit non-overlapping paths, no Git write commands and no file shared between two writers; it checks the disk and diff after they return. `implement` keeps its isolated worktrees, ledger and approval gates.

- **Orchestrator (your host agent):** Dispatches work, verifies claims at source, makes rulings, and keeps user gates and spec/plan authoring.
- **Explorer lead and explorer (`utility`):** An explorer lead is the explorer that your host agent or a child orchestrator launches. It maps the codebase (writing only its assigned map and running `lint run` on it) or returns concise cited research replies, and launches explorers only when expected reading exceeds its reading budget (1 KB per 1,000 tokens of `context-limit`); an explorer launches nothing.
- **Utility worker (`utility`):** Runs assigned write-mode tasks such as large map corrections and small, mechanical or prose fixes inside assigned paths with no Git writes.
- **Verifier lead (`utility`) and verifier (`utility`, or `coding` for claims the lead could not prove):** A fresh verifier lead, which did not build the change, lists what needs proof, proves it itself or through parallel verifiers, judges the evidence and returns one report. A verifier launches nothing. Both write proof and reports under the session's `verification/` folder and never edit product code, tests or configuration.
- **Writer (`coding`, or `utility` by task):** Implements plan tasks in isolated worktrees (or scoped base-layer edits). A task runs on `coding` unless the plan marks it `- Tier: utility` because it is well specified and self-contained; if it then fails its checks or code review, it moves to `coding`.
- **Reviewer / voice (`reasoning`):** Evaluates targets directly without launching explorers; platform delegates run headless with read and write access (inside the optional `sandbox`) and a read-only line in the prompt, and a same-platform native voice writes only its reply file (with checkout edits flagged by the round diff).

A retained agent is continued only for an immediate follow-up in the stage it worked; a later stage or a late fix gets a fresh, short brief, while a verifier lead and a child orchestrator continue across stages. A new review round launches fresh reviewers, except that a confirmation-only round resumes each source reviewer's platform delegate session where it can ([await and continue](../templates/dispatch-rules.md#await-and-continue)).

## Session folder

Each chat stores its primary session under `.scratch/dispatch-skills/<folder>/`:

- **Top level:** `session.db` (tool records; see [Inspect a session database](troubleshooting.md#inspect-a-session-database)) and human deliverables (specs, designs, plans, walkthroughs, reports, and optional `diagnostics.md`).
- **`.state/`:** Tool internals (prompts, check logs in `.state/evidence/`, large tool results) and `.state/scratch/` for helper scripts, intermediate data, and backups.
- **Continuity:** Continuing in the same chat reuses the session folder; design runs link separate increment sessions from the primary design session. On every host, each increment runs in a child orchestrator that gets the parent's model by the host's rule (Claude Code inherits model and effort; the other hosts set them explicitly, and Antigravity maps only `Model`); a child that cannot launch agents returns `blocked` and the parent runs that increment itself.

## What Dispatch verifies

Dispatch records evidence for every plan criterion, runs the plan checks, then verifies runtime behavior alongside code review, and confirms that proof is current before delivery. Open decisions or failed checks are surfaced explicitly rather than marked complete.

Internal commits stay in Dispatch's worktrees; you get **one local commit**, never pushed, and more for each [change after delivery](implement.md#change-something-after-delivery). [Implement](implement.md#what-happens) covers the steps, delivery checks, undo and [design increments](implement.md#design-delivery).

## Optional session diagnostics

Every session records, with `diagnostics` on or off, what cannot be recovered later: the times and outcomes of toolkit calls, host session ids, platform delegate usage, the roles of launched agents, and the Dispatch build and configuration. Recording costs no tokens, and the records stay in the session folder. The [walkthrough page](implement.md#the-walkthrough-page) shows cost and time from them.

The setting adds the report, the retro notes and their instructions, and the stored text of refused calls. When `diagnostics` is `true`, Dispatch writes `diagnostics.md` and `diagnostics.json` for the whole session at each verb's final handoff (or `report complete`; a design report also covers each completed increment session). Both stay in the session folder and are never uploaded automatically.

- **For agents:** `diagnostics.md` is a short digest: what the run cost, what was unusual, the likely causes and what to fix. `diagnostics.json` holds every row behind it. To read a run yourself, use the [walkthrough page](implement.md#the-walkthrough-page).
- **Cost estimates:** estimates use Copilot billing telemetry or list prices, with [`pricing` overrides](configuration.md#override-rates-for-cost-estimates). They do not show account charges.
- **Host retro notes:** your host agent writes terse notes when friction happens, completes them at the final handoff, and may use a research explorer when investigating logs or chat. A refused note is named in the command's `warning` so the agent can repair it.
- **No tokens when off:** with diagnostics on, `hostRules` (and child orchestrator briefs) carry only a short pointer that says when to read the diagnostics and retro instructions: before the first note and at each final handoff. With diagnostics off, none of those bytes load.
- **Sharing:** to report a problem with Dispatch, send the maintainer the two files ([what they hold](troubleshooting.md#share-a-diagnostics-report)).

<details>
<summary>How token &amp; cost measurement works</summary>

- **Platform delegate usage:** Captured CLI attempts retain reported platform usage; Dispatch reads each Claude, Codex, OpenCode, and Antigravity platform delegate's own session data (including nested subagents), falling back to reported totals if incomplete, except for a launch whose output was cut. An OpenCode read whose only gap is an unrecorded step keeps the session usage instead.
- **Host usage:** Claude Code, Codex, OpenCode, and Antigravity host transcripts measure host and native subagent tokens at any nesting depth for every host session that ran a recorded toolkit call, each read on its own platform (OpenCode reads `opencode.db`). When verbs run in separate host sessions or switch hosts, one report adds all of them; a host session the render cannot read shows as the coverage reason `host sessions unread <n>`.
- **Unavailable metrics:** Native timing and usage recorded per Dispatch slot, and unsupported measurements, render as `—`. See [Troubleshooting](troubleshooting.md#understand-diagnostics-coverage) for common gaps and the [diagnostics report format](../diagnostics-format.md) for every limit.

</details>

See [Troubleshooting](troubleshooting.md) for interrupted runs, failed checks, and diagnostics coverage.
