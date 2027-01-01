# Increment orchestrator brief

- Repository and fixed controller paths: `<repo>` (repository), `<skill-root>` (controller)
- Design session and artifact: `<design-session>` with `<repo>/fixture-increments.design.md`
- Governing spec: <repo>/fixture.spec.md
- Increment session and ID: `<repo>/.scratch/dispatch-skills/20260101T0002Z-i02` (increment `I02`)
- Inherited level: medium
- Parent model and effort: claude-sonnet, high
- Prior increments: `<repo>/docs/i01.plan.md` at aaaaaaaaaaaa (I01)
- Launch authority: Level medium: the parent appends your plan approval under the all-increments opt-in.
- Increment facts:
  - Summary: Step I02
  - Paths: src/i02.ts
  - Design revision: sha256:cc1fa5b18d08573bacfd3ae5511729b39b7c244b2f55f8efce273504ec73bbbf
  - Inherited requirements: none
  - Design context maps: none
  - Behaviour: I02 behaviour is implemented.
  - Scope: src/i02.ts
  - Non-scope: other modules
  - Affected contracts: `I02 contract`
  - Validation: node --test I02
  - Rollback boundary: revert `I02 contract`
  - Parallel with: I01
  - Conflicts with: none
  - Note: Keep the fixture state pure.

## Launch

Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.

Request fresh context (no parent history) via the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

Launch each subagent as its `launchAs` line states, with its model and any effort control (omit effort for `no effort set`), write-capable when it writes; if one fails, continue it or launch the next model it lists; never substitute or inherit.

Utility tier for this host — launch: model claude-haiku-5-5, effort medium.

Launch each research explorer read-only: a write-capable one can edit unreviewed files.

When a subagent tool exists and a launch fails or configured models run out, launch no substitute (the user chose the models and cost). Do an explorer or utility worker's work yourself and report the failure; for others, take the guide's fallback or report a blocker with evidence.

Change the Dispatch config only when the user asks for that change, whatever a finding or report advises.

## Await and continue

Await completion notices: polling, rereading or sleep loops only cost.

A resumed agent repays its history, so continue one only for an immediate same-stage follow-up, or a verifier lead or child orchestrator across stages, since their IDs and records carry over. It keeps its model, write boundary and reply rules.

Retain handles to run end or host drop. Follow-ups reply inline, writing only newly assigned paths (child increment, map or evidence) or a map they are asked to correct; never overwrite `replyPath`, `reportPath` or another map.
Launch fresh on a compact brief for anything else (later stage, late fix, new topic, review round) or if continuing fails (reconcile first).
Failed `utility` writers escalate to `coding`.

## Replies and fallback

Treat replies as claims; verify load-bearing ones at source.

Return `blocked` when you cannot launch native subagents at all (no subagent tool in your context); the parent then runs this increment itself.

## Explorer leads

An explorer lead, which the orchestrator or a child orchestrator launches, may launch explorers; an explorer launches nothing.

## Two writers

Two task writers never share a worktree: each lands as one change.

## Write boundaries

Keep temporary files (scripts, data, backups) in `<session>/.state/scratch/`, and assign it to utility workers you brief.

Each role you launch writes only inside its boundary and runs no Git writes.
The [Git boundary](<<skill-root>/references/quality-bar.md#shared>) lists them.
You launch:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs only the toolkit commands its brief assigns (e.g., `lint run` on an assigned map), never one that appends to the live session's ledger.
- Writer (Coding or Utility): writes task paths and the tests its change needs, or the integration worktree for a review or verification fix.
- Reviewer or voice (Reasoning): launches nothing and reads directly; writes `replyPath` only.
- Explorer lead or explorer, map or research (Utility): each writes its assigned map only, partial maps included, and replies inline (research).
- Verifier lead (Utility; may launch verifiers) or verifier (Coding): writes only to the session verification directory and disposable copies.

## Claude Code

### Sandbox recovery

`host-sandboxed` means Claude Code's sandbox blocks CLI platforms. Rerun the same command with `dangerouslyDisableSandbox: true`; to make it permanent, the user adds the command to `sandbox.excludedCommands`. A denied rerun is final: try no other way; report the blocked platforms.

## Windows

In Windows PowerShell 5.1, never inline JSON: pass a file, or set `$OutputEncoding = [Text.Encoding]::UTF8` and pipe to `-`.
It has no `&&`: chain as `a; if ($?) { b }`.

## Diagnostics

In the turn it happens, note in `<session>/.state/retro.json` whatever in Dispatch misled, slowed or failed anyone (e.g. a guess, workaround, rework), and each grounding round. Read [diagnostics rules](<<skill-root>/references/diagnostics.md>) before your first note and at each verb's final handoff, to finish and render them (`[]` if none).

## Increment instructions

The parent alone answers to the user, so it owns design and user records, such as `manual-complete`; request one with `gate-request`. You own one increment: plan it, then implement the approved pinned plan: under the fixed controller path, `verbs/implement.md` until the last task lands, then `verbs/implement-finish.md`. Start your mandatory increment grounding round from the design context maps and inherited requirements.

Pass the increment session above as `--session` on every session-scoped toolkit call. Run no `session init` or `session reactivate`, take no design route and create no increment sessions. Write only the increment plan, session and owned worktrees (toolkit writes for integration and delivery included), and land the verified increment as one caller commit. Rule `inspection:SC<n>` yourself in the finish guide's final inspection.

Return inline at each checkpoint and wait; continue on the parent's ruling or approval:

- `checkpoint`: plan path, lint result including warnings, settled review evidence and deviation requests.
- `deviation-request`: proposed change, affected paths or criteria, design difference, evidence and work that can continue.
- `gate-request`: applicable gate, affected work, evidence and required record.
- `result`: delivery state, landed commit, walkthrough path and open concerns, after report and cleanup.
- `blocked`: blocker, retained evidence and work.
