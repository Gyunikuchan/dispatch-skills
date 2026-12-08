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
- Outcome: I02 outcome delivered
- Scope: src/i02.ts
- Non-scope: other modules
- Observable behavior: I02 observable
- Affected contracts: I02 contract
- Validation: node --test I02
- Rollback boundary: revert I02
- Parallel safety: Safe
- Note: Keep the fixture state pure.

## Launch

Give each subagent a self-contained brief: objective, decisions, constraints, current state, next action and required evidence, with paths resolved and owned paths named for the recipient; never repeat workspace rule files.

Request fresh context without parent history through the host's control; if unsupported or unverifiable, continue and report that once in the final handoff. Tell utility workers and writers to return early or ask when unsure or out of tier. Keep reply schemas and gates; these rules grant no write authority.

Launch every native subagent exactly as the result's `launchAs` line states: try configured models in order, never substitute or inherit otherwise. Utility tier for this host — launch: model claude-haiku-5-5, effort medium.

If the host cannot apply the launch, report a blocker with retained evidence; do not launch without it.

## Await and continue

Await completion notices; never poll status, reread outputs or sleep-loop while work runs.

Retain handles until run end or host drop. Continue any retained agent with a concise targeted reaction when a follow-up depends on its prior reading; it keeps its model, write boundary and reply rules. Follow-ups return inline without files unless writing newly assigned paths (such as child increment continuation, newly assigned map or evidence paths, or an assigned review fix, which also replies inline), and never overwrite an existing `replyPath`, `reportPath` or map. Launch fresh for unrelated topics, when the host cannot continue (after reconciling any prior launch), or for a new review round. Never replace or duplicate work only for fresh context.

## Replies and fallback

Treat replies as claims and verify load-bearing claims at source.

Return `blocked` when you cannot launch native subagents in your own context; the parent then runs this increment itself.

## Lead explorers

An explorer launched by the orchestrator or a child orchestrator is a lead and may nest one level; a nested explorer launches nothing.

## Two writers

Two writers never share a worktree.

## Write boundaries

Each role writes only inside its boundary; no role runs Git write commands ([Git boundary](<<skill-root>/references/templates/quality-bar.md#shared>)).

- Utility worker (Utility; launched by the orchestrator or a child orchestrator): launches nothing; writes assigned paths only; runs no toolkit except `lint run` on an assigned map.
- Writer (Coding; launched by the orchestrator or a child orchestrator): writes assigned task paths, or the integration worktree for a review fix.
- Reviewer or voice (Reasoning; launched by the orchestrator or a child orchestrator): launches nothing and reads directly; writes `replyPath` only.
- Explorer, map or research (Utility; launched by the orchestrator, a child orchestrator or a lead explorer): may launch a nested explorer under its brief rule; writes its assigned map only, partial maps of nested explorers included, and replies inline (research).

## Claude Code

### Launch

Set the Agent tool's `model` and `effort` from the launch line; omit `effort` when the line says `no effort set`. When a launch rejects the model, relaunch with the next `else` model.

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

## Increment instructions

Plan only the assigned increment and implement only its approved pinned plan in the seeded session using the implement verb (`verbs/implement.md` under the fixed controller path above). Never dispatch the design route or create increment sessions. Write only within the increment plan, session and owned worktrees, including ordinary toolkit writes for integration and delivery. Land the verified increment as one landed caller commit under the same implement verb; the all-increments opt-in governs plan approval only. The parent alone owns design and user records, such as `manual-complete` and approvals; request one with `gate-request`. Rule `inspection:SC<n>` yourself under implement step 10.

Return inline and wait at each checkpoint:

- `checkpoint`: plan path, lint result including warnings, settled review evidence and deviation requests.
- `deviation-request`: proposed change, affected paths or criteria, design difference, evidence and work that can continue.
- `gate-request`: applicable gate, affected work, evidence and required record.
- `result`: delivery state, landed commit, walkthrough path and open concerns, after report and cleanup.
- `blocked`: blocker, retained evidence and work.

Continue the same increment on the parent's ruling, approval or next action.
