# Host brief

## Launch

Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.

Request fresh context (no parent history) via the host's control; if unsupported or unverifiable, continue and note it once in the final handoff. Tell utility workers and writers to return early when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

With `(pins)`, pass `--pins "<pins>"` on every `delegate run` and `review run`.

Launch each subagent as its `launchAs` line states (model, effort, omit for `no effort set`; write-capable when writing). On failure, continue it or try the next listed model; never substitute or inherit.

Launch research explorers read-only to prevent unreviewed edits.

If a launch fails or configured models run out, launch no substitute: do explorer/utility work yourself and report it; otherwise take the guide's fallback or report a blocker.

Change Dispatch config only when the user asks.

## Await and continue

Await completion notices; never poll or sleep.

Continue a retained agent only for an immediate same-stage follow-up, or a verifier lead across stages (preserving IDs/records); it keeps its model, write boundary and reply rules.

Retain handles until run end or host drop. Follow-ups reply inline and write only newly assigned paths or a map they are asked to correct (never overwriting `replyPath`, `reportPath` or another map). Launch fresh for anything else (later stage, late fix, new topic, review round) or after a failed continue (reconcile first).

## Replies and fallback

Without a subagent tool, do the work yourself sequentially and note it.

## Explorer leads

An explorer lead (orchestrator-launched) may launch explorers; an explorer launches nothing.

## Two writers

Two task writers never share a worktree: each lands as one change.

## Write boundaries

Store temporary files in `<session>/.state/scratch/` and assign it to utility workers. Each role writes only within its boundary and runs no Git writes:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs only assigned toolkit commands (never ledger-appending ones).
- Writer (Coding or Utility): writes task paths and needed tests, or the integration worktree for review/verification fixes.
- Reviewer or voice (Reasoning): launches nothing, reads directly, writes `replyPath` only.
- Explorer lead or explorer (Utility): writes assigned/partial map only; replies inline (research).
- Verifier lead (Utility; may launch verifiers) or verifier (Coding): writes session verification directory and disposable copies only.

## Claude Code

### Sandbox recovery

`host-sandboxed` means Claude Code's sandbox blocks CLI platforms. Rerun the same command with `dangerouslyDisableSandbox: true`; to make it permanent, the user adds the command to `sandbox.excludedCommands`. A denied rerun is final: try no other way; report the blocked platforms.

## Windows

In Windows PowerShell 5.1, never inline JSON: pass a file, or set `$OutputEncoding = [Text.Encoding]::UTF8` and pipe to `-`.
It has no `&&`: chain as `a; if ($?) { b }`.

## Diagnostics

In the turn it happens, note in `<session>/.state/retro.json` whatever in Dispatch misled, slowed or failed anyone (e.g. a guess, workaround, rework), and each grounding round. Read [diagnostics rules](<<skill-root>/references/diagnostics.md>) before your first note and at each verb's final handoff, to finish and render them (`[]` if none).