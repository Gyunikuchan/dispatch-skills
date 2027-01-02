# Troubleshooting

Start with the diagnostic or decision Dispatch provides. Keep the session folder until the work is complete: it holds the artifacts and logs that explain and resume a run.

Dispatch notices changes to tracked files and non-ignored untracked files. The notices guide what your host agent rechecks; they discard no completed work, and required checks still run. Ignored untracked files are outside automatic change detection.

Preserve the whole session folder when moving or recovering a run. Missing or corrupt recovery files can prevent continuation.

## Resolve spec and intent changes

If no spec exists, your host agent writes one from your request and the discussion (for a review also the diff, with inferred requirements labelled). If several session specs exist, say which one you mean, or pass its path with `--spec`. Restore a missing governing file.

An intent change preserves completed work and review history, and does not stop agents that are still writing. Any required plan or design approval must cover the new contents; approval of an earlier version is insufficient. Standalone code review rechecks against the new spec without adding an authoring approval gate.

| Work in progress | Next action after an intent change |
| --- | --- |
| Delivery governed by a design | Suspend increment work. Revise and approve the design before dependent increment plans are authored, reviewed or delivered. Before initial design approval, return to design authoring. |
| Standalone planning | Return to plan authoring against the changed spec. |
| Standalone review or implementation of an increment plan | Stop the current run. Have the governing design revised and approved through its separate revision flow, then reauthor the increment plan. This review or implementation owner does not edit the design in place. |
| Standalone review of a plan or design | Stop and re-plan or revise the design before a new review. |
| Standalone implementation of a plan | Stop for re-planning. If this run authored the plan and tasks have not started, it can return to plan authoring. After tasks start, retain the work and stop. |

A new approval or plan keeps accepted work and review evidence. See [document layers](concepts.md#spec-design-and-plan) for each document's purpose.

## Find and resume a retained session

If you do not remember a session folder, ask your host agent to run `session list` ([session commands](../toolkit.md#session-commands)). It lists this repository's sessions, newest first, with objective, host, last use and resume status. `--limit <n>` changes the default of 20 rows. A row marked `unreadable` shows the fault; the other rows still list. Choose a folder, then resume it with `session reactivate --session-dir <session> --host <platform>`. Its reply holds the host rules and, under `resume`, the status: `reason`, `action`, guide and governing documents.

A design session reports the state of each increment, and asks for your decision on a blocked one while independent increments go on. Resume from the design session or an increment session: each leads to your place in the design. An increment whose session folder you deleted shows as missing and is seeded again.

## Inspect a session database

Each session folder holds one `session.db` SQLite file with the tool records; other session files stay plain files beside it. Open it yourself to inspect or recover a session.

It has the tables `ledger`, `manifest`, `docs` and `leases`, and the views `ledger_rows` (`seq`, `kind`, `key`, `by`, `at`, `data`), `quota`, `dead_cli`, `empty_output`, `build_cache` and `diagnostics`. Use `sqlite3` or any other SQLite client:

```bash
sqlite3 .scratch/dispatch-skills/<session>/session.db
```

```sql
SELECT seq, kind, key, by, at, data FROM ledger_rows ORDER BY seq DESC LIMIT 10;
```

Run only `SELECT` statements, and do not open the file read-only: a read-only open cannot roll back a journal that a killed Dispatch process left. Close the client before you resume the session. An open write transaction makes a Dispatch call that writes refuse `lock-held`, and an open file blocks deleting the folder on Windows.

## Continue after a local driver fix

A compatible driver fix can preserve completed work. Ask your host agent to inspect the saved run, or recover manually from the skill folder:

```text
node scripts/dispatch.ts session reactivate --session-dir <session> --host <platform>
```

Read the returned `resume.reason`, `resume.action` and indicated evidence, confirm that no earlier writer still runs, then follow the named action (or inspect detailed `status show` when the reason requires it). Do not retry an interrupted action until it is clear whether it completed.

Changes to Dispatch itself run under a frozen copy of the skill; see [self-build](../self-build.md).

## Run a configuration check

From the Dispatch skill folder:

```bash
node scripts/dispatch.ts session init --objective "Check Dispatch setup" --host <platform>
```

`session init` prints the session path and a `doctor` report; `doctor run` adds the coding models of every level. A failed check never blocks the session: the `summary` ends with `doctor <reason>`. Fix the reason below, then rerun `session init` (or `session reactivate --session-dir <session> --host <platform>` for an existing session). The embedded report does not probe executables, authentication, native capacity or sandbox activation; add `--probe` to `doctor run --session <session>` for a live platform check.

| `doctor.reason` | Cause | What to do |
| --- | --- | --- |
| `integrity-fault` | Hashing the skill files failed, for example on an unreadable or locked file; `integrity.error` names the failure. | Check that every file in the skill folder is readable, then rerun. If the error persists, reinstall the skills. |
| `integrity-drift` | Installed skill files differ from `skill-hashes.json`, or the manifest is not valid JSON; the diagnostic lists the files. | Reinstall the skills to restore the shipped files, and exclude installed skill directories from formatters and linters. If you edited Dispatch on purpose, run `npm run hashes` in the Dispatch repository. |
| `ledger-corrupt` | A ledger record in `session.db` fails validation (`ledger.error` reads `invalid record at seq <n>[, kind <kind>]: <cause>`), or reading the database fails (`Session database error: <message>`). The level falls back to `medium`. | Dispatch never repairs the ledger. For a session of an earlier version, see [Common problems](#common-problems). Otherwise, stop every Dispatch process for the session, then replace the whole session folder with a copy of that folder at the same path. Never replace `session.db` alone beside a different `session.db-journal`: the next open plays a journal into the file beside it. Without a copy, keep the folder for inspection and continue in a new chat (the same chat reuses this folder), or have your host agent pass a new `--session-id` to `session init`. |
| `fault` | The ledger could not be read, or the doctor failed unexpectedly; `ledger.error` or `error` names the failure. | Check that the session folder is readable, then rerun. If the error persists, report it with the error text. |
| `config-invalid` | The configuration has `problems`, for example no `coding` or `utility` entry for the host. | Fix each item in `config.problems` in `config.local.jsonc` or `config.jsonc`, then rerun. |
| `probe-failed` | `doctor run --probe` found a platform that cannot launch, and no higher-ranked problem applies. | Follow each failed probe's `failureCategory` and `remediation`; see [Check platforms live](configuration.md#check-platforms-live). |

## Common problems

| Problem | What to do |
| --- | --- |
| No platform delegates are available | Add at least one entry to `reasoning`. Confirm the platform CLI is installed and authenticated, and that a model is configured for the requested level. |
| The model or number of reviewers is unexpected, or there are fewer reviewers than configured | Check which configuration file is active, then the requested level, pins and `phases` policy. Utility entries are per platform and ignore level. Run Doctor to see the declared `host`, coding models and `utility` entry. If the host is missing or wrong (a host-dependent action then refuses `invalid-input`), or you switched platform, have your host agent run `session reactivate --session-dir <session> --host <platform>`. |
| Missing or invalid `coding` or `utility` configuration (`config-invalid`, or implementation cannot start) | Configure both for the host platform (required at every verb) in `config.jsonc` or `config.local.jsonc`. A `utility` entry needs `model` and a positive integer `context-limit` (tokens). |
| `delegate run` refuses `--model` or a pinned platform with `invalid-input` | A model ID belongs to one platform: pin exactly one, for example `--pins "(codex)"`, or configure one in `reasoning`. `--effort` needs no pin. A pinned platform must be listed in `reasoning`. |
| `session init` or `session reactivate` returns `ok:false` and no `hostRules` | A host, OS or (with diagnostics on) diagnostics rule file is missing or unreadable, or `<session>/.state/briefs` is not writable. Restore the file or the permission, then rerun `session reactivate --session-dir <session> --host <platform>`. |
| Code review says there are no changes | Without a range, Dispatch reviews uncommitted changes only. Provide a range such as `main..HEAD` to include committed branch work. |
| Review findings are reported but no files changed | Review applies accepted, fixable in-scope findings by default, so none may have been accepted, opt-in findings declined, or a fix failed before writing. Follow the decision and named log. Verification can fail after changes are written, so inspect the working tree. |
| A platform reports sandbox problems | An unpinned roster drops only a non-host platform whose sandbox cannot run on the host; see [sandboxing](configuration.md#sandboxing-and-platform-details). Otherwise, follow the diagnostic to identify the platform and execution mode. Setting `sandbox: false` opts that platform out of OS isolation and leaves its platform delegate with unrestricted writes. A `host-sandboxed` refusal means Claude Code's own sandbox blocks the CLI; recovery steps are in the host file (for example [Claude Code](../hosts/claude.md#sandbox-recovery)). |
| A session of an earlier Dispatch version refuses (`review-corrupt`, `legacy-session` or `ledger-corrupt`), or `session list` marks it `legacy` | Finish it on the version that started it, or start a new session, in a new chat or with a new `--session-id` (the same chat finds the old folder again). Keep the old folder to read its files. |
| The auto-mode classifier blocks a user-attributed `ledger append` | It treats an agent-written `by: "user"` record as unauthorized. Check the record or hash that your host agent shows and reply explicitly; it appends it with your quote. |
| A verification step fails | Open the named log and follow the decision Dispatch presents. Keep the working tree and session folder to repair or resume the check. |
| Checks in a monorepo worktree pass against the parent checkout's packages, for example a removed export still loads | A worktree holds tracked files only, so ignored installed packages resolve from the parent checkout. Have the plan's `### Constraints` name the repo's setup command (for example `npm ci`, one that leaves tracked files unchanged). Your host agent runs it in each worktree before its first check, and again after the integration worktree is recreated or dependencies change. |
| You want a change after delivery | Ask for it: your host agent makes it directly, and "finalise the walkthrough" proves it and updates the page. See [Change something after delivery](implement.md#change-something-after-delivery). |
| `worktree reopen` refuses `caller-moved` | Switch your checkout to the branch that got the delivery. If the branch no longer holds the delivered commit, for example after your own amend, rebase or squash, return it to that commit or ask for a new plan. |
| `reopen-required`, `follow-up-empty` or `move-pending` | `reopen-required`: the delivery landed, so the session must reopen before more work. `follow-up-empty`: the reopened session holds no change yet; make it or drop it. `move-pending`: a reopening, drop or squash was interrupted; your host agent reruns the action that the message names. |
| `worktree squash` refuses | Your commits stay as they are, and the message gives the reason: for example a commit is already on a remote branch, or another commit lies among them. |
| An agent loses its run after context compaction | Tell it to reread `dispatch` and run `session reactivate --session-dir <session> --host <platform>`, then read in full the verb guide and governing spec that the reply's `resume` names, before any other step. A tool reply also points out a recovery that was skipped after a compaction, when Dispatch can read the host's session record. The resumed run checks its earlier grounding and explores only what is missing or stale. See [Find and resume a retained session](#find-and-resume-a-retained-session). |
| A run is interrupted | Continue in the same chat and follow its recovery prompt. |
| Every session-scoped action refuses `state-unreadable`; `session list` shows the folder's row with `unreadable: true` | The message names the cause. `file is not a database` or another `Session database error`: restore the whole session folder from a same-path copy as described for `ledger-corrupt`, or start a new session. A schema version newer than this Dispatch: update Dispatch. No schema version (interrupted creation): start a new session. |
| An action outside delivery refuses `lock-held` | Another Dispatch process holds the session lease or a review or `delegate run` claim, or a SQLite client holds a write transaction on `session.db`. Wait for the other process or close the client, then rerun. A lease whose owner died on this host is taken over on the next call. |
| Delivery refuses | Your host agent handles delivery refusals, without writing to your checkout for a sync conflict. You act on these: `caller-moved` (run the `git switch <branch>` that it names; if your branch no longer descends from the session base, decide how to continue); `caller-dirty` (commit or move your changes on the named paths); an open `review` criterion (`manual-complete-pending`: give your decision; a later commit voids it); a command that still fails (to accept it, waive it by its exact text with a reason; a waiver binds to no tree, so it also excuses every later failure of that command; grant one per command). |
| A review or platform delegate result lists `fallbacks` (`slot`, `failed`, `by`) | The configured model failed and another one answered, so the round is complete. Fix the named reason: for example, replace a model name that the platform no longer lists, or sign in again. Until then the model fails again in each round. |
| A review CLI slot runs its reserve | In two consecutive review rounds, every launch of that slot returned no output, found no launchable binary, found no configured model on the platform, or stayed silent until its time limit, so later rounds and later reviews of the session use the reserve. Fix the CLI or replace the models, then have your host agent run `session quota-reprobe` for that platform, or pin it with `--pins` for one round; a pinned launch that succeeds or fails another way closes the trip. |

## Understand diagnostics coverage

On the walkthrough page, the `Cost and time` and `Reviews` sections work with diagnostics off too. A figure reads `not measured` or `incomplete` when the page lacks its data, and the note under the section says why. In `Reviews`, these marks stand beside a time or a cost. A time reads `not measured` when no call of the reviewer recorded one, and `at least` when only some did. A cost reads `not measured` when a reviewer's calls recorded no usage with a known price, and `incomplete` when only some of them did, so the real cost can be higher. Common causes:

- The session ran on an earlier Dispatch version with diagnostics off, so nothing was recorded.
- Review records cannot be read: `Reviews` says in one line that it was not measured, or, when only some are unreadable, a note says that its figures may be incomplete.
- The page was rendered on a machine that does not hold the host transcripts, or after the host deleted them: render on the machine that holds them.
- The host does not date your messages, so it has no waiting time.

The waiting time is an estimate from the main agent's own records; [its limits](../diagnostics-format.md#time) say when it reads too long or too short.

In `diagnostics.md`, `—` marks a value that was not measured and `≥` a lower bound; costs use Copilot billing telemetry or list prices, with configured overrides, and do not show account charges. `partial` names a gap measured in the run, which the Summary `Measurement gaps` line states in words. A warning that the cost is too low means that some calls used a priced extra, such as fast mode, which Dispatch prices at the standard rate. For pricing or collection gaps, ask your host agent to read `provenance.rateBasis`, `provenance.collection` and the `costNotes` in `diagnostics.json`. A comparison with earlier runs counts only reports in the current format; render an older report again to count it.

Two gaps you can close:

- `unpriced model`: add a [`pricing` entry](configuration.md#override-rates-for-cost-estimates) with every counter rate the route reports, then render again.
- `host sessions unread <n>`: render on the machine that holds the transcripts, or accept the lower bound.

For each reason, collection note and measurement limit, see the [diagnostics report format](../diagnostics-format.md).

## Share a diagnostics report

To report a cost, speed or quality problem of Dispatch, send the maintainer `diagnostics.md` and `diagnostics.json` from the session folder. The first is enough to start; the second holds every row.

They hold no project content: no source, objective, command, file name or path of your repository, and no identity. They hold shipped Dispatch file names, your configured models and settings, the Dispatch version, your operating system, counts, times, costs and your host agent's notes on Dispatch. The notes and the grounding lines are free text. Dispatch refuses absolute paths, URLs, emails, UUIDs and secrets in them, but cannot recognise every project detail, so read `Findings` and `Grounding` before you send the files. Nothing is uploaded automatically.

See [Configure Dispatch](configuration.md) and [Workspaces](concepts.md).
