# Host brief

## Launch

Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.

Request fresh context (no parent history) via the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

When invoked with `(pins)`, pass `--pins "<pins>"` on `delegate run` and `review run` (every round).

Launch each subagent as its `launchAs` line states, with its model and any effort control (omit effort for `no effort set`), write-capable when it writes; if one fails, continue it or launch the next model it lists; never substitute or inherit.

Only a child orchestrator takes the parent's tier: set the parent's model and any effort control explicitly, unless the host section says that it inherits them.

Launch each research explorer read-only: a write-capable one can edit unreviewed files.

When a subagent tool exists and a launch fails or configured models run out, launch no substitute (the user chose the models and cost). Do an explorer or utility worker's work yourself and report the failure; for others, take the guide's fallback or report a blocker with evidence.

Change the Dispatch config only when the user asks for that change, whatever a finding or report advises.

## Await and continue

Await completion notices: polling, rereading or sleep loops only cost.

A resumed agent repays its history, so continue one only for an immediate same-stage follow-up, or a verifier lead or child orchestrator across stages, since their IDs and records carry over. It keeps its model, write boundary and reply rules.

Retain handles to run end or host drop. Follow-ups reply inline, writing only newly assigned paths (child increment, map or evidence) or a map they are asked to correct; never overwrite `replyPath`, `reportPath` or another map.
Launch fresh on a compact brief for anything else (later stage, late fix, new topic, review round) or if continuing fails (reconcile first).

## Replies and fallback

When no subagent tool exists at all, do the work yourself, one part at a time, and say so, since no other agent checks it.

## Explorer leads

An explorer lead, which the orchestrator or a child orchestrator launches, may launch explorers; an explorer launches nothing.

## Two writers

Two task writers never share a worktree: each lands as one change.

## Write boundaries

Keep temporary files (scripts, data, backups) in `<session>/.state/scratch/`, and assign it to utility workers you brief.

Each role you launch writes only inside its boundary and runs no Git writes.
You launch:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs only the toolkit commands its brief assigns (e.g., `lint run` on an assigned map), never one that appends to the live session's ledger.
- Writer (Coding or Utility): writes task paths and the tests its change needs, or the integration worktree for a review or verification fix.
- Reviewer or voice (Reasoning): launches nothing and reads directly; writes `replyPath` only.
- Explorer lead or explorer, map or research (Utility): each writes its assigned map only, partial maps included, and replies inline (research).
- Verifier lead (Utility; may launch verifiers) or verifier (Coding): writes only to the session verification directory and disposable copies.
- Child orchestrator (inherited tier): may launch Utility, Coding and Reasoning roles; writes only what its brief assigns.

## Claude Code

### Child orchestrators

A child orchestrator inherits the parent's model and effort: omit both from the launch, and choose a definition with `model: inherit` or the main-conversation default and no effort of its own, with no environment or host override of either ([precedence](https://code.claude.com/docs/en/sub%2Dagents#choose-a-model)). Compare the parent's and child's values when the host shows both: a mismatch, or settings that the host cannot apply, is a launch blocker; missing telemetry is not. Record the parent's model and effort when session metadata shows them, else `unreported`.

### Sandbox recovery

`host-sandboxed` means Claude Code's sandbox blocks CLI platforms. Rerun the same command with `dangerouslyDisableSandbox: true`; to make it permanent, the user adds the command to `sandbox.excludedCommands`. A denied rerun is final: try no other way; report the blocked platforms.

## Windows

In Windows PowerShell 5.1, never inline JSON: pass a file, or set `$OutputEncoding = [Text.Encoding]::UTF8` and pipe to `-`.
It has no `&&`: chain as `a; if ($?) { b }`.

## Diagnostics

In the turn it happens, note in `<session>/.state/retro.json` whatever in Dispatch misled, slowed or failed anyone (e.g. a guess, workaround, rework), and each grounding round. Read [diagnostics rules](<<skill-root>/references/diagnostics.md>) before your first note and at each verb's final handoff, to finish and render them (`[]` if none).