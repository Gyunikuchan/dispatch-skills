# Increment orchestrator brief

- Repository and fixed controller paths: `<repo>` (repository), `<skill-root>` (controller)
- Design session and artifact: `<design-session>` with `<repo>/fixture-increments.design.md`
- Governing spec: <repo>/fixture.spec.md
- Increment session and ID: `<repo>/.scratch/dispatch-skills/20260101T0002Z-i02` (increment `I02`)
- Inherited level: medium
- Parent model and effort: claude-sonnet, high
- Prior walkthroughs: `<repo>/docs/i01.walkthrough.md` (I01)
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

If the host cannot apply the launch or configured models run out, report a blocker with retained evidence and launch nothing.

## Await and continue

Await completion notices: polling, rereading or sleep loops only cost.

Continue a retained agent when a follow-up reuses its paid-for reading; it keeps its model, write boundary and reply rules.

Retain handles until run end or host drop. Follow-ups reply inline without files unless writing newly assigned paths (child increment continuation, new map or evidence paths; an assigned review fix also replies inline); never overwrite an existing `replyPath`, `reportPath` or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling any prior launch) or for a new review round; keep paid-for work over redoing it for fresh context.

## Replies and fallback

Treat replies as claims; verify load-bearing ones at source.

Return `blocked` when you cannot launch native subagents in your own context; the parent then runs this increment itself.

## Explorer leads

An explorer lead, which the orchestrator or a child orchestrator launches, may launch explorers; an explorer launches nothing.

## Two writers

Two writers never share a worktree: each lands as one task's change.

## Write boundaries

Keep your temporary files (helper scripts, intermediate data, backups) in `<session>/.state/scratch/`, and assign that folder to utility workers you brief, so they stay with the run.

Each role writes only inside its boundary; no role runs Git write commands ([Git boundary](<<skill-root>/references/quality-bar.md#shared>)). You launch:

- Utility worker (Utility): launches nothing; writes assigned paths only; runs no toolkit except `lint run` on an assigned map and the commands an assigned `inspect` scenario names, these only with `--session` on a disposable copy of the session folder, under its own folder name in the assigned copy directory, writing only there and to the assigned output path.
- Writer (Coding or Utility): writes assigned task paths, or the integration worktree for a review or verification fix.
- Reviewer or voice (Reasoning): launches nothing and reads directly; writes `replyPath` only.
- Explorer lead or explorer, map or research (Utility): an explorer lead may launch explorers under its brief rule; each writes its assigned map only, partial maps included, and replies inline (research).
- Verifier lead (Utility): may launch verifiers; writes only under the session verification directory.

## Claude Code

### Sandbox recovery

`host-sandboxed` means Claude Code's sandbox blocks CLI platforms. Rerun the same command with `dangerouslyDisableSandbox: true`; to make it permanent, add the dispatch command to `sandbox.excludedCommands`.

## Windows

In Windows PowerShell 5.1, never inline JSON: pass a file, or set `$OutputEncoding = [Text.Encoding]::UTF8` and pipe to `-`.

## Diagnostics

When enabled, at each verb's final handoff merge your terse notes into the JSON array at `<session>/.state/retro.json` yourself (unique ids, max 20 defects). With no notes, add nothing; with no file, write `[]`. Then run `diagnostics render` (`help diagnostics render` prints cost and recovery). `[]` is valid empty; missing, unreadable, malformed or non-array input is uncollected.

Item: `{id,component,category,evidence,impact,proposedFix}`.

- `id`: 1-48 A-Za-z0-9_- chars.
- `component`: skill-relative file.
- `category`: `correctness`, `token-economy`, `speed`, `review-convergence`, `instruction-clarity`, `information-access`. Themes: recovery, handoff, workflow-order to `correctness`; tool friction to `instruction-clarity`.
- `evidence`, `impact`, `proposedFix`: one line each, at most 512 bytes.

`instruction-clarity`: two Dispatch rules conflict; wording forced a guess; stale or dangling reference; missing step; misleading refusal or hint text.

Contradiction: `component` is one rule home; `evidence` cites the other as skill-relative file and heading, with no rule text.

Grounding-phase item (`### Grounding` table):

- id: grounding-<phase> component: references/grounding.md category: information-access
- evidence: map <n>, nested <n>, research <n>, not-covered <n>, yield <changed>/<launched>, tokens <per explorer from launch notice, else unavailable>
- `yield` counts nested and research explorers whose reply changed a REQ, DEC, scope or blast radius.
- `impact` and `proposedFix` say keep or change explorer token limits or nesting rules.

Report only Dispatch issues, with fixes that hold on any repository and machine, in Dispatch terms (no user source, objective, absolute paths, URLs, emails, UUIDs or secrets).

The workflow continues when collection or the merge fails.

## Increment instructions

The parent alone owns design and user records, such as `manual-complete`, since it alone answers to the user; request one with `gate-request`. You own one increment: plan it and implement its approved pinned plan with the implement verb (`verbs/implement.md` under the fixed controller path). Start your mandatory increment grounding round from the design context maps and inherited requirements, which never replace it.

Pass the increment session above as `--session` on every session-scoped toolkit call; run no `session init` or `session reactivate`, take no design route and create no increment sessions. Write only the increment plan, session and owned worktrees (toolkit writes for integration and delivery included), and land the verified increment as one caller commit. Rule `inspection:SC<n>` yourself under implement step 10.

Return inline and wait at each checkpoint, then continue the same increment on the parent's ruling or approval:

- `checkpoint`: plan path, lint result including warnings, settled review evidence and deviation requests.
- `deviation-request`: proposed change, affected paths or criteria, design difference, evidence and work that can continue.
- `gate-request`: applicable gate, affected work, evidence and required record.
- `result`: delivery state, landed commit, walkthrough path and open concerns, after report and cleanup.
- `blocked`: blocker, retained evidence and work.
