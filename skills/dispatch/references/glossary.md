# Glossary

| Term | Meaning | Banned synonym |
| --- | --- | --- |
| dispatch | Catch-all verb (lowercase; `Dispatch` capitalized for the product) for sending or offloading work to any agent, whether a native subagent or an external platform delegate. | delegate reading, delegate work, delegated default |
| base layer | Orchestrator rules that apply to every run, with or without a verb: ground first, parallel fresh subagents, scoped writes outside `implement`. |  |
| orchestrator | Host agent that acts as the user's deputy: middle-manages native subagents and platform delegates, verifies claims and keeps decisions. | master agent |
| child orchestrator | Subagent launched by the orchestrator on every host to drive one design increment session; its model targeting follows the host file. |  |
| subagent | Native agent launched by the host agent with bounded permissions. | slave agent, sub-agent |
| utility tier | Cheapest capability tier (`utility`, fixed per host with `context-limit`) for heavy reading, grounding, triage, the verifier lead and verifiers, test cleanup, mechanical edits and plan tasks that declare `- Tier: utility`. | lowest subagent |
| coding tier | Level-scaled capability tier (`coding`) for plan tasks (the default), non-mechanical fixes and substantive code or prose edits. | write subagent |
| reasoning tier | Level-scaled capability tier (`reasoning`) for independent reviews and dispatched analysis (`review run` / `delegate run`). | read delegate |
| explorer | Utility-tier worker for research, triage and distillation, writing only its assigned map (a partial map when an explorer lead launched it) or returning an inline cited reply. | read-only delegate |
| explorer lead | Explorer that the orchestrator or a child orchestrator launches; it may launch explorers when reading exceeds the split threshold, and an explorer launches nothing. | lead explorer, nested explorer |
| utility worker | Utility-tier native worker executing assigned write-mode tasks (including test cleanup, large map corrections and mechanical fixes) within assigned paths, with no Git writes and no toolkit except `lint run` on an assigned map and the commands an assigned `inspect` scenario names, these only with `--session` on a disposable copy of the session folder, under its own folder name in the assigned copy directory, writing only there and to the assigned output path. |  |
| writer | Native worker with explicit task paths in a private worktree, or assigned paths in the base layer; Coding tier by default, Utility tier when its plan task declares `- Tier: utility`. |  |
| platform delegate | External platform agent invoked through `review run` or `delegate run` from `reasoning` (transport-agnostic: CLI today, ACP or other transports later); runs headless with read and write access, and review or analysis prompts say to work read-only, output only the reply, launch no subagents and run no test or build command. | CLI delegate, provider delegate, external delegate |
| delegate run | Toolkit action (`delegate run`) that dispatches an ad-hoc prompt to configured `reasoning` voices and collects answers in `answers.json`. |  |
| reviewer | Reasoning-tier agent evaluating a design, plan or code target against governing intent and quality criteria, reading directly and writing only `replyPath`. |  |
| voice | One configured target slot in a `review run` or `delegate run` roster, running either as a platform delegate or as a same-platform native subagent. | reasoning delegate, external voice |
| platform | Agent harness (`claude`, `agy`, `copilot`, `opencode`, `codex`) that hosts sessions or runs platform delegates. | provider CLI, provider controls |
| model provider | Upstream model provider inside a multi-provider platform (e.g., OpenCode `provider/model`). | harness provider |
| tool | CLI operation invoked by the orchestrator. |  |
| ledger | Append-only record of approvals, edits, evidence, writers and integration, stored in the session database. |  |
| session database | One `session.db` per session folder; it stores the ledger, manifest, tool-internal records and leases. Read records through `ledger query`, never the file (ADR 0025). |  |
| lease | A `session.db` row that serializes a critical section longer than one transaction: the `session`, `review:<review>` and `delegate run` claims; a same-host dead owner is taken over. |  |
| increment record | Ledger record (`increment`, phase `seeded`, `launched`, `completed` or `blocked`) in a design session that tracks one design increment session. |  |
| result file | Full output artifact named by a tool's compact stdout path. |  |
| controller capture | Frozen copy of the committed `skills/dispatch/` tree that `session controller-capture` writes under the session for a self-build. |  |
| canonical document | One of the session's five human-read documents: `spec`, `design`, `plan`, `walkthrough`, and `diagnostics` when enabled. |  |
| criterion | Checkable governing outcome. |  |
| check | Plan command that `check run` executes once, in `### Checks & Seams` (under `## Agent Details`); its evidence is keyed by command and tree, and the `contract` row counts every one. | contract command |
| verification stage | Stage that runs checks first, then runtime verification led by a verifier lead (run by `verify` and `implement`). |  |
| runtime verification | Proof from exercising delivered behaviour, planned and judged by the verifier lead. |  |
| verify type | Kind of proof, such as static checks, unit, integration or end-to-end tests, live use, visual states, edge values, permissions, performance, compatibility or instruction trial; an example for the verifier lead, never a required step. |  |
| lane | One verifier's share of a verification cycle; it may cover several verify types. |  |
| verifier lead | Utility-tier native agent that did not build the change: it plans proof from the spec and diff, runs small jobs itself, may launch verifiers, judges the evidence and returns one report and claims file, writing only under the session verification directory. |  |
| verifier | Utility-tier native worker that a verifier lead launches for one lane; it launches nothing and writes only under the cycle's verification directory. |  |
| unique issue | One distinct issue of a review, counted once across slots, rounds and generations; a finding ruled `duplicate` maps to its original, so each raiser still earns the issue. The responder-yield `Unique` column counts a row's unique issues. |  |
| exclusive issue | Unique issue that only one responder-yield row raised (`Exclusive`); `Shared` counts the unique issues another row also raised. |  |
| critical slot lower bound | The latest-ending measured slot of a review round that also has an unmeasured slot; the unmeasured slot may end later, so the round's wall is at least that span. |  |
| handoff | Delivered behavior, verification status, concerns and retained artifact paths. |  |

The [toolkit contract](toolkit.md) owns operational shapes and arguments.
