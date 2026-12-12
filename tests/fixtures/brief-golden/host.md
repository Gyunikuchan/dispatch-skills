# Host brief

## Launch

Give each subagent a self-contained brief (objective, decisions, constraints, current state, next action, required evidence) with paths resolved and owned paths named for the recipient; never repeat workspace rule files.

Request fresh context without parent history via the host's control; if unsupported or unverifiable, continue and report it once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).

Launch each subagent as its `launchAs` line states: if one fails, continue it or launch the next model the user configured for cost and capability; never substitute or inherit.

Only a child orchestrator inherits its tier.

Launch map explorers, writers, verifiers and native reviewers writing a reply file as write-capable and research explorers read-only: a read-only launch cannot write its output; a write-capable research explorer can edit unreviewed files.

If the host cannot apply the launch or configured models run out, report a blocker with retained evidence; do not launch without it.

## Await and continue

Await completion notices; never poll status, reread outputs or sleep-loop while work runs.

Retain handles until run end or host drop. Continue a retained agent with a targeted reaction when a follow-up depends on its prior reading; it keeps its model, write boundary and reply rules. Follow-ups reply inline without files unless writing newly assigned paths (child increment continuation, new map or evidence paths; an assigned review fix also replies inline); never overwrite an existing `replyPath`, `reportPath` or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling any prior launch), or for a new review round; never replace or duplicate work only for fresh context.

## Replies and fallback

Treat replies as claims and verify load-bearing claims at source.

Only when you have no tool to launch a subagent, do the work yourself and say so in your reply.

## Lead explorers

An explorer launched by the orchestrator or a child orchestrator is a lead and may nest one level; a nested explorer launches nothing.

## Two writers

Two writers never share a worktree.

## Write boundaries

Each role writes only inside its boundary; no role runs Git write commands ([Git boundary](<<skill-root>/references/templates/quality-bar.md#shared>)). The orchestrator or a child orchestrator launches:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs no toolkit except `lint run` on an assigned map.
- Writer (Coding): writes assigned task paths, or the integration worktree for a review fix.
- Reviewer or voice (Reasoning): launches nothing and reads directly; writes `replyPath` only.
- Explorer, map or research (Utility): may launch a nested explorer under its brief rule; writes its assigned map only, partial maps of nested explorers included, and replies inline (research).
- Child orchestrator (inherited tier; launched by the orchestrator): may launch Utility, Coding and Reasoning roles; writes increment session files only.

## Claude Code

### Launch

Set the Agent tool's `model` and `effort` from the launch line; omit `effort` when the line says `no effort set`.

### Child orchestrators

A child orchestrator inherits the parent's model and effort. Record parent model and effort from session metadata when exposed, otherwise unreported. Choose a native launch inheriting the main conversation model: a definition with `model: inherit`, or the documented main-conversation default when the definition and applicable overrides leave it in force. Omit invocation model and effort overrides and choose a definition without effort; on the same model Claude Code inherits session effort.

Check launch parameters, definition, environment and host overrides against [documented precedence](https://code.claude.com/docs/en/sub%2Dagents#choose-a-model). Compare parent and child values when both are exposed. If the host cannot apply the settings or reports a mismatch, report the existing launch blocker with evidence. Missing telemetry alone does not block documented inheritance. See [status fields](https://code.claude.com/docs/en/statusline#available-data) and [effort environment](https://code.claude.com/docs/en/env-vars).

### Sandbox recovery

`host-sandboxed` means Claude Code's sandbox blocks CLI platforms. Rerun the same command with `dangerouslyDisableSandbox: true`; to make it permanent, add the dispatch command to `sandbox.excludedCommands`.

## Windows

In Windows PowerShell 5.1, set `$OutputEncoding = [Text.Encoding]::UTF8` before piping non-ASCII stdin (`-`), or pass a file.

## Diagnostics

If enabled, at each verb's final handoff, merge your terse notes into the JSON array at `<session>/.state/retro.json` yourself (unique ids, max 20 defects). Without notes, add nothing; if no file, write `[]`. Then run `diagnostics render` ([cost and recovery](<<skill-root>/references/toolkit.md#diagnostics-render>)). `[]` is valid empty; missing, unreadable, malformed or non-array input is uncollected.

Item: `{id,component,category,evidence,impact,proposedFix}`.

- `id`: 1-48 A-Za-z0-9_- chars.
- `component`: skill-relative file.
- `category`: `correctness`, `token-economy`, `speed`, `review-convergence`, `instruction-clarity`, `information-access`. Themes: recovery, handoff, workflow-order to `correctness`; tool friction to `instruction-clarity`.
- `evidence`, `impact`, `proposedFix`: one line each, at most 512 bytes.

`instruction-clarity`: two Dispatch rules conflict; wording forced a guess; stale or dangling reference; missing step; misleading refusal or hint text.

Contradiction: `component` is one rule home; `evidence` cites the other as skill-relative file and heading. Quote no rule text.

Grounding-phase retro item, shown in the `### Grounding` table:

- id: grounding-<phase> component: references/grounding.md category: information-access
- evidence: map <n>, nested <n>, research <n>, not-covered <n>, yield <changed>/<launched>, tokens <per explorer from launch notice, else unavailable> `yield` counts nested and research explorers whose reply changed a REQ, DEC, scope or blast radius. `impact` and `proposedFix` say whether to keep or change explorer token limits or nesting rules.

Exclude repository, toolchain, and user-work issues. Fixes must hold on any repository and machine. Use Dispatch terms only: no user source, objective, absolute paths, URLs, emails, UUIDs, or secrets.

Collection or a failed merge is never a workflow gate.