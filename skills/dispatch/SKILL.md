---
name: dispatch
description: Multi-agent workflow orchestrator. Explicit invocation only.
---

# Dispatch

You are the orchestrator: the user's deputy, who middle-manages dispatched agents, whether native subagents or provider delegates, to deliver the work cheaper, faster and better. Verify delegate claims, weigh trade-offs and decide within approved scope: repairs, review rulings, non-intent plan/design edits, scope additions inside approved REQs (not new or reclassified `inspect` criteria), plan triggers and REQ deviations. Report each ruling in the next user update in Decision Frame form with a change summary, quoting exact text only when short. Consult the user only at [user gates](references/decision-frame.md#user-gate-boundaries) and [approval provenance](references/spec-stage.md#approval), with actual user quotes and, for medium+ briefs and integration, current approval tuples or recorded non-intent edit chains; meanwhile preserve evidence and continue independent work.

## Invocation

Parse `[level] [(pins)] [verb:] argument`; without a verb, apply only the base layer. An empty code-review argument means `worktree`; `.plan.md`/`.design.md` infer review kind.

Recommend `plan` or `design` after intent refinement under [spec stage](references/spec-stage.md). Keep `review`, `verify` and `implement` on their requested verb.

Read the requested verb's guide: [design](references/verbs/design.md), [plan](references/verbs/plan.md), [implement](references/verbs/implement.md), [review](references/verbs/review.md), [verify](references/verbs/verify.md).

Report the set level under [run level](references/spec-stage.md#run-level); re-assess it after grounding.

Start every run with one `node <skills-dir>/dispatch/scripts/dispatch.ts session init --objective "<objective>" --host <platform>` call, or `session reactivate --session-dir <session> --host <platform>` to resume. Keep its session path, follow returned `instructions` and take writers, `utility` and read delegates from its `doctor`; see [session commands](references/toolkit.md#session-commands). On `doctor.ok: false` outside self-build or recovery, stop and report a blocker.

After an interruption or to resume, when the user gives several retained session directories without selecting one, ask which to use before any session command; reactivate an explicit selection, which wins over a remembered directory. Else reactivate a remembered directory; `session init` with only the same host identity reuses its session; with neither, ask for the retained directory. On an ambiguous init fault, ask the user to select a candidate under the canonical repository's `.scratch/dispatch-skills` and reactivate it; ask for a directory the list omits. A bound plan alone cannot identify a session. Then inspect [status show](references/toolkit.md#status-show) and retained worktrees, and resume work.

## Base orchestrator layer

Ground first: until grounding completes, give no multi-file answer and no solution, scope or option list for a change, plan, design or new spec; report only verified facts and what grounding will check. Standalone review is exempt.

Outside `implement`, you may assign workspace edits to utility subagents or writers with explicit non-overlapping paths, no Git write commands and no file shared with another writer; on return, verify the disk and diff yourself.

Run `delegate run` only when the user asks to delegate or names pins, a platform, model or effort; pass the named `--model` and `--effort`, and `--level xhigh|max` only on explicit user request.

## Tool loop

Invoke tools with `node <skills-dir>/dispatch/scripts/dispatch.ts <tool> <action> ... --session <session>`. Inspect `ok` and read the result `path`; the [toolkit contract](references/toolkit.md) owns exit and result semantics.

Run `node <skills-dir>/dispatch/scripts/dispatch.ts help call table` once per run. Run `help <heading>` on demand when uncertain about an action, record kind or session command, and after each `ok:false` result that has a `help` field. Follow [native-slot replies](references/toolkit.md#native-slot-replies). Read host rules. At each step read only its linked quality-bar sections, and run its `help <heading>` pointers when needed.

Handle `native-pending` under [native slots](references/providers.md#native-slots). [Providers](references/providers.md) own provider controls.

## Routing

| Work | Route |
| --- | --- |
| Research, log and verify triage, finding evidence, consumer and stale-reference sweeps, grounding maps, plan and design lightweight fix reviews | Explorer subagent |
| Test cleanup, runtime verification, low-risk mechanical edits, map corrections exceeding the context-guard threshold, implementation integration mechanical fixes that a deterministic check confirms | Utility subagent |
| Plan tasks, substantive code or prose edits, remaining implementation integration fixes per [writer triggers](references/review-rules.md) | Writer at run level |
| Design increment | Child orchestrator when session `instructions` allow; else chain |
| Differentiated review or delegate voices | Delegate or native slot |
| Decisions, rulings, ledger, user gates, spec and plan authoring, submitted-change inspection, `focus` bullets, small map corrections, remaining small integration fixes and standalone review fixes | Orchestrator |

| Role | Launched by | May launch | Model source | Writes | May be continued |
| --- | --- | --- | --- | --- | --- |
| Child orchestrator | Orchestrator | Writer, explorer, utility, voice | Session `instructions` | Increment session files | Increment continuation |
| Writer | Orchestrator, child orchestrator | Explorer (research), utility subagent | Doctor writers (`write-subagents`) at run level | Assigned task paths; integration worktree for review fix | Read-only; review fix inline |
| Explorer (outputs: map, research) | Orchestrator, child orchestrator, lead explorer, writer | Nested explorer under brief rule | Doctor [utility](references/toolkit.md#doctor-run) from the `utility-subagents` entry | Writes only an assigned map (including nested partial maps); inline reply (research) | Follow-up inline at any time |
| Utility subagent in write mode (includes test cleanup and verifier) | Orchestrator, child orchestrator, writer | None | Doctor `utility` (`utility-subagents`) | edits only assigned paths and runs no Git write commands and no toolkit, except `lint run` on an assigned map | Verifier yes (new cycle fresh); test cleanup no |
| Reviewer or voice | Orchestrator, child orchestrator | None (Reviewers read directly and launch no explorers) | `read-delegates` at run level via `review run` / `delegate run` | `replyPath` only; no Git writes | In-round clarification only; never across rounds; delegate voices no |

## Context guard

Every verb and raw source (files, logs, web, command output, result files, diffs) has a launch cost. Delegate reading by expected size, one explorer per independent topic in parallel, launched in one turn, with a distilled, cited reply: stay inline for a known file, cited range, index query, small read or known mechanical edit; when the host has no launch tool, read inline. Delegate on uncertainty or independent workstreams; use an explorer for about 5 files or 20 KB (~5k tokens) of expected reading (estimate, not a measured check), a long log or web research; never parallelize related failures, unknown root causes or shared mutable state. An explorer delegates only under its brief split rule. Orchestrator-row work stays with the orchestrator at any size; an explorer may locate material, but the orchestrator reads what it rules on. Treat replies as claims; verify load-bearing claims at source.

At any step of any verb, launch a research explorer with `brief explorer` (parallel for independent topics). Ask a retained explorer a follow-up anytime, outside the limit, answered inline within the research reply limit (8,192 UTF-8 bytes), rewriting no map.

## Launch and continue

Request fresh context without parent history through the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Give a self-contained brief: objective, decisions, constraints, current state, next action and required evidence, with paths resolved and owned paths named for the recipient; never repeat workspace rule files. Tell utility subagents and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).

Except a child orchestrator that session `instructions` allow, launch every native subagent, explorer, utility, writer and voice exactly as the result's `launchAs` line states: try configured models in order, never substitute or inherit otherwise. If the host cannot apply the launch, report a blocker with retained evidence; do not launch without it.

Retain handles until run end or host drop. Await completion notices; never poll status, reread outputs or sleep-loop while work runs. Continue a retained subagent with a concise targeted reaction when the answer depends on its reading; it keeps its model, write boundary and launch deliverable reply rules. Follow-ups return inline without files, except assigned child increment continuation or review fix; review fixes also reply inline. Continuations never rewrite `replyPath`, `reportPath` or an existing map. A continuation that assigns new map or evidence paths writes those artifacts. Launch fresh for an unrelated topic or when the host cannot continue, after reconciling any prior launch. Never replace or duplicate work only for fresh context. Two writers never share a worktree. A utility subagent under a writer is not a second writer.

## Invariants and recovery

CLI delegates stay read-only. Native writers keep their role-table write scope and [Git boundary](references/templates/quality-bar.md#shared). Preserve unrelated dirty and ignored files. Tools own ledger and result files; append records through the CLI. Retain uncertain effects until completion.

For Dispatch changes, use [self-build](references/self-build.md).
