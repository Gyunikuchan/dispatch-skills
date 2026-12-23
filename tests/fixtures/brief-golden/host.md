# Host brief

## Launch

Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.

Request fresh context (no parent history) via the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).

Launch each subagent as its `launchAs` line states, with its model and any effort control (omit effort for `no effort set`), write-capable when it writes; if one fails, continue it or launch the next model it lists; never substitute or inherit.

Only a child orchestrator takes the parent's tier: set the parent's model and any effort control explicitly, unless the host section says that it inherits them.

Launch each research explorer read-only: a write-capable one can edit unreviewed files.

If the host cannot apply the launch or configured models run out, report a blocker with retained evidence and launch nothing.

## Await and continue

Await completion notices: polling, rereading or sleep loops only cost.

Continue a retained agent only for an immediate same-stage follow-up; it keeps its model, write boundary and reply rules.

Retain handles to run end or host drop. Follow-ups reply inline, writing only newly assigned paths (child increment, map or evidence); never overwrite `replyPath`, `reportPath` or map.
Launch fresh on a compact brief for a later stage, late fix, new topic or review round, or if continuing fails (reconcile first): a resumed agent repays its history. Verifier leads and child orchestrators continue across stages for their IDs and records. Failed `utility` writers escalate to `coding`.

## Replies and fallback

Treat replies as claims; verify load-bearing ones at source.

If you cannot launch subagents, do the work yourself, one part at a time, and say so, since no other agent checks it.

## Explorer leads

An explorer lead, which the orchestrator or a child orchestrator launches, may launch explorers; an explorer launches nothing.

## Two writers

Two writers never share a worktree: each lands as one task's change.

## Write boundaries

Keep your temporary files (scripts, data, backups) in `<session>/.state/scratch/`, and assign that folder to utility workers you brief, so they stay with the run.

Each role writes only inside its boundary; no role runs Git write commands ([Git boundary](<<skill-root>/references/quality-bar.md#shared>)). You launch:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs no toolkit except `lint run` on an assigned map and the commands an assigned `inspect` scenario names, these only with `--session` on a disposable copy of the session folder, under its own folder name in the assigned copy directory, writing only there and to the assigned output path.
- Writer (Coding or Utility): writes assigned task paths, or the integration worktree for a review or verification fix.
- Reviewer or voice (Reasoning): launches nothing and reads directly; writes `replyPath` only.
- Explorer lead or explorer, map or research (Utility): an explorer lead may launch explorers under its brief rule; each writes its assigned map only, partial maps included, and replies inline (research).
- Verifier lead (Utility): may launch verifiers; writes only under the session verification directory.
- Child orchestrator (inherited tier): may launch Utility, Coding and Reasoning roles; writes only what its brief assigns.

## Claude Code

### Child orchestrators

A child orchestrator inherits the parent's model and effort. Record parent model and effort from session metadata when exposed, otherwise unreported. Choose a native launch inheriting the main conversation model: a definition with `model: inherit`, or the documented main-conversation default when the definition and applicable overrides leave it in force. Omit invocation model and effort overrides and choose a definition without effort; on the same model Claude Code inherits session effort.

Check launch parameters, definition, environment and host overrides against [documented precedence](https://code.claude.com/docs/en/sub%2Dagents#choose-a-model). Compare parent and child values when both are exposed. If the host cannot apply the settings or reports a mismatch, report the existing launch blocker with evidence. Missing telemetry alone does not block documented inheritance. See [status fields](https://code.claude.com/docs/en/statusline#available-data) and [effort environment](https://code.claude.com/docs/en/env-vars).

### Sandbox recovery

`host-sandboxed` means Claude Code's sandbox blocks CLI platforms. Rerun the same command with `dangerouslyDisableSandbox: true`; to make it permanent, add the dispatch command to `sandbox.excludedCommands`.

## Windows

In Windows PowerShell 5.1, never inline JSON: pass a file, or set `$OutputEncoding = [Text.Encoding]::UTF8` and pipe to `-`.

## Diagnostics

Note Dispatch defects in the JSON array `<session>/.state/retro.json` (max 20 items, unique ids). Add a note in the turn the friction happens, beside other calls, because compaction loses it. At each verb's final handoff complete the notes, write `[]` when no file exists, then run `diagnostics render` (`help diagnostics render`).

Item: `{id,component,rule,category,evidence,impact,proposedFix}`; each text one line, at most 512 bytes.

- `id`: 1-48 A-Za-z0-9_- chars.
- `component`: shipped skill-relative file whose change prevents the problem, even if a test or command showed it.
- `rule`: the shipped rule that covers the case, as `<file>.md#<heading>`; `none` when a search finds no such rule or only a toolkit check covers it.
- `category`: `correctness`, `token-economy`, `speed`, `review-convergence`, `instruction-clarity`, `information-access`.
- `evidence`: what the rule should cause and what happened; name a covering check. For a conflict cite both rules.
- `impact`: counted cost (e.g. turns, minutes).
- `proposedFix`: smallest edit. For an existing rule or check, say why it failed and change it, because a second one does not repair the first. A mechanical fault gets a toolkit check, not prose.

Note script faults; conflicting, stale, missing or guessed rules; misleading refusals; unavailable information; workarounds; user corrections of Dispatch; slow or repeated work; late findings; rules that cost more than they save; `Dispatch friction` lines.

Add one item per grounding round (request, scope, increment): id `grounding-<phase>`, component `references/grounding.md`, category `information-access`, evidence `changed <n>, missed <n>, host <model>, explorer <model>; <main fact>`. It takes no `rule`. `changed` counts facts that altered a REQ, DEC, scope or plan; `missed`, facts a later step found wrong or absent in the round's result, without the items the result listed as not covered. `impact` and `proposedFix` say what the main fact changed or suggests.

Report only Dispatch issues, with fixes that hold on any repository, and no user source, objective, absolute paths, URLs, emails, UUIDs or secrets. Collection failures never stop the workflow.