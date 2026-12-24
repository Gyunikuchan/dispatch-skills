# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- For a plan, your agent now asks for your approval while plan review is still running, and says so. Writers wait until the review settles, fixes that keep your intent are reported to you without a second approval, and any other change asks again. `status show --resume` names the open review first, and `worktree create` refuses `plan-review-open` until it settles.
- The baseline checks now run during planning, beside plan review, and run again only when your branch moved or the plan gained a command. The new `check run --open` opens the integration checkout without running a command, so a plan's setup command can run there first.
- `implement` now runs every plan check on the integrated tree and, when fixes changed it, once more on the final tree. Affected tests cover the steps between. Delivery still needs passing evidence for every plan command.
- One wrap-up rule now applies at every level, `high` and above included: by default, no platform delegate is asked to wrap up before 15 minutes. Once 75% of all voices in a round, native ones included, have settled, a platform delegate still running is asked after a grace period; otherwise it is asked at 25 minutes. The default 8 and 12 minute caps of `low` and `medium` are gone, and `softCapMs` in a `wrapUp` entry is now optional ([Tune early wrap-up](skills/dispatch/references/readme/configuration.md#tune-early-wrap-up)).
- Writers are told to start from the source ranges that their task names and to group independent reads in one turn.
- Your agent is told to open a toolkit result file only for a value that the printed output lacks, and to issue independent calls in one turn. `session init` and `session reactivate` now ask it to reread the saved host rules only if compaction removed them, and `session controller-capture` prints `doctor: {ok: true}` instead of the full report.
- On Windows, a platform delegate stopped for passing its output limit can no longer leave a child process running.
- `implement` no longer runs a test cleanup stage: once the plan checks pass, verification and code review start at once, with no cleanup worker or extra check run. Writers now delete their own tests that miss the testing bar, and code review enforces it.
- Verification now runs the verifications that your repository's rule files ask for in ordinary prose, such as a clean implementation or rules that do not contradict each other, and reports each one. A check proved by reading that names no requirement no longer makes the outcome `partial`.
- The doctor report shows the utility tier's reading budget in KB, so your agent no longer converts the token limit itself.
- With diagnostics on, `diagnostics render` and `report complete` now name each refused retro note with its reason and the accepted form, so your agent can repair it.
- With diagnostics on, retro notes now name the rule at fault, the counted cost and the smallest fix, are written when the friction happens, and include one measured note per grounding round. The `warning` names each friction note that cites no valid Dispatch rule.
- With diagnostics on, the report lists the retro notes first, each with its proposed fix, and no longer reports that the host dominates the cost. Cost tables put the largest row first, `Phases` follows start order, the review round table shows what each round raised, what earlier fixes caused and how it was ruled, and reviews print as `code review` or `code review 2`.
- With diagnostics on, the report now flags a review that kept patching after three step-back warnings in a row, and tells your agent to rewrite the cause instead.
- Dispatch now finds the Codex CLI inside the VS Code Insiders, VS Code Server and Cursor extension, as it does for Claude. It no longer looks in the Antigravity, OpenCode and Copilot extensions, which hold no CLI.
- With diagnostics on, writers, explorers and verifier leads may report up to two lines of Dispatch friction in their replies.
- **Breaking:** Finish open sessions on the version that started them. This version refuses a review round that an earlier version left open, and reads diagnostics captures from earlier versions as corrupt. It also removes `brief test-cleanup`, `worktree commit --test-cleanup`, `--test-cleanup-json`, `--helper-cleanup` and `ledger append --cleanup`, and can no longer read a session that recorded a cleanup.
- Fixes in review: a renamed file shows both paths to reviewers, a corrupt `findings.json` always stops with `review-corrupt`, a slot that an interrupted call left open no longer hides the fallback notes of the other slots, and your agent can correct the severity of a finding from a commit-range review.
- Fixes in fix reviews: a lite fix review now sees each finding's whole defect and the ruling that accepted it, where the brief cut both at 400 bytes.
- Fixes in delivery: a commit waits for a short index lock that another program holds, a Git process that was killed no longer reads as an answer, a second run after a failed worktree creation reuses its branch, `report render` works after Git has pruned a reviewed commit, and a verification row with a misspelled requirement ID counts toward the outcome of a design increment.
- Fixes in plans and designs: a code fence that opens on a list bullet no longer hides the sections after it, a changed code fence in a change note marks the writer launch as out of date, and an edit to a `Review:` line updates the task.
- Fixes on OpenCode, Copilot and nested hosts: `session init` takes the host's own session ID. It no longer reads `CODEX_SESSION_ID`, `OPENAI_CODEX_THREAD_ID` or `ANTIGRAVITY_SESSION_ID`, and an ID that is unsafe as a file name gives a random ID and a warning.
- A delegate answer keeps its first lines when they look like tool output, such as `$ npm test` or `> build`.
- Fixes in cost data: token counts are right for resumed, retried and wrapped-up delegates, a model name that holds a local path no longer reaches a report, and an agent has the same label in every table.

## [0.9.2] - 2026-12-22

Finish any open session, including an open test cleanup, on the version that started it: some older plans and session records no longer read on this version.

- Every run grounds first with explorers, or with earlier grounding that still holds, before it answers or proposes, standalone review included.
- Verification is led by one fresh verifier lead, on the utility tier, that works out from the spec and the diff what could still break, picks the proof that fits, and returns one report. It reruns no check that already passed on the tested code. The stage is skipped only for a change that affects neither runtime behaviour nor instructions that agents or users follow.
- Your agent sends every issue it rejects back to the verifier lead in one message. If the lead still disagrees after one reply, you decide before delivery. After a fix, the same lead re-checks only what the fix touched.
- **Breaking:** The verifier no longer adds tests. It reports a missing test or static check, and a writer adds it once your agent accepts it. `brief verifier` drops `testEdits`, `--focus` and the `assignment.json` lanes, and `write-concurrency` now bounds active writers and the verifiers that a verifier lead runs at once.
- **Breaking:** A plan lists each check command once, and one check run proves them all. Plans in the old format fail lint, so write them again.
- **Breaking:** `check run` and `worktree land` reuse a passing check on the same clean tree by default. `--reuse` is removed; use `--no-reuse` to run every command.
- **Breaking:** The `model-effort:` review grant is now `upgrade-review:`, and a new `extend:` grant adds 2 rounds at the same level, model and effort.
- Plan tasks can name `Tier: utility` to run mechanical work on a cheaper model.
- When a model in a config model array fails, the next one resumes its session, so its work is kept.
- Lower token cost: shorter agent guides, review prompts and base instructions.
- Review prefers simple fixes: it rates speculative findings as contrived and resists defensive bloat.
- A design session resumes at its open design review step instead of asking for approval again.
- Diagnostics costs are more exact: nested agents and host usage count once, advisor and compaction calls count, cache writes are priced, and the report adds spend by tier and responder yield. **Breaking:** `diagnostics.json` uses a new schema, and triage reads no version 1 report.
- Fixes: a session working directory inside a worktree no longer breaks cleanup on Windows, an OpenCode step without a token record no longer discards usage, and test files are detected by naming style in any language.

## [0.9.1] - 2026-12-16

- **Breaking:** The five canonical documents are redesigned for a first-time reader: the result comes first and detail sits in folds. Plans in the old layout no longer parse, so write them again.
- **Breaking:** Design lint checks structure instead of prose: it requires `Parallel with` / `Conflicts with` fields and backticked boundary terms, and fails an increment with no requirement or a legacy `Priority` graph header.
- Lower token and tool-call cost: shorter agent guides and quality rules, smaller briefs for each mode, and one-call forms for common toolkit steps.
- Approval and code-review gates follow the configured review levels, resume and delivery use the same gate order, and an invalid `config.jsonc` is refused with its error.
- Plan, design and `implement` spec approval prompts state the delivery: one local commit (one per increment for a design) and no push.
- A review or delegate round with both a `nativeSubagentsOnly` slot and a CLI slot runs both at the same time.
- `review run` and `delegate run` name each CLI model that failed, the reason and the model that took over.
- Plans can name a repo setup command under `### Constraints`, so checks in a monorepo load the worktree's own packages ([Troubleshooting](skills/dispatch/references/readme/troubleshooting.md#common-problems)).
- Test cleanup removes tests that do not earn their place, and skips changes that touch no test.
- A run continues after context compaction through any `dispatch-*` alias.
- Fixes: an unavailable OpenCode model or a rejected login no longer reads as empty output, duplicate verifier concerns are stored once, and `worktree deliver` on Windows retries a silent Git exit.
- **Maintainers:** `npm run test:e2e` runs in about half the time.

## [0.9.0] - 2026-12-12

- **Breaking:** Each session keeps its tool-internal state (ledger, manifest, quota, build cache, diagnostics, leases) in one SQLite database, `session.db`; handoff files stay files. Sessions created before this release refuse `legacy-session`; start a new session. Open `session.db` with any SQLite client to inspect it ([ADR 0025](docs/decisions/0025-session-database.md), [Inspect a session database](skills/dispatch/references/readme/troubleshooting.md#inspect-a-session-database)).
- **Breaking:** Dispatch requires Node.js `^22.23.5 || >=24.11`.
- **Breaking:** CLI delegates run headless with read and write access and no approval prompt, instead of read-only; `sandbox` stays optional OS containment. Claude delegates need Claude Code 2.1.259 or later. The table lists the access change per provider:

  | Provider | `sandbox: true` before → after | `sandbox: false` before → after |
  | --- | --- | --- |
  | Claude | read-only plan mode in the OS sandbox → writes in the OS sandbox; native Windows stays `sandbox-unsupported` | read-only plan mode → unrestricted writes and shell, no OS containment (all OSes) |
  | Codex | `read-only` → `workspace-write` (no network) | `danger-full-access` → unchanged |
  | Copilot | plan mode in the sandbox → writes in the sandbox | plan mode → unrestricted writes and shell, no OS containment |
  | OpenCode | read-only agent in bubblewrap → writes in bubblewrap (working directory writable) | read-only agent → unrestricted writes and shell, no OS containment |
  | Antigravity | plan mode, `sandbox` not wired → writes, no OS containment | plan mode → writes, no OS containment |

- **Breaking:** Config tier tables are renamed (`utility-subagents` → `utility`, `write-subagents` → `coding`, `read-delegates` → `reasoning`), with matching `doctor` JSON fields; the `read-commands` key and retired legacy keys now fail as unrecognized keys.
- **Breaking:** `session init` and `session reactivate` print the host launch rules as `hostRules` and save a copy to `<session>/.state/briefs/host.md`; `doctor run` no longer returns `instructions`, and session `doctor` lists only the declared host ([ADR 0015](docs/decisions/0015-subagent-routing-and-dispatch-rules.md)).
- **Breaking:** `brief explorer` drops the `solo` value; every explorer is a lead that may nest one level.
- Verbless runs fulfil the request with subagents and start no spec or verb workflow until you name a verb.
- When a configured model cannot start or finish, the orchestrator moves to the next configured model and reports a blocker only when none remain.
- `brief fix-review-lite` renders every lite review (plan, design, code and sync) from one template, and `status show` routes owed code lite reviews.
- Large test cleanups run in file-disjoint lanes, test-cleanup commits no longer need `--reason`, and implement skips duplicate check runs.
- Review steps back sooner when a fixed unit draws a MUST again, and a clean caller sync keeps its inspection ruling.
- `bind` accepts absolute and backslash paths inside the repository.
- Agent-read instructions are shorter and state principles with reasons, which cuts per-step context; changes to them no longer rate as `low` level.

## [0.8.7] - 2026-12-02

- **Breaking:** `worktree deliver` lands the verified result as one caller commit per call (`--commit <message-file|->` or `--message <text>`). Delivery needs Git 2.38 or later. A moved caller is merged first and then rechecked; unstaged delivery, the record-only phase and `mode` records are removed, so sessions with such records need a new run.
- **Breaking:** `worktree submit` and `worktree integrate` are removed. `worktree land` runs both steps; `worktree continue` or `worktree abort` recover a retained conflict.
- Increment sessions of a design land their own commit; the all-increments opt-in covers plan approval only.
- Refusals name the next step (`caller-moved`, `review-ceiling`, `native-pending`) and the accepted input form (`Unknown value`, `Missing value`, `Malformed value`).
- `check run` reruns `Parallel: yes` criteria one by one after a wave changes the tree and drops empty summary segments.
- Review slots that time out in two consecutive rounds trip the dead-CLI breaker and move to their reserve.
- Diagnostics drop turn-count findings, keep turns and cost in the agent and stage tables, and quote up to three refused-call messages in the repeated-refusal finding.
- The walkthrough Runtime Proof shows a grade count line and folds the claim table when a claim failed or embeds a screenshot.
- Reference steps for implement, verify, the verifier and the child orchestrator name the required `report`, claims-record split and `source` arrays.

## [0.8.6] - 2026-11-23

- Faster, source-backed checks: deduplicated `check run` cache with `--reuse`, blocking citation gate, canonical contracts, step hints, and unified payload input.
- Clearer delegation readiness: provider probing reports delivery status before work starts, with refreshed model rates including Gemini 4 Neon.
- More consistent reviews: streamlined plan and design rounds, explicit close versus defer handling, user decisions carried to reviewers, per-round workload and timing, grouped findings, and bounded fix-check briefs.
- More reliable delivery: diagnostics usage coverage and efficiency reporting, verified diagnostics fixes, and resumed interrupted POSIX delivery.
- Refreshed guides, overview pitch, banner, and consolidated agent rules around AX/DX/UX balance and governing document layers.

## [0.8.5] - 2026-11-16

- Added runtime verification before test cleanup and the standalone verify verb.
- **Breaking:** Renamed tool action `verify run` to `check run`, plan criterion field `Verify:` to `Check:`, and evidence class `Evidence: verify` to `Evidence: check` with no compatibility aliases; `criterion-evidence` lint errors (including missing, duplicate, or unknown `Evidence:` classes, not only `Evidence: verify`) now block lint; added `check run --task`, task-scoped checks per integration, two-layer verification stage ordering, and inline verifier proof standards.
- Usage and cost reporting attributes native and delegate sessions per model and effort, with banded storage, delegate session capture, and dollar estimates over dated rate periods for latest models.
- Delivery flow orchestrates design delivery by increment, routes accepted review fixes to task writers, commits each delivered increment, runs a shared check command once per tree, and resumes stalled or capacity-limited delegates.
- Delegation controls add explorer limits, conditional nesting, unified subagent rules, config-ordered roster, host writer checks, sandbox and approval flags, and deadline and budget handling.
- Refreshed user guides, diagrams, and sample config.

## [0.8.4] - 2026-11-10

- Native subagent execution runs same-platform read delegates and size-triggered exploratory research directly within the host harness, saving tokens and speeding up grounding.
- Resilient delegate management automatically detects stalled or capacity-limited delegates and resumes sessions before failing over.
- Spec, design, and plan binding ensures review rounds and revisions maintain a verified audit chain across all planning stages.
- Per-actor context packs and strict byte budgeting prevent context bloat across multi-agent workflows.
- Plan task specifications admit optional visual aids and preview diagrams without interfering with automated linter checks.

## [0.8.3] - 2026-11-05

- Spec planning offers grounded approach options with explicit recommendations, and combines interview-style grilling and confirmation into a single user interaction.
- Code and plan reviews derive severity directly from impact and trigger criteria, providing consistent ratings and clear downgrade or override records.
- Uncompleted code review slots require whole-target coverage before delivery, ensuring thorough inspection across all review targets.
- Native subagent routing is built directly into the root skill, pairing writers with platform utility explorers to reduce orchestrator context load.
- Quality standards unify test expectations under objective retention gates (contract, defect, oracle, unique kill), keeping test suites fast and focused.
- Faster, leaner execution with fewer round-trip exchanges, event-driven task waits without polling, and reduced prompt token overhead.

## [0.8.2] - 2026-11-01

- A test cleanup stage runs after integrated checks and before the final code review. A low-cost writer deletes, merges or rewrites lower-value tests the run touched; `worktree commit --test-cleanup` records removed criteria and counts, and their pre-cleanup evidence stays valid.
- The quality bar states two test tiers: disposable implementation tests and retained tests that specify a current consumer contract.
- **Breaking:** Plan-time transient test marking, `worktree prune` and `verify run --final` are removed. `Retain:`, `Covered by:`, `Test rationale:` and `[FINAL]` are retired plan fields, and sessions with prune records need a new session.

## [0.8.1] - 2026-10-29

- Intent grounding uses native explorers and context maps to verify assumptions and requirements before selecting workflow level.
- Live review findings and concise behavioral summaries provide clear visibility into ongoing review waves.
- Canonical documents (specs, plans, walkthroughs) are streamlined and easier to read.
- Automatic retries handle transient file lock and rename issues on Windows during atomic file operations.
- Worktree cleanup reliably removes merged worktrees across platforms without leaving orphan junctions or directories.

## [0.8.0] - 2026-10-27

- Dispatch handles routine planning and delivery decisions with fewer approval pauses, while preserving user approval for intent changes, new dependencies, runtime prerequisites, and discarded work.
- Verified implementation results arrive as unstaged changes in your checkout, ready for you to inspect and commit.
- Reviews track each code revision, confirm disputed must-fix findings, and allow accepted fixes to complete beyond the normal round limit.
- Formatting-only Markdown changes preserve approvals and integrity checks. Opt-in diagnostics give clearer failure and usage reports.
- GitHub Copilot delegates use the current sandbox controls for hands-free execution.
- **Breaking:** The new toolkit and durable ledger replace the previous workflow engine. v0.7.x sessions cannot resume after upgrade; finish old runs or preserve their controller and session files first.

## [0.7.3] - 2026-10-21

- Plans, designs, reviews, and implementation share a governing mission brief, keeping delivery tied to your requirements and decisions.
- Writers check their submissions against the approved contract and receive focused updates when plans change.
- Dispatch can update itself with a stable controller and recover more reliably from quota limits, interruptions, and verification failures.
- Reviews and plans use clearer quality standards while respecting your repository's rules.

## [0.7.2] - 2026-10-15

- **Breaking:** Standalone reviews always apply and verify accepted fixes; the `--fix` option is removed.
- Reviews reject preference-only and tool-enforced findings, and check new code for existing equivalents.
- Plans must state test retention; retained tests meet a durable quality bar, and transient tests live in their own trimmable files.

## [0.7.1] - 2026-10-11

- Runs recover more reliably after interruptions or file drift, keeping applied fixes and settled review rulings.
- Opt-in diagnostics now produce a readable retrospective of each run.
- Plans, deliverables, and review history are easier to read, with complete inline reviews.
- Fixed Codex runs outside Git repositories, broken skill symlinks, and runs that could not finish after user waivers.

## [0.7.0] - 2026-10-06

- Rebuilt `dispatch` on a state-machine driver, so runs recover from interruptions more reliably and fix or revise plans without starting over.
- Task-based plans can run independent tasks in parallel, with each writer in its own isolated worktree.
- Writers follow your repository's rule files, tidy code once tests pass, and can propose plan changes when blocked instead of stopping.
- Run level and scope are double-checked during the run, and the orchestrator reports any judgment calls it made when it finishes.
- Run artifacts stay together in one session folder, and standalone reviews now see the original intent and deliverables.
- Rewritten user guide with workflow diagrams for each verb, plus opt-in diagnostics and live model list refresh.
- GitHub Copilot now loads `dispatch` and its aliases: skills no longer set `disable-model-invocation`; their descriptions limit them to explicit invocation.
- Added the `dispatch-plan` alias for `/dispatch plan`.
- **Breaking:** removed the `dispatch-plan-review` and `dispatch-design-review` aliases. Use `/dispatch review <file>.plan.md` or `<file>.design.md`; the kind is inferred.

## [0.6.1] - 2026-09-30

- Implementation runs can resolve unexpected stalls or localized test failures with fast hot fixes instead of heavy restart loops.
- Reverting changes now requires explicit user confirmation, with automatic patch backups saved before any work is discarded.
- Verification and reviews finish faster by skipping redundant checks when files have not changed and limiting re-reviews to applied must-fix items.
- Autonomous review waves run more reliably in the background, recovering smoothly from interruptions without duplicating completed reviews.

## [0.6.0] - 2026-09-29

- Plans, technical designs, and walkthroughs are easier to read and follow, with decisions from early discussions carried into reviews.
- Review and implementation runs handle findings and interruptions more reliably while using less output and fewer tokens.
- Codex can now contribute as a read-only delegate; native subagents are also available when a provider CLI cannot be used.
- Work from each chat stays together in a movable artifact folder, making handoffs and follow-up work easier to manage.

## [0.5.0] - 2026-09-25

- Unified delegation, planning, design, review, and implementation under the `dispatch` skill, while retaining familiar slash commands as compatibility aliases.
- Implementation runs need less supervision: `--drive` advances reviews and verification until a decision is needed, with faster, more focused checks and easier recovery from failures or interruptions.
- Standalone reviews are report-only by default, require `--fix` to apply accepted changes, and use finding severity to decide whether to continue.
- Added a brainstorming skill for exploring requirements before implementation.
- **Breaking:** v0.4 configs and operational skill interfaces are retired; use `/dispatch-implement` instead of `/implement-dispatch`, and upgrade OpenCode integrations to CLI v2 and the updated config format (see `config.sample.jsonc`).

## [0.4.0] - 2026-09-21

- New `dispatch-design-review` skill: large features can start from a reviewed technical design and ship in reviewed increments
- Interrupted implementation runs can resume where they left off
- More reliable implementation runs, with bounded retries and clearer failure reporting
- Quieter output and lower token use during reviews
- **Breaking:** delegated Claude and OpenCode implementation entries need an explicit `model`; update your config from `config.sample.jsonc`

## [0.3.0] - 2026-09-19

- Major overhaul of the dispatch and review pipelines: simpler flows, less noise, clearer errors, better token efficiency
- Reviews now accept both free-form prose or json reports and reach consensus more reliably
- **Breaking:** configs are no longer bundled — create yours from `config.sample.jsonc` (replaces `config.default.jsonc`)

## [0.2.0] - 2026-09-16

- Initial release of the skill suite: `dispatch`, `implement-dispatch`, `dispatch-plan-review`, `dispatch-code-review`, and the audit skills
- Dispatch tasks across Claude, Copilot, and opencode with automatic platform/model fallbacks
- Plan and code review with multiple independent reviewers and consensus gating
- Built-in test suite and pre-commit skill integrity checks
