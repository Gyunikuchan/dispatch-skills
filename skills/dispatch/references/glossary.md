# Glossary

A row says what a term is, not the rules or fields it carries: those live in the term's own reference. Add a row only for a term with a banned synonym or one that readers confuse with another.

| Term | Meaning | Banned synonym |
| --- | --- | --- |
| dispatch | Catch-all verb (lowercase; `Dispatch` capitalized for the product) for sending or offloading work to any agent, whether a native subagent or an external platform delegate. | delegate reading, delegate work, delegated default |
| base layer | Orchestrator rules that apply to every run, with or without a verb: ground first, parallel fresh subagents, scoped writes outside `implement`. |  |
| orchestrator | Host agent that acts as the user's deputy: middle-manages native subagents and platform delegates, verifies claims and keeps decisions. | master agent |
| child orchestrator | Subagent that drives one design increment session for the orchestrator. |  |
| subagent | Native agent launched by the host agent with bounded permissions. | slave agent, sub-agent |
| utility tier | Cheapest capability tier (`utility`), fixed per host rather than scaled by level. | lowest subagent |
| coding tier | Level-scaled capability tier (`coding`) for writers. | write subagent |
| reasoning tier | Level-scaled capability tier (`reasoning`) for reviewers and voices. | read delegate |
| cache rebuild | Prompt content that an agent had cached on its previous call and wrote again while its prompt did not shrink. |  |
| explorer | Utility-tier subagent that researches and distils; it writes only its assigned map or replies inline. | read-only delegate |
| explorer lead | Explorer launched by the orchestrator or a child orchestrator; only a lead may launch explorers. | lead explorer, nested explorer |
| utility worker | Utility-tier subagent that makes assigned small, mechanical or prose edits outside plan tasks. |  |
| writer | Subagent that owns a plan task's paths in a private worktree, or assigned paths in the base layer; Coding tier unless its well-specified, self-contained task declares `- Tier: utility`. |  |
| platform delegate | External platform agent invoked through `review run` or `delegate run`, whatever the transport. | CLI delegate, provider delegate, external delegate |
| delegate run | Toolkit action (`delegate run`) that dispatches an ad-hoc prompt to configured `reasoning` voices and collects answers in `answers.json`. |  |
| reviewer | Reasoning-tier agent that evaluates a design, plan or code target. |  |
| voice | One configured target slot in a `review run` or `delegate run` roster, running either as a platform delegate or as a same-platform native subagent. | reasoning delegate, external voice |
| platform | Agent harness (`claude`, `agy`, `copilot`, `opencode`, `codex`) that hosts sessions or runs platform delegates. | provider CLI, provider controls |
| model provider | Upstream model provider inside a multi-provider platform (e.g., OpenCode `provider/model`). | harness provider |
| tool | CLI operation invoked by the orchestrator. |  |
| ledger | Append-only record of approvals, edits, evidence, writers and integration, stored in the session's `session.db`. |  |
| follow-up | A delivered session that `worktree reopen` opened again for more work, which may hold only commits that the branch already has; not work that a review defers to later. |  |
| steering commit | A direct commit that the host made after a delivery and recorded in a `steering:` note, so that the next follow-up includes it. |  |
| result file | File of a tool result too large to print, named by the reply's `path`. |  |
| canonical document | One of the session's four human-read documents: `spec`, `design`, `plan` and `walkthrough` (an HTML page). |  |
| criterion | Checkable governing outcome. |  |
| cap | Last round the orchestrator may choose, fixed in round 1 from the run level; required rounds pass it. |  |
| ceiling | Highest round that a review may reach, above the cap, before the user decides. |  |
| hot unit | Code area or document section that draws a finding again in the round after an accepted finding there; `findings.json` `units` marks it. |  |
| lite review | One light check of fixes that no later full review round reads. |  |
| `Shortcut` | A deliberate limit that a writer keeps and reports as a `Shortcut:` record, with its upgrade trigger. |  |
| check | Plan command that `check run` executes, listed in `### Checks & Seams`. | contract command |
| verification stage | Stage that runs checks first, then runtime verification led by a verifier lead (run by `verify` and `implement`). |  |
| runtime verification | Proof from exercising delivered behaviour, planned and judged by the verifier lead. |  |
| verify type | Kind of proof, such as live use or edge values; an example for the verifier lead, never a required step. |  |
| host verification | Verification that the host's rule files ask for in prose. |  |
| verifier lead | Utility-tier subagent that did not build the change; it plans the proof, judges the evidence and returns one report. |  |
| verifier | Subagent that proves a share of the claims: on the utility tier for a verifier lead, or on the coding tier for rows that the lead could not prove. |  |
| handoff | Delivered behavior, verification status, concerns and retained artifact paths. |  |

The [toolkit contract](toolkit.md) owns operational shapes and arguments.
