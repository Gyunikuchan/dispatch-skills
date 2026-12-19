# Troubleshooting

Start with the diagnostic or decision Dispatch provides. Keep the session folder until the work is complete; it contains the artifacts and logs needed to understand or resume a run.

Dispatch notices changes to tracked files and non-ignored untracked files. These notices help your host agent decide what to recheck; they do not discard completed work. Required checks still run. Ignored untracked files are outside automatic change detection.

Preserve the whole session folder when moving or recovering a run. Missing or corrupt recovery files can prevent continuation. If your branch moved and delivery reports a sync conflict, your host agent resolves it in the integration worktree, never in your checkout, then reruns delivery.

## Resolve spec and intent changes

If no spec exists, your host grounds the request, then authors one in the session folder from the discussion; a review also uses the diff and the map and labels inferred requirements. If several session specs exist, identify the intended one and supply its path with `--spec`; the host must not guess. A supplied path must agree with the artifact's governing references. A resolved supplied spec keeps its path, including across sessions; merge redirected planning output into that canonical owner instead of making a new copy. Restore a missing governing file or correct those references through reauthoring.

When intent changes, the host preserves pending action results, completed work and review history before continuing. An interrupted action with uncertain completion must be reconciled before retry. Live writers finish or use an already-authorized stop path; changing the spec does not authorize stopping them.

The host reads and checks the changed spec and records its new content hash. At `medium` and above, any required authoring approval must cover the new contents; approval of an earlier version is insufficient. Standalone code review rechecks against the new spec without adding an authoring approval gate.

| Work in progress | Next action after an intent change |
| --- | --- |
| Delivery governed by a design | Suspend increment work. Revise and approve the design before dependent increment plans are authored, reviewed or delivered. Before initial design approval, return to design authoring. |
| Standalone planning | Return to plan authoring against the changed spec. |
| Standalone review or implementation of an increment plan | Stop the current run. Have the governing design revised and approved through its separate revision flow, then reauthor the increment plan. This review or implementation owner does not edit the design in place. |
| Standalone review of a plan or design | Stop and re-plan or revise the design before a new review. |
| Standalone implementation of a plan | Stop for re-planning. If this run authored the plan and tasks have not started, it can return to plan authoring. After tasks start, retain the work and stop. |

Keep the session folder throughout recovery. A new approval or revised plan does not erase accepted work or earlier review evidence. See [document layers](concepts.md#spec-design-and-plan) for each document's purpose.

## Find and resume a retained session

If you do not remember a session folder, ask your host agent to run `session list` ([session commands](../toolkit.md#session-commands)). It lists this repository's retained sessions, newest first, with each objective, host, last use and resume status (`next`, `reason` and `action`). `--limit <n>` changes the default of 20 rows. A row marked `unreadable` shows the fault; the other rows still list. Choose a folder, then resume it with `session reactivate --session-dir <session> --host <platform>` and `status show --session <session> --resume`.

A design session reports one route per design increment: seed the next ready increment, brief a seeded one, wait for a launched one, or decide on a blocked one. An increment whose session folder you deleted shows as missing and is seeded again. Once every increment is completed, the route is `final-integration-pending` (run the design's `## Final Integration` checks and record the result), then `design-complete`.

## Inspect a session database

Each session folder holds one `session.db` SQLite file with the ledger, the manifest, quota records, the build cache, diagnostics captures and the leases that serialize concurrent Dispatch processes. Briefs, result files, logs, reports and review files stay plain files beside it. Your host agent reads ledger records with `ledger query`, never the file; open the file yourself to look at a session or to recover it.

`session.db` has the tables `ledger`, `manifest`, `docs` and `leases`, and the views `ledger_rows` (`seq`, `kind`, `key`, `by`, `at`, `data`), `quota`, `dead_cli`, `empty_output`, `build_cache` and `diagnostics`. Query a view with `sqlite3` or any other SQLite client:

```bash
sqlite3 .scratch/dispatch-skills/<session>/session.db
```

```sql
SELECT seq, kind, key, by, at, data FROM ledger_rows ORDER BY seq DESC LIMIT 10;
```

Run only `SELECT` statements, and do not open the file read-only: a read-only open cannot roll back a journal that a killed Dispatch process left. Close the client before you resume the session. An open write transaction makes a Dispatch call that writes refuse `lock-held`, and an open file blocks deleting the folder on Windows.

## Continue after a local driver fix

Ask your host agent to inspect the saved run before resuming it. A compatible driver fix can preserve completed work. For manual recovery, run from the skill folder:

```text
node scripts/dispatch.ts session reactivate --session-dir <session> --host <platform>
node scripts/dispatch.ts status show --session <session> --resume
```

Read the returned `reason`, `action` and indicated evidence, reconcile retained writers and integration state, then follow the named `action` (or inspect detailed `status show` when `reason` requires it). If Dispatch cannot confirm whether an interrupted action completed, your host must resolve that uncertainty before retrying. Follow the recovery guidance it provides.

When you change Dispatch itself, your host agent first runs `session controller-capture --session-dir <session> --host <platform>`, which freezes the committed `skills/dispatch/` tree as the controller for that session. It refuses when Git cannot resolve the ref (`invalid-input`) and, removing what it wrote, when the tree holds an entry that is not a regular file, the destination already exists, the active config is unreadable or the copy fails its `doctor` check (`fault`); fix the named cause and rerun it. See [self-build](../self-build.md) for the full procedure.

## Run a configuration check

From the Dispatch skill folder:

```bash
node scripts/dispatch.ts session init --objective "Check Dispatch setup" --host <platform>
```

`session init` prints the session path, the `hostRules` your host agent follows, an `instructions` line that names the copy in `<session>/.state/briefs/host.md` (`session reactivate` rewrites it) and an embedded `doctor` report: integrity, ledger status, configuration problems, the coding model at the session level, the `utility` entry that explorers and utility workers use, and a `reasoning` summary. `utility` output does not vary with level. `doctor run` adds `codingByLevel`, the coding models of every level. A level change returns the coding model at the new level as its hint. A failed check never blocks the session: the path still returns with `doctor.ok: false`, and the `summary` ends with `doctor <reason>`. Fix the reason below, then rerun `session init` (or `session reactivate --session-dir <session> --host <platform>` for an existing session). The embedded doctor does not probe platform executables, authentication, native capacity or runtime sandbox activation; add `--probe` to `doctor run --session <session> --host <platform>` for a live platform check.

| `doctor.reason` | Cause | What to do |
| --- | --- | --- |
| `integrity-fault` | Hashing the skill files failed, for example on an unreadable or locked file; `integrity.error` names the failure. | Check that every file in the skill folder is readable, then rerun. If the error persists, reinstall the skills. |
| `integrity-drift` | Installed skill files differ from `skill-hashes.json`, or the manifest is not valid JSON; the diagnostic lists the files. | Reinstall the skills to restore the shipped files, and exclude installed skill directories from formatters and linters. If you edited Dispatch on purpose, run `npm run hashes` in the Dispatch repository. |
| `ledger-corrupt` | A ledger record in the session's `session.db` fails validation and `ledger.error` reads `invalid record at seq <n>`, or reading the database fails and `ledger.error` reads `Session database error: <message>`. A record that an older Dispatch version wrote can also fail, for example a `model-effort:` ceiling grant, which this version renamed to `upgrade-review:`. The level falls back to `medium`. | Dispatch never repairs the ledger. If an older Dispatch version started the session, finish it on that version. Otherwise, stop every Dispatch process for the session, then replace the whole session folder with a copy of that folder at the same path. Never replace `session.db` alone beside a different `session.db-journal`: the next open plays a journal into the file beside it. Without a copy, keep the folder for inspection and continue in a new chat (the same chat reuses this folder), or have your host agent pass a new `--session-id` to `session init`. |
| `fault` | The ledger could not be read, or the doctor failed unexpectedly; `ledger.error` or `error` names the failure. | Check that the session folder is readable, then rerun. If the error persists, report it with the error text. |
| `config-invalid` | The configuration has `problems`, for example no `coding` or `utility` entry for the host. | Fix each item in `config.problems` in `config.local.jsonc` or `config.jsonc`, then rerun. |
| `probe-failed` | `doctor run --probe` found a platform that cannot launch, and no higher-ranked problem applies. | Follow each failed probe's `failureCategory` and `remediation`; see [Check platforms live](configuration.md#check-platforms-live). |

## Common problems

| Problem | What to do |
| --- | --- |
| No platform delegates are available | Add at least one entry to `reasoning`. Confirm the platform CLI is installed and authenticated, and that a model is configured for the requested level. |
| The model or number of reviewers is unexpected | Check which configuration file is active, then review the requested level, pins, and `phases` policy. Utility entries are per platform and ignore level; run Doctor to see the declared host, resolved coding models and the `utility` entry for explorers and utility workers. |
| Missing or invalid utility configuration | Add a `utility` entry for the host platform with `model` and a positive integer `context-limit` (tokens) in `config.jsonc` or `config.local.jsonc`. |
| Fewer reviewers than configured, or a host-sensitive action refuses `usage` for a missing or unknown host | Pass `--host <platform>` with your current host on `doctor run`, `review run`, `delegate run` and the `brief` actions, then rerun. Doctor shows `host`. |
| `delegate run` refuses `--model` with `invalid-input` | A model ID belongs to one platform. Pin exactly one platform, for example `--pins "(codex)"`, or configure one platform in `reasoning`. `--effort` needs no pin. |
| `session init` or `session reactivate` returns `ok:false` and no `hostRules` | The host rules could not render or the copy could not write: a host, OS or (with diagnostics on) diagnostics rule file is missing or unreadable, or `<session>/.state/briefs` is not writable. Restore the file or the permission, then rerun `session reactivate --session-dir <session> --host <platform>`. |
| `delegate run` refuses a pinned platform with `invalid-input` | `delegate run` dispatches only to platforms in `reasoning`. Add the platform there, or pin a configured one. |
| Doctor reports `config-invalid` for a missing host `coding` or `utility` entry, or implementation cannot start | Configure `coding` and `utility` for the host platform (required at every verb). Check that the plan is settled and required design approval is complete. |
| Code review says there are no changes | Without a range, Dispatch reviews uncommitted changes only. Provide an explicit range such as `main..HEAD` to include committed branch work. |
| Review findings are reported but no files changed | Review applies accepted, fixable in-scope findings by default. No changes may mean that no fixable in-scope finding was accepted, opt-in findings were declined, or a fix failed before writing. Follow the decision and named log. Verification can fail after changes are written, so inspect the working tree. |
| A platform reports sandbox problems | An unpinned roster drops only a non-host platform whose sandbox cannot run on the host; see [sandboxing](configuration.md#sandboxing-and-platform-details). Otherwise, follow the diagnostic to identify the platform and execution mode. Setting `sandbox: false` opts that platform out of OS isolation and leaves its platform delegate with unrestricted writes. A `host-sandboxed` refusal means Claude Code's own sandbox blocks the CLI; recovery steps are in the host file (for example [Claude Code](../hosts/claude.md#sandbox-recovery)). |
| `review run` refuses with `stale-findings` | A saved findings file of that review was written by an earlier Dispatch version and has no `proposedFix`. Dispatch writes nothing when it refuses. Finish that review on the Dispatch version that started it. Keep the session folder. |
| `ledger append` refuses an accepted ruling with an invalid record naming `data.fix` | Add `"fix":"proposed"` or `"fix":"alternative: <reason>"` to each accepted review ruling, and remove `fix` or leave it empty on any other ruling. Append the batch again, with `ledger append --json '<json>'` for a short batch, or with the JSON on stdin or in a file (always in Windows PowerShell 5.1, where `--json` quoting fails); the refused batch recorded nothing. |
| `ledger append` refuses a batch with an invalid record naming a missing `step-back:<review>:<round>` record | The round's summary stated `step-back due`. Look for a cause shared by the round's fix-induced findings, hot units and units that drew a MUST again after an accepted MUST fix, then add a ruling with subject `step-back:<review>:<round>`, ruling `patch`, `rewrite`, `re-author` or `user`, and a one-line rationale (for `rewrite`, name the units). Fill or remove the skeleton in `rulings.json`, then append the batch again the same way. To record a later outcome for the same round, use the key suffix `:2`. |
| The auto-mode classifier blocks a user-attributed `ledger append` | The classifier treats an agent-written `by: "user"` record as unauthorized. Show the user the exact record or hash, get an explicit reply, then append it with their quote. |
| A verification step fails | Open the named log and follow the decision Dispatch presents. Keep the working tree and session folder so the failed check can be repaired or resumed. |
| Checks in a monorepo worktree pass against the parent checkout's packages, for example a removed export still loads | A worktree holds tracked files only, so ignored installed packages resolve from the parent checkout. Have the plan's `### Constraints` name the repo's setup command (for example `npm ci`, one that leaves tracked files unchanged). Your host agent runs it in each worktree before its first check, and again after the integration worktree is recreated or dependencies change. |
| An agent loses its run after context compaction | Tell it to reread `dispatch` and the verb guide, run `session reactivate` and follow `status show --resume`; each `dispatch-*` alias says so. The resumed run checks its earlier grounding and explores only what is missing or stale. See [Find and resume a retained session](#find-and-resume-a-retained-session). |
| A run is interrupted | Continue in the same chat and follow its recovery prompt. Preserve the session folder; it contains the recorded progress and work needed to resume. |
| Every session-scoped action refuses `state-unreadable`; `session list` still shows the folder's row with `unreadable: true` and the error | The message names the cause. `file is not a database` or another `Session database error`: restore the whole session folder from a same-path copy as described for `ledger-corrupt`, or start a new session. A schema version newer than this Dispatch: update Dispatch. No schema version (the database was never initialised after an interrupted creation): start a new session. |
| An action refuses `legacy-session`, or `session list` marks a row `legacy` | The folder predates `session.db`: it holds `ledger.jsonl` or `manifest.json` and no `session.db`, or its `session.db` has `user_version` 1 or 2. Dispatch does not migrate it. Keep the old folder to read its files, and start a new session in a new chat or with a new `--session-id`: the same chat finds the old folder again and refuses `legacy-session`. |
| An action outside delivery refuses `lock-held` | Another Dispatch process holds the session lease or a review or `delegate run` claim, or a SQLite client holds a write transaction on `session.db`. Wait for the other process or close the client, then rerun. A lease whose owner died on this host is taken over on the next call. |
| Delivery refuses `commit-differs`, `checks-required` or `lock-held` | `commit-differs`: a hook changed the commit; it stays on your branch and the rerun merges it into the integration worktree for new checks. `checks-required`: your host agent runs the plan checks, or records its ruling on an `inspect` criterion (`inspection-pending`, which waits behind every step that can change the tree), then reruns delivery. Last, delivery waits for your decision on each open `review` criterion (`manual-complete-pending`); a later commit voids it, so Dispatch asks again. To accept one command that still fails, waive it by its exact text with the reason. Waivers bind to no tree, so each also excuses every later failure of that command; grant one per command. `lock-held`: another delivery in this repository runs; wait, then rerun. |
| Delivery refuses `review-confirmation-required`, `sync-review-required` or `fix-review-lite-required` | The refusal writes nothing to your branch. `review-confirmation-required`: a rejected MUST finding still needs its confirmation round. `sync-review-required`: a caller sync resolution or repair needs a lite review. `fix-review-lite-required`: accepted review fixes that no later round re-reviewed need a lite review. Your host agent runs the review and records its note, then reruns delivery. |
| Delivery refuses `verification-required` | The refusal names the cause and writes nothing to your branch. An open `verification-recheck` needs its targeted re-check, which your host agent runs and records. A late fix that touches a required path (a file of a task that owns a `check` criterion, a test path, any other non-doc path, or a path no task declares) needs either a later verification that `covers` its commit or a `late-fix:<commit>` `unaffected` ruling that states why proof still holds. Your host agent records one, then reruns delivery. |
| Delivery refuses `focus-required` | A medium- or high-risk plan needs a `focus` record of at least three review focus bullets. Your host agent records the focus, then reruns delivery. |
| `session init` warns that the session id is random (`sessionIdSource: "generated"`) | Dispatch found no `--session-id` and no host chat id, so a later `init` without `--session-id` starts a new session. Keep working in this session by passing its folder to `session reactivate --session-dir <session>`, or pass `--session-id <id>` on every `init` to reuse one. |
| Delivery refuses `caller-moved` | Your checkout is detached or on another branch: run the `git switch <branch>` that the refusal names, then your host agent reruns delivery. If your branch is checked out but no longer descends from the session base, the refusal asks how to continue; decide with your host agent. |
| The summary says `fallback <slot>: <model> took over from <model> (<reason>)` | The configured model failed and another one answered, so the round is complete. Fix the named reason: for example, replace a model name that the platform no longer lists, or sign in again. Until then the model fails again in each round. |
| A review CLI slot runs its reserve | In two consecutive review rounds, every launch of that CLI slot returned no output, found no launchable binary, or found that the platform no longer offers any configured model, so later rounds and later reviews of the session use the reserve. Fix the CLI or replace the configured models, then run `session quota-reprobe` for that platform, or pin it with `--pins` for one round; a pinned launch that succeeds or fails another way closes the trip. |

## Understand diagnostics coverage

In `diagnostics.md`, `—` marks an unavailable value, `n/a` marks a cell with no meaning, `≥` marks a lower bound, and `~` marks a cost estimate in USD. `Tokens (all classes)` includes billed reasoning where the platform reports it apart from output. `partial` names a gap measured in the run; a run without one is not partial.

`diagnostics.json` beside the report holds the same rows as data. Read it only when it exists and parses with `schemaVersion` `2`; otherwise use `diagnostics.md`. A missing file after a render means its write failed: the render warning names the failure, and the report is still current.

- In `Spend & Turns by Role`, compare tokens and priced cost per role, and check `User turns`, `LLM turns`, and `Tool calls (tool turns)`. A lower bound keeps the measured subtotal and states its unmeasured units; `—` means no unit was measured. A partial subtotal can show zero unpriced units when a host session or subagent has no usable record. Open the `Cost & token breakdown` `<details>` block for `Rate basis`, `Cost notes`, and `Collection health` to locate pricing or collection gaps.
- Open the `Turn & context efficiency` `<details>` block to read `Context efficiency by stage and role` alongside event basis and coverage. Partial coverage keeps observed counts. Unavailable evidence has no count. A measured zero has a count of zero. Compare input per turn using the matched input and event columns, then use `Turns & context efficiency by agent` to locate the observed agent within the run. Open `Execution & review detail` for per-action phases, per-slot timing, and round workload, and `Invocations, provenance, and configuration` for raw invocation records.
- After adding a missing rate, render again to reprice stored usage. After a collection gap, check `host sessions unread <n>`, then inspect the host session or platform delegate session before drawing conclusions from the subtotal. See the [toolkit reference](../toolkit.md#diagnostics-render) for field definitions.
- `Dispatch role` is `unknown` when no launch record matches: under Codex, for a child orchestrator recorded in its increment session (open that session's report), for captures from before launch records, or when the launch prompt cannot be read. A role is never inferred from the model or host agent type.

| Reason | Meaning | What to do |
| --- | --- | --- |
| `unpriced model` | No rate matched the model id, usage held more than 32 model/effort keys (`other`), or a counter rate is missing. | Add a [`pricing` entry](configuration.md#override-rates-for-cost-estimates) with every counter rate the route reports, then render again. |
| `no usage` | A launched platform delegate reported no usable usage. | Check its identified session's supported local records. |
| `tier unknown` | An aggregate or a stored band crosses a tier threshold. | Read the range as bounds. |
| `cache TTL unknown` | A cache write lacks a 5m/1h split and the two rates differ; cost is shown as a range. | Read as bounds, or set both lifetime rates in `pricing` if your rate is flat. |

<details>
<summary>Detailed measurement, transcript caps &amp; OpenCode lifecycle notes</summary>

- **Captured attempts & nudges:** CLI attempts record execution, semantic validation, routing, duration, and reported usage. `nudge` marks a resume launch after an idle stop, empty answer, capacity failure, or missing report. A platform delegate launch cut off when its toolkit process ended is recorded as its own row when a rerun resumes it, with no duration; its usage is absent, with a coverage reason, when its transcript cannot be read. OpenCode tool calls show as unavailable when no parts table exists or an existing one cannot be read. Native slots show pending/completed status (including CLI fallback), while their timing and Dispatch-recorded slot usage stay unavailable. Missing measurements do not establish full conversation totals. Summed tool-call durations can overlap (including work, pauses and scheduling) and do not establish active reasoning time; host reasoning time, user wait, Dispatch-recorded writer usage, and pre-enablement work remain unavailable. Session-cumulative usage is excluded to avoid double counting.
- **OpenCode lifecycle appendix:** Lists `debug-config`, `prepare`, `response`, and `teardown` (in record order, not time) with elapsed/budget ms. `timeout` means the step hit its deadline; `unconfirmed` on debug/teardown means process-tree exit wasn't confirmed (keep the worktree, verify exit, then clean up); `failed` before `response` means the run never started. Steps never include credentials, paths, or output.
- **Host transcript collection:** Reads every host session that wrote a diagnostics capture (by its recorded host id, on its own platform) plus the rendering host's own session via `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `OPENCODE_SESSION_ID`, or Copilot's `COPILOT_AGENT_SESSION_ID` (fallback `COPILOT_CLI_SESSION_ID`). OpenCode reads `opencode.db` read-only. Host/subagent stages are timestamp-derived estimates; platform delegate stages are recorded. Captures with no recorded host id (written before host ids were stored), or whose transcript was deleted or sits on another machine, count in `host sessions unread <n>`: render on the machine that holds the transcripts, or accept the lower bound. Disabled diagnostics reads no host sources.
- **Collection limits & notes:** `no adapter` (unsupported host), `no host id` / `invalid host id` / `host id file missing`, `invalid session start`, `transcript over size cap` (64 MiB decoded per file), `read budget reached` (256 MiB decoded per host session read), `too many candidates`, `zstd unavailable` (needs `zlib.zstdDecompressSync`), `no usage records`, or `read-error:*` (`ENOENT`, `EACCES`, `EPERM`, `EBUSY`, `EMFILE`, `EUNKNOWN`). None of these change workflow results.
- **Platform delegate usage:** Dispatch reads each platform delegate's session data within the same 64 MiB / 256 MiB caps. `stdout fallback` retains usable reported counters when session data is unavailable. Inspect platform delegate session storage for `transcript unavailable`, `invalid counters` or `unverified zero`. Older captures can have usable counters with an unknown source.
- **Retro notes & integrity:** While diagnostics is on, every verb gets the retrospective instructions in `hostRules` (session `init` or `reactivate` stdout) and in child orchestrator briefs; follow them at each verb's final handoff before `report complete` or `diagnostics render`. With diagnostics off, none load. Failed retro merges do not gate the workflow, empty arrays record no friction, and proposed fixes are unverified. Review `diagnostics.md` before sharing it; it is not uploaded automatically. Captures in the session's `session.db` (the `diagnostics` view) retain sanitized version/content identity and effective configuration snapshots; corrupt captures are discarded while valid ones remain, and No findings does not prove complete collection or absence of defects. Total storage loss can also prevent failure markers from being stored. Supported rejection and writer relaunch evidence can indicate rework without establishing a defective writer or its cause. Keep the session folder to inspect captures or resume.

</details>

For setup and routing, see [Configure Dispatch](configuration.md). For session files and verification, see [Workspaces and results](concepts.md).
