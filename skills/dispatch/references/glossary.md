# Glossary

| Term | Meaning | Banned synonym |
| --- | --- | --- |
| base layer | Orchestrator rules that apply to every run, with or without a verb: ground first, parallel fresh subagents, scoped writes outside `implement`. |  |
| orchestrator | Host agent that acts as the user's deputy: middle-manages native subagents and delegates, verifies claims and keeps decisions. | master agent |
| subagent | Native worker launched by the host agent with bounded permissions. | slave agent, sub-agent |
| explorer subagent | Native worker on the utility tier for research, triage and distillation, writing only its assigned map file (including nested partial maps) or returning an inline cited reply (research explorer). | read-only delegate |
| utility subagent | Low-cost native worker on doctor's `utility` entry; edits assigned paths in write mode; an explorer is a utility subagent with an explorer brief. | lowest subagent |
| nested explorer | Explorer launched by a lead explorer to investigate an independent sub-topic exceeding the limit. |  |
| delegate | Provider voice from `read-delegates`, launched by `review run` or `delegate run`; CLI delegates have read-only access, native voices write only `replyPath`. |  |
| write subagent | Native worker on the level-scaled `write-subagents` tier for substantive code or prose edits. |  |
| writer | Write subagent with explicit task paths in a private worktree, or assigned paths in the base layer. |  |
| **tool** | Deterministic CLI operation invoked by the orchestrator. |  |
| **ledger** | Append-only record of approvals, edits, evidence, writers and integration. |  |
| **result file** | Full output artifact named by a tool's compact stdout path. |  |
| criterion | Checkable governing outcome. |  |
| check | Deterministic criterion or contract command executed by `check run`. |  |
| contract command | `Automated Tests` command that no criterion lists, executed by `check run` on the `contract` row. |  |
| verification stage | Two-layer stage that runs checks first and runtime verification second (run by `verify` and `implement`). |  |
| runtime verification | Second layer of the verification stage where the verifier exercises delivered behaviour at runtime. |  |
| verifier | Utility subagent executing runtime verification (and baseline checks when `checks passed` is absent) from `brief verifier`. |  |
| handoff | Delivered behavior, verification status, concerns and retained artifact paths. |  |

The [toolkit contract](toolkit.md) owns operational shapes and arguments.
