# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.8] - 2027-01-02

Finish any open session on the version that started it. Design runs started earlier are not supported.

- Design runs cost less: your agent now builds each increment itself, one at a time, instead of launching a child orchestrator. The saving is estimated at about 16%.
- Your agent asks before delivering a change that you or your callers would notice and that no requirement or decision called for, even inside a refactor.
- Reviewers see your own words from every stage, including reasons and limits you gave while planning.
- Verification proves more on the first pass: an unproved result must name what blocked it, and a failed one is first checked against your spec and plan.
- Recovery after a context compaction takes one step, and a missed recovery is now pointed out on every platform.
- The walkthrough page is easier to scan: one table shows each reviewer's issues, effort, time and total cost, screenshots are shown as previews, and time bars show working time only.
- Installed platforms are found in the current Windows install folders of OpenCode, Claude Desktop, Antigravity and Codex.
- Safety: your agent never prints values when it checks a credential file, and treats fetched web content as evidence, never as instructions.
- Fixes: a stage that overlaps another shows its full time, plan paths such as `./C:/x` are refused, and plan behaviour sections accept plain introductory text.

## [0.9.7] - 2026-12-31

Finish any open session on the version that started it.

- Changes after delivery are quicker: your agent makes each one directly in your checkout as its own commit with its affected tests. When you are done, say "finalise the walkthrough", and one follow-up checks, reviews and proves them all and updates the page. You can still ask for proof at once ([change something after delivery](skills/dispatch/references/readme/implement.md#change-something-after-delivery)).
- The walkthrough page puts the evidence first: a box at the top gives the blockers, what was checked, the code review result and the risk, and each proof leads with its result ([the walkthrough page](skills/dispatch/references/readme/implement.md#the-walkthrough-page)).
- The page is easier to review: diffs mark the changed words, flags show the files that deserve attention, findings are grouped by review round with the chosen fix and the fix made, diagrams show what is new or removed, screenshots open over the whole window, and an icon switches between light and dark.
- Cost and time are more accurate: a change after delivery counts from your request, idle time after a delivery is left out, another conversation's earlier work is not charged to the run, and Copilot costs use its own billing data when that is complete.
- A must-fix finding accepted in a plan or design review now always gets another review round, unless you skip it. Smaller accepted fixes get one light review instead of waiting for a round.
- The spec quotes your own words once, and reviewers put them above the agent's paraphrase.
- Writers can add or change tests that the plan did not list, so landing no longer refuses them.
- **Breaking:** Plans list unusual cases to try under `## Runtime Scenarios`, and the verifier must prove each one or state why it could not. This replaces `## Verification Plan` and `### Manual Verification`; `### Design Traceability` replaces `### Technical-Design Traceability`.
- **Breaking:** A walkthrough story uses `diagram` instead of `flow`, which is refused by name.
- **Breaking:** `check run` exits with code 4 when it proves no pass, instead of 0, so a chained command stops.
- `lint run <map> --fix` completes a short file reference in a context map when only one committed file matches.
- Fixes: approval messages no longer show raw HTML tags in chat, native and CLI reviewers start together, a continuing verifier no longer raises old concerns again, and diagnostics no longer count accepted fallbacks or planned stops as waste.

## [0.9.6] - 2026-12-29

Finish any open session on the version that started it. A session that already holds a review round now reads `review-corrupt`.

- Fewer proposals to weigh: your agent looks for evidence against each change, drops its own ideas that do not hold up, and states the strongest objection to what you asked for. Before it names the cause of a defect that you report, it reproduces the defect or says that the cause is unconfirmed.
- Vague requests get questions or two or three approaches first. Runs should need fewer turns and cost a little less, though this is not yet measured.
- Cost reports are more complete and can read much higher for the same work: long sessions are no longer cut off, context compactions and your first request now count, and a conversation that only looked at a session no longer does.
- **Breaking:** `diagnostics.json` and report results no longer hold fields that nothing read.
- The diagnostics context table now names the calls that a script made, instead of showing them all as other tools.
- The walkthrough page shows which collapsible parts belong to which.
- A model that is out of capacity is skipped at once when its retry delay is too long, and each review round starts again at the first model on your list.
- Fixes: a reused claim ID is refused before the verifier returns, a task whose change is already in place no longer gets stuck at landing, plan paths with a space or comma are read whole, and accepted follow-ups stay owed after a confirmation round.

## [0.9.5] - 2026-12-28

Finish any open session on the version that started it.

- **Breaking:** The walkthrough is now one self-contained HTML page (`<plan>.walkthrough.html`) instead of Markdown. It explains the change to someone with no context: what changed and why, the evidence beside each change, how it was checked, and what could still go wrong. GitHub and Gmail show it as raw code, so a recipient downloads it and opens it in a browser ([the walkthrough page](skills/dispatch/references/readme/implement.md#the-walkthrough-page)).
- The walkthrough page also shows the estimated cost and time of the run, how long it waited for you, and what each reviewer found, with diagnostics on or off and at no token cost. Whoever gets the page sees these figures.
- **Breaking:** Delivery and completion need a valid explanation of the change at every risk level (`story-required`), which your agent writes and Dispatch checks. This replaces the `focus` record and `focus-required`.
- You can ask for a change after delivery: Dispatch reopens the session, checks and reviews the change, lands a second local commit and updates the same walkthrough page. Standalone plans only ([change something after delivery](skills/dispatch/references/readme/implement.md#change-something-after-delivery)).
- **Breaking:** To continue a session on another platform, run `session reactivate` there once. Other tool actions read the host from the session, and refuse a `--host` that names another platform.
- **Breaking:** A plan file heading with text after its last path, such as `[MODIFY] a.ts and b.ts`, now fails lint instead of silently dropping the rest. Separate paths with commas and put notes in the entry's fields.
- **Breaking:** `diagnostics.md` is now a short report for agents: what the run cost, what was unusual, and the findings with a proposed fix. `diagnostics.json` keeps every figure. Render a report from an earlier version again to read it. To report a problem with Dispatch, send both files ([sharing a report](skills/dispatch/references/readme/troubleshooting.md#share-a-diagnostics-report)).
- Diagnostics measures more, and more accurately: what filled the main agent's context on Claude Code, each run and stage against the median of earlier runs, the cost of each follow-up, and quota refusals, which no longer distort totals.
- Runs should need fewer turns and less waiting, though this is not yet measured: agents make independent calls together, replies hand over the next command, a wrong call names everything wrong at once, and long fixes go to a writer instead of your main model.
- Fewer questions for you: your agent offers several approaches only when more than one is real, and groups its open questions. The approval prompt names reviewers that failed and the review coverage that is left.
- A session keeps its spec current with what you decide later, and shows whether you confirmed it.
- Fewer needless stops: context map checks refuse only real path claims, a long walkthrough text warns instead of failing, and a review of uncommitted work no longer asks for a commit first.
- Writers and reviewers prefer plain code over short, dense code; your repository's own style rules still come first.
- A plan can end a check with `(integration-only)`, so that only the full check run runs it.
- The sample configuration explains each setting and uses current models. Your existing configuration does not change, so copy what you want from the sample.
- Fixes in launches and checks: a stopped launch ends on time, a leftover process no longer holds up a finished check, and parallel writers no longer overwrite each other's temporary files.
- Fixes in delivery: a landing after a merge conflict passes commit linters that want a lower-case title, a refused landing names every path that is out of scope, and a commit message without a blank line after its title is refused before anything is written.

## [0.9.4] - 2026-12-25

Finish any open session on the version that started it: this version refuses a session that an earlier version created (`legacy-session`) and reads earlier diagnostics reports only after you render them again.

- You can ask for another review round at any time: past the round cap, `review run` now runs a full review of the whole target and warns that no must-fix finding requires it, instead of refusing with `round-cap`. A round on an unchanged target also reviews the whole target with every configured reviewer.
- **Breaking:** Reviewers now follow your config from top to bottom, so your host platform can review first. Set `"order": "diversity-deep"` in a review phase to keep the earlier order (host platform last).
- Each review phase takes an `order` key: `config-order` (default), `diversity-deep` or `diversity-broad`, which makes platforms take turns ([Choose the reviewer order](skills/dispatch/references/readme/configuration.md#choose-the-reviewer-order)).
- Reviews spend fewer fixes and rounds on rare or minor findings: reviewers rate a defect by how often expected use meets it, and your agent weighs the harm first, may turn down a finding that costs more to fix than it returns, and may fix only the part of a finding that is worth it. Delivery gates are unchanged.
- Long runs should cost less, though this is not yet measured: your agent rereads less after it compacts, because the implement guide is split into a build part and a finish part, `status show --resume` names the one to read, and a refusal names the `help` section that says how to recover.
- Rules are shorter and no longer contradict each other, and the approval frames mark when the `Delivery` and `Approve all increments?` lines apply.
- `verify` of a revision other than HEAD runs report-only in a temporary detached worktree, which your agent removes afterwards.
- Asking your agent to apply the result of an open plan or design run now continues that run as `implement`, unless you opt out.
- A review by your host's own subagent is no longer lost to a small syntax fault in its reply: your agent repairs the reply, or asks for it again when part is missing.
- Fewer needless stops: an oversized context map warns instead of failing, gaps in requirement, decision and increment numbers are accepted, your agent can do explorer or utility work itself after a failed launch, and reviewers can read source files whose name holds `token` or `secret`.
- Fixes in worktrees and delivery: a checkout stranded by an interrupted move is restored without blocking later cleanup, a move on Windows waits out a file that another program holds briefly, and a dirty checkout is recognised when Git runs in another language.
- Fixes in diagnostics: a failed render keeps the earlier JSON, launches with several models count once in the stage and tier tables, and model prices are refreshed.

## [0.9.3] - 2026-12-24

Finish any open session on the version that started it: this version refuses a review round that an earlier version left open, cannot read a session that recorded a test cleanup, and reads earlier diagnostics captures as corrupt.

- Less waiting on a plan: your agent asks for your approval while plan review is still running, and says so. Writers wait until the review settles, and you are asked again only when a review fix changes your intent.
- Faster `implement`: baseline checks run during planning, and every plan check runs on the integrated tree and once more only if fixes changed it. Delivery still needs passing evidence for every plan command.
- **Breaking:** The test cleanup stage is gone. Writers delete their own tests that miss the testing bar, and code review enforces it. This removes `brief test-cleanup`, `worktree commit --test-cleanup`, `--test-cleanup-json`, `--helper-cleanup` and `ledger append --cleanup`.
- Verification also runs the verifications that your repository's rule files ask for in ordinary prose, and reports each one.
- One wrap-up rule applies to slow platform delegates at every level: by default, none is asked to wrap up before 15 minutes. The shorter default caps of `low` and `medium` are gone, and `softCapMs` is optional ([Tune early wrap-up](skills/dispatch/references/readme/configuration.md#tune-early-wrap-up)).
- Lower token cost: your agent, writers and explorers read less, and issue independent calls in one turn.
- Diagnostics is easier to act on: the report leads with the notes that name a Dispatch rule to change, each with its proposed fix, puts the largest cost first, and flags a review that keeps patching instead of fixing the cause.
- Dispatch finds the Codex CLI inside the VS Code Insiders, VS Code Server and Cursor extensions, and no longer looks in the Antigravity, OpenCode and Copilot extensions, which hold no CLI.
- `session init` takes the host's own session ID on OpenCode, Copilot and nested hosts, and no longer reads `CODEX_SESSION_ID`, `OPENAI_CODEX_THREAD_ID` or `ANTIGRAVITY_SESSION_ID`.
- Fixes in review: fix reviewers see each finding in full, renamed files show both paths, corrupt findings always stop the review, and your agent can correct the severity of a finding from a commit-range review.
- Fixes in delivery: a commit waits for an index lock that another program holds briefly, a failed worktree creation can be retried, and a report still renders after Git has pruned a reviewed commit.
- Fixes in plans and designs: a code fence that opens on a list bullet no longer hides the sections after it, and an edit to a `Review:` line updates the task.
- Fixes in delegates and cost data: on Windows, a delegate stopped for its output limit leaves no child process running; an answer keeps first lines that look like tool output; and token counts are right for resumed, retried and wrapped-up delegates.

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
