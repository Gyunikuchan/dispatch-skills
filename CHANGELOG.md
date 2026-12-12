# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Review marks `step-back due` from round 2 when a unit that had an accepted MUST fix draws a MUST again, one round before a hot unit can; a first MUST after a SHOULD does not mark it.
- Test cleanup of a large test diff (two or more test paths that change more than 800 lines) runs in 2 to 5 file-disjoint lanes, one worker at a time, then a sweep; `worktree commit --test-cleanup-json` takes the array of lane report paths. A missing or invalid lane report relaunches that lane.
- `worktree commit --test-cleanup` and `--test-cleanup-json` no longer need `--reason`: the call derives one from the counts, and a retry reuses the header of the commit it recovers. Other commits still require `--reason`.
- `bind` accepts absolute and backslash paths inside the repository and stores them repository-relative; a path outside the repository or with a `..` segment refuses `invalid-record` and names the expected path.
- A clean caller sync keeps an `Evidence: inspect` ruling when every `Review:` path is byte-identical, and verification records keep retired claim IDs, so a later re-check neither owes nor re-emits a retired claim.
- Dispatch's agent-read prose states principles with their reasons instead of exhaustive lists, which cuts the host's per-step context, and the byte and line ceilings lock to the new sizes.

- **Breaking:** Each session keeps its tool-internal state in one SQLite database, `session.db`: the ledger, the manifest, quota records, the build cache, diagnostics captures and session, review and delegate leases. It replaces `ledger.jsonl`, `manifest.json`, `.state/lock`, the claim lock files and the `.state/quota`, `.state/build-cache.json` and `.state/diagnostics` stores; handoff files stay files. A session created before this change refuses `legacy-session` and stays unchanged; start a new session. Open `session.db` with any SQLite client to inspect it ([ADR 0025](docs/decisions/0025-session-database.md), [Inspect a session database](skills/dispatch/references/readme/troubleshooting.md#inspect-a-session-database)).
- Verbless runs ground, ask only material questions and fulfil the request under the base layer with subagents; they start no spec or verb workflow until you name a verb, and may only recommend one. `SKILL.md` drops its plan/design recommendation line, and the new-session `session init` hint now names a grounding explorer (`Ground`) instead of the Scope Round.
- Launch rules treat configured models as the user's cost and capability choice: when a model cannot start or finish for any cause, the orchestrator continues its handle or launches the next configured model, and reports a blocker when the configured models run out. Doing a subagent's work inline is limited to hosts with no launch tool. Host files drop their duplicate `else`-model relaunch sentence.
- **Breaking:** Dispatch requires Node.js `^22.23.5 || >=24.11` (latest Node 22 LTS, or Node 24 LTS and later).
- Implement skips duplicate check runs: the final `worktree land` defers its check to the step 6 `check run`, and that evidence stands when test cleanup leaves HEAD unchanged.
- **Breaking:** Removed the `solo` value of `brief explorer`; it now fails as an unknown value. Every explorer launched by the orchestrator or a child orchestrator is a lead and may nest one level; a nested explorer launches nothing. Explorer briefs also drop map-grounding text from research briefs, dangling rule names and the Fix bar and New-mechanism bar lines (`brief fix-review-lite` reads the `code` quality slice).
- Explorer briefs replace the 15-file / 60 KB shard floor with a startup-cost rule and apply the shared-contract coverage explorer only when the lead nests.
- The test-cleanup brief shows an empty `removed` example and defines `removed` as criteria whose `Check:` the cleanup left running no test, with why a wrong entry is worse than a missed one; its coverage rule now reads as one principle.
- The level rubric treats prompts, skills and other agent-read instructions as runtime behaviour, so such changes no longer fit `low`; the run-level step links the rubric where it proposes a level.
- **Breaking:** `session init` and `session reactivate` print the host-role dispatch rules plus the host, Windows and diagnostics rules as `hostRules`, write a reference copy to `<session>/.state/briefs/host.md`, and return `instructions` that say to follow `hostRules` and name that copy; a render or write fault returns `ok:false` with no `hostRules` or `instructions`. `doctor run` no longer returns `instructions`. Launch rules moved from `SKILL.md`, the writer brief renderer and the host files into the role-tagged `templates/dispatch-rules.md` ([ADR 0015](docs/decisions/0015-subagent-routing-and-dispatch-rules.md)); `SKILL.md` keeps routing and a pointer to the host brief.
- **Breaking:** Removed the `read-commands` config key; `doctor` reports it as an unrecognized key (`config-invalid`) until you delete it. Delegates no longer apply read-command allowlists.
- **Breaking:** CLI delegates run headless with read and write access and no approval prompt, instead of read-only. `sandbox` stays optional OS containment. The table lists the access change per provider:

  | Provider | `sandbox: true` before → after | `sandbox: false` before → after |
  | --- | --- | --- |
  | Claude | read-only plan mode in the OS sandbox → writes in the OS sandbox; native Windows stays `sandbox-unsupported` | read-only plan mode → unrestricted writes and shell, no OS containment (all OSes) |
  | Codex | `read-only` → `workspace-write` (no network) | `danger-full-access` → unchanged |
  | Copilot | plan mode in the sandbox → writes in the sandbox | plan mode → unrestricted writes and shell, no OS containment |
  | OpenCode | read-only agent in bubblewrap → writes in bubblewrap (working directory writable) | read-only agent → unrestricted writes and shell, no OS containment |
  | Antigravity | plan mode, `sandbox` not wired → writes, no OS containment | plan mode → writes, no OS containment |

- **Breaking:** Claude delegates need Claude Code 2.1.259 or later (`--permission-prompts`).
- **Breaking:** No provider argv denies subagents. The delegate no-subagent rule and the no-edit rule for review, analysis, and research live in the work brief only, not in mode flags.
- **Breaking:** Codex `sandbox: true` now means `workspace-write` (workspace writes, no network) instead of `read-only`. OpenCode no longer requires a read-only agent, and `sandbox: true` runs with the working directory writable in bubblewrap.
- **Breaking:** Session `doctor.coding` and `doctor.utility` list only the declared host; `doctor run` without `--host` is unchanged.
- Host and OS rules moved to `references/hosts/*.md`; session `instructions` emit one pointer sentence, launch lines use one host-neutral format, and child orchestrators run on every host without the capability handshake (a child that cannot launch agents returns `blocked`).
- **Breaking:** Renamed the three top-level tier config tables (`utility-subagents` → `utility`, `write-subagents` → `coding`, `read-delegates` → `reasoning`) and aligned `doctor` JSON fields (`writers` → `coding`, `writersByLevel` → `codingByLevel`, `readDelegates` → `reasoning`). Removed retired config-key handling (`explore-subagents`, `nativeSubagents`) so legacy keys fail standard unrecognized-key validation. Unified agent continuation in `SKILL.md` (dropping the per-role `May be continued` column and restrictions such as `test cleanup no`, while keeping fresh review rounds and write-immutability invariants).
- `brief fix-review-lite [<target>]` renders every lite review (plan, design, code and sync) from one template and one core, so a code or sync review no longer needs a hand-built `brief explorer` brief. A target is a plan or design path or a code review ID; with none, it renders the oldest owed review (sync, code, then plan or design). `status show` routes owed code lite debt as `fix-review-lite-pending` once the delivery gates pass, and its `owedLite` carries `kind`. Every note skeleton reads `kind <kind>; raised <n>; confirmed <n>; unhandled mechanism <raised>/<confirmed>; rejected <id: evidence | none>`. A hand edit to a `[GENERATED]` path no longer owes a sync lite review; regenerate it with the plan-declared command.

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
