# Toolkit CLI contract

## Index

### call table

A subagent assigned a map may run `lint run` on that map only, without `--edit`; the host runs other tools. Paths: artifact from repo root, record/question from cwd.

Stdout is one JSON line: `{ok, value, reason?}` for a result of <=2048 B as compact JSON; else `{ok, summary?, path, reason?}` (read the session JSON at `path`) plus any `briefPath`, `findingsCount`, `rulingsFile`, `hash` or `warning` that it holds; `{ok: false, summary, reason}` for a refusal or fault with no result. `hint` <=240 B on `ok: true`; `summary` <=2048 B. Items: counts, `first <k>:` (<=5), `+<n> more in result`. Exit: 0 returned, 1 invalid input/usage, 2 fault, 3 lock held, 4 gate, unproved check or `native-pending`.

`node <skills-dir>/dispatch/scripts/dispatch.ts help <heading words...>` prints raw text (exit 0, no session); a bare `help` prints this table and an action with `--help` its section. `help <tool>` lists its actions. A `record` beside `hint` is unsent: fill its empty strings. Refusals may include `help` (next heading), except `native-pending`. Tool actions run on the session's recorded host; `session reactivate` changes it.

`\|` separates alternatives; `?` marks optional record fields. `<...|->` reads a UTF-8 file or stdin (`-`, BOM ignored); prefer `-` or a file above 4,096 B. `ledger append` reads an object or array. `help <kind>` lists fields. Phased rows show agent phases; `help writer`, `help increment`, and `help integrate` with `help ledger query`, list all.

| Type | Heading | Arguments |
| --- | --- | --- |
| action | delegate run | `delegate run [<question-file\|->\|--text <text>] --session <session> [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...]` |
| action | review run | `review run <target> --session <session> [--kind plan\|design\|code] [--spec <path>] [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...] [--resume-ref <ref>] [--note <file\|->]` |
| action | report render | `report render --session <session>` |
| action | report complete | `report complete --session <session>` |
| action | brief render | `brief render <task> --session <session>` |
| action | brief explorer | `brief explorer [<values.json\|->] [--json <json\|->] [--objective <text> --questions <text> [--output-path <path>]] [--solo] --session <session>` |
| action | brief fix-review-lite | `brief fix-review-lite [<plan-or-design-path\|code-review-id>] [--skip --reason <reason>] --session <session>` |
| action | worktree continue | `worktree continue <task> --session <session>` |
| action | worktree commit | `worktree commit --session <session> --reason <reason> [--review-fix <json-file\|-> \| --review-fix-json <json\|->]` |
| action | worktree abort | `worktree abort <task> --session <session> --reason <reason>` |
| action | worktree deliver | `worktree deliver --session <session> (--commit <message-file\|-> \| --message <text>)` |
| action | worktree reopen | `worktree reopen --session <session> [--include <commit>[,<commit>...]]` |
| action | worktree drop | `worktree drop --session <session> --reason <reason>` |
| action | worktree squash | `worktree squash --session <session> (--commit <message-file\|-> \| --message <text>)` |
| action | worktree close | `worktree close --session <session> --reason <reason>` |
| action | worktree cleanup | `worktree cleanup --session <session>` |
| action | worktree create | `worktree create <task> --session <session> [--relaunch] [--tier coding] [--brief]` |
| action | worktree land | `worktree land <task>[,<task>...] --session <session> [--no-check \| --no-reuse] [--ack-stale <rationale>]` |
| action | worktree abandon | `worktree abandon <task> --session <session> --reason <reason>` |
| action | check run | `check run --session <session> [--no-reuse \| --open]` |
| action | brief verifier | `brief verifier [<values.json\|->] [--json <json\|->] [--constraints <text>] [--cycle <n>] [--checkout-path <path>] [--base <ref>] [--spec-path <path>] [--rows <id,...>] --session <session>` |
| action | ledger append | `ledger append [<record.json\|->] [--json <json\|->] --session <session>` |
| action | ledger query | `ledger query --session <session> [--kind <kind>] [--key <key>] [--since <seq>]` |
| action | doctor run | `doctor run --session <session> [--level <level>] [--probe]` |
| action | status show | `status show --session <session> [--resume]` |
| action | lint run | `lint run <artifact> --session <session> [--edit <fields.json\|-> \| --json <json\|-> \| --class <class> --rationale <text> --affects <id[,id...]> --diff-ref <ref>] [--confirm <quote>] [--fix-review-lite] [--fix] [--cycle <n>]` |
| action | diagnostics render | `diagnostics render --session <session>` |
| record | bind | spec, plan?, design?, hashes? |
| record | approval | spec, plan?, design?, allIncrements?, delegatedFrom? |
| record | level | level |
| record | waiver | reason, command?, criterion? |
| record | manual-complete | criterion, evidence, tree? |
| record | escalation | id, state, summary |
| record | ruling | subject, ruling, rationale, impact?, trigger?, fix?, tree? |
| record | note | text |
| record | edit | artifact, before, after, class, affects, rationale, diffRef |
| record | evidence | command, tree, clean, before, after, exit, path, logSha256?, artifacts? |
| record | integrate (verification) | cycle, head, reason, open, outcome?, report?, reports?, artifacts?, dirty?, target?, spec?, claims?, corrections?, covers? |
| record | integrate (verification-recheck) | cycle, head, reason |
| record | integrate (final-integration) | head, checks, outcome |
| record | increment (completed) | increment, sessionDir, commit, plan |
| record | increment (blocked) | increment, sessionDir, reason |
| record | confirm | spec |
| session | session init | `session init --objective "<objective>" --host <platform> [--session-id <id>]` |
| session | session reactivate | `session reactivate --session-dir <session> --host <platform>` |
| session | session quota-reprobe | `session quota-reprobe --session-dir <session> --platform <id> --mode <mode> [--model <alias>]` |
| session | session list | `session list [--limit <n>]` |
| session | session seed-increment | `session seed-increment --design-session <dir> --increment <id> --host <platform>` |
| session | session controller-capture | `session controller-capture --session-dir <session> --host <platform> [--ref <rev>]` |

## Tool actions

A Git spawn fault (exit 2, `fault`) reads `<reason>; Git did not start (<code>): git <subcommand> in <cwd>`. The toolkit already retried a transient fault. `caller-detached` means a detached HEAD; any other failure there is a `fault`.

### delegate run

Arguments: `delegate run [<question-file|->|--text <text>] --session <session> [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...]`. Use UTF-8 for files or stdin (`-`, BOM ignored). Supply one question source. Fans the question out to configured reasoning voices in one round; `phases` does not apply, and an unpinned run asks a platform other than the host first. The level is `--level`, else the session ledger level, else `medium`; the level gate applies only to a ledger level, so an explicit `--level` runs without a prior user record.
`--model` and `--effort` replace the model and effort of each platform's first target. `--model` needs `--pins` that name one platform, or `reasoning` with one platform; `--effort` applies to every platform. A pinned platform must be in `reasoning`. Answers persist under `.state/delegates/<key>/attempt-<n>/`; the key covers the host, question, level, pins, model and effort, so a rerun with the same inputs resumes or starts the next attempt and other inputs start a new key.
Start it as a background command when the host supports one.
Result: `answers`, `failed`, `native` descriptors and, while a native voice is unfinished, `note`. Success also writes `answers.json`. With `cliWave: pending`, rerun immediately, while the native voices still run, to start the CLI wave ([native-slot steps](platforms.md#native-slots)). Other native fields follow [review run](#review-run). Refusals: unreadable question, invalid level, level-unapproved, no reasoning voice, malformed `--pins` or unknown/excluded platform (`invalid-input`), `:`-ended or `-`-led `--model`/`--effort`, or `--model` across more than one platform (`invalid-input`), malformed `--native-failed` (`invalid-input`), `host-sandboxed` (exit 4; recover under [Claude host rules](hosts/claude.md#sandbox-recovery)), native-pending or `delegate-failed`.

### review run

Arguments: `review run <target> --session <session> [--kind plan|design|code] [--spec <path>] [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...] [--resume-ref <ref>] [--note <file|->]` Pass `--spec` until a spec is bound. Forward a compact status `resumeRef` as `--resume-ref`. `--native-failed` repeats, one pending native `attempt` and its reason each; a malformed value is `invalid-input`. Always start `review run` as a background command when the host supports one, with a timeout of at least 90 minutes. Order native launches and the backgrounded rerun by the [native-slot steps](platforms.md#native-slots).
`--model` and `--effort` follow the `delegate run` rules but set every staffed slot of a new round; `--model` reaches only slots on the one pinned platform (another warns `--model not applied to <slot>`). A saved round keeps its roster and ignores both with a warning.
Round files: `findings.json` (full round; `omitted`: contrived `degrades`/`minor` findings left out of `findings.md` and `rulings.json`), `findings.md` and, with findings or a step-back skeleton, `rulings.json` (empty `fix` per ruling). [Rule the round](review-rules.md#adjudicate) from `findingsFile` and `rulingsFile` (session-relative; a large result names `findingsFile` only in `summary`). The result has `counts`, `findingsCount` (merged duplicates excluded) and `stepBackDue`; `hint` names the next step: with `stepBackDue` or findings, fill every ruling, step-back included, in `rulingsFile`, then `ledger append` it; with none, `status show --resume` for a bound plan or user approval for a design-only bind. `native-pending`, `ok: false` and skipped results have no review hint. [review run recovery](#review-run-recovery) holds the refusals, those of `--note` among them, and the rare cases.

- `findings.md` and the findings hint state the allowed `fix` values.
- From round 2 a repeatedly hot or mostly fix-induced round sets `stepBackDue` (`counts` says `step-back due`) and adds a `step-back:<review>:<round>` skeleton to `rulings.json`; follow the [step-back procedure](review-fixes.md#step-back-procedure).
- `--note <file|->` takes one `orchestrator` `note` record (object or one-item array), key `fix-review-lite:<review>:<round>:<n>`, for a plan or design target and its latest reviewed round (a confirmation-only round is none). It appends before every gate and round; an exact retry dedupes.
- Native descriptors carry `slot`, `attempt`, `cwd`, `launchAs`, `promptPath`, `replyPath` and, after a fault, `error` or `failure`; `note` says the next step. While a native voice is unfinished, `cliWave` is `pending` (rerun immediately, while native voices still run, to start the CLI wave; it also settles native replies already on disk) or `done` (a missing, `BLOCKED` or invalid reply stays `native-pending` for the consume rerun).
- A round with a native host-platform voice reports `repositoryChanges` (`[{cwd, paths}]`), also saved in `findings.json`.
- A large result's summary items are `<id> <severity>: <defect>`, ordered MUST, SHOULD, CONSIDER. `origin`: `original`, `fix-induced`, `unknown`. A duplicate from another reviewer merges into the first finding; locate an `unresolvedLoci` (`{id, locus}`) entry in the artifact yourself.
- Code review warns on `worktree` with a bound plan and integrated task.
- Plan/design results include `findingsSection` (`updated`, `unchanged`, `skipped` with `findingsSectionReason`); a skip does not fail the review.
- While plan or design approval is next, a result with findings counts returns the unsent `approval` `record`.
- Plan and design lint warnings never block; they return in `value.lintWarnings`.

Code targets resolve in order: integration; a bound-plan task ID; worktree; `<a>..<b>`; `<rev>`. Without a bind a task-like name resolves as a Git revision. A single revision without a merge-base is `invalid-input`. Standalone review uses `--spec` or the bound spec and needs no plan; for a confirmed spec edit that no bound edit chain can record, follow the [note fallback](#note). A `worktree` target covers HEAD plus tracked and untracked changes, excludes session changes, leaves index and branch intact and counts rounds per HEAD commit.

### review run recovery

Read after a `review run` refusal, or for a budget, roster or scope label or a capture or failure-report field in its result.

- `budget` = `{cap, ceiling, nextRound, asOfSeq, state}`: whether `nextRound` is admitted, historical at ledger `asOfSeq`. `state`: `allowed` (may run; only an accepted `MUST`, a pending rejection or an open slot requires it), `optional` (the round may run and nothing requires it), `pending-rulings` (a finished round has an unruled finding, so an accepted `MUST` may require it), `requires-ceiling-resolution`, `escalation-open`, `requires-coverage-decision`. Ceiling = round-1 cap + 2, plus 2 per user-resolved `re-author:`, `upgrade-review:`, `extend:` or `relax-split:`, plus 1 per saved optional round that started past the ceiling; `close:` and `defer:` add none. The latest quoted `close:` or `defer:` covers the findings published before it, so a plan or design round after it is `optional`, before the ceiling too, unless a `MUST` rejection is pending. A `code-integration` budget with open slots or an incomplete round adds `coverage` (`{state: 'readable', open, decision, use?}` or `{state: 'unreadable'}`).
- Degraded roster: `fallbacks` (`{slot, failed, by}`) says which model replaced a failed one; `underfill` (`configured`, `resolved`, `excluded`, `sandboxUnsupported`) says which configured reviewers never ran (a zero-target refusal's `summary` says `sandbox unsupported: <platforms>`); `blocked` (`{slot, platform, model, reason}`) says which attempts failed; `blockers` (`{slot, reason, rounds}`) says a failure repeats, so fix its cause. `<slot> skipped (dead-cli-breaker)` warns of a tripped slot ([quota-reprobe](#session-quota-reprobe)). A `review-failed` message carries the same entries.
- Plan and design rounds refuse any lint error (`lint-errors`, such as `broken-citation`) that [lint run](#lint-run) reports for the artifact against its bound spec and design, on a new or superseded round start.

Scope after round 1: `Full review`, the whole target, on a rerun (the slots of the named round) and, with the configured roster, on an optional round or on an unchanged target that no pending rejection or open coverage slot scopes; `(full)` the configured roster (the previous round had an accepted MUST, or an accepted SHOULD below the round-1 cap); `(narrowed)` one target; `(coverage)` an open `code-integration` slot; `(confirmation-only)` only the sources of assigned rejection requests (no accepted MUST, unchanged target).
- `--note`: `mode=skipped` text is `invalid-input` (only `brief fix-review-lite --skip` mints one); a placeholder is `invalid-record`, step `note` ([note grammar](#brief-fix-review-lite)). A bad payload, key, stale round or path is `invalid-input`, step `note`, and appends nothing. A later refusal keeps its reason, carries step `review` and names the note seq.
- A failed capture of repository changes reports `repositoryCheck: {state: "unavailable", reason}` in place of `repositoryChanges`.
- Unmatched `--native-failed` values are listed in `ignoredFailureReports`.

Refusals: invalid input/kind/revision, malformed `--pins`, unknown or excluded platform (`invalid-input`); unreadable or conflicting spec; `lint-errors`; `missing-confirmation`; `level-unapproved`; missing integration or finished launch; `nothing-to-review` (integration with no done task, or an empty diff); `host-sandboxed` (exit 4); `native-pending`; `target-moved` (the target changed since the round started); `escalation-open`; `review-ceiling`; `coverage-decision` and `coverage-required` (exit 4; [failed-slot coverage](review-coverage.md#failed-slot-coverage) owns the user decisions and the unreadable state).
- `review-ceiling` follows the [continuation rule](review-rules.md#rounds-and-convergence); `escalation-open` follows [rejections](review-rules.md#rejections-and-confirmation). Resolve under the [review escalation Decision Frame](review-coverage.md#review-escalation) with an [escalation record](#escalation). `review-ceiling`, and `escalation-open` for an open ceiling, end `summary` with `; skeleton <JSON>` (a clipped one stays whole in `value.skeleton`): fill option, evidence and the user's quote, then append it.
- `findings-pending`: a finished round holds a finding with no ruling; append the rulings (the `rulings.json` files that the refusal names), then rerun.
- `level-unapproved`: at a staffed level no live or usable reviewer is configured (restore or configure one); a zero-round level skips a first review and refuses a later round unless a MUST rejection awaits confirmation.

### report render

Arguments: `report render --session <session>`. It writes one HTML page, `<session>/<plan stem>.walkthrough.html`, from the records, the diff of the whole work and the [story](templates/walkthrough.md#story) at `<session>/<plan stem>.story.json`. The page shows the latest non-`no-op` integration verification record (else the latest), and before delivery it says so. Once a delivery landed, the diff and criteria come from the delivered source in Git, so the page is the same before and after `worktree cleanup`; until then, and while a follow-up is open, they come from the integration checkout. The diff starts before the first delivery, lists only files that this work changed, and marks a file that other commits also changed. It renders the current snapshot and claims no completion.
Result: `path` (the page), criterion statuses, `deviations`, review fixes (`re-reviewed`, `verified but not re-reviewed` or `not verified`), rejection states, and `story` `{path, state, problems, notice?}`; `state` is `valid`, `missing` or `invalid`, `notice` names a text above the word limit, and test files that a follow-up changed and no story check covers; nothing refuses either, and the page renders without a valid story and marks the gap. On `story-required`, fix each problem and render again. `coldRead`, the brief path `<session>/.state/briefs/cold-read.md`, is present for a valid story of a plan of Risk `med` or `high` until its first delivery lands.
A record of target `other` gives its proof in `<session>/verification-summary.md`; the result adds `summaryPath`.
With no bound plan (no bind record, or one without `plan`), the call writes only that file and returns `path`, `target`, `cycle` and `outcome`. Refusals: invalid arguments (`usage`), unreadable bound artifacts, invalid plan; `no-integration` (an opened integration with no landed delivery and no checkout) and `recovery-blocked` (Git cannot read the delivered source), both of which leave the existing page as it is; with no bound plan and no record of target `other`, `lint-errors` with `No bound plan and no verification record of another tree`.

### report complete

Arguments: `report complete --session <session>`.
Result: the fields of [report render](#report-render) without `coldRead`, optional diagnostics path and a non-blocking `warning` (diagnostics on and the retro uncollected, holding a refused note or a friction note without a valid `rule`, or without a valid `grounding-<phase>` item after a map explorer brief). `squash: {commits}` is there only when [`worktree squash`](#worktree-squash) can combine that many commits: offer it in one line of the final report, without a separate question. `owedLite` ([`status show`](#status-show)) refuses nothing. `pendingSteering` counts the [steering commits](#worktree-reopen) that the page does not hold yet, omitted when Git cannot tell. A record of target `other` also gives `verification-summary.md` and `summaryPath`.
Only a `missing` criterion refuses ([evidence](#evidence)). Each plan command must pass on the current tree or carry a waiver naming it (the `contract` row takes no other decision). An `inspect` criterion closes with an `inspected` ruling, the user's `manual-complete` or a waiver naming it; a `review` one with either of the last two.
After a landed delivery it needs no checkout. Refusals: `review-confirmation-required`, `no-integration` and `recovery-blocked` (as in [report render](#report-render)), `criteria-unmet`, `undelivered` (no landed delivery, or an existing checkout that is dirty or not at the delivered source), and `story-required` (exit 4: at every Risk tier, no [valid story](templates/walkthrough.md#story); the message names the part to fix). Only a successful result is completion.

### brief render

Arguments: `brief render <task> --session <session>`. The writer brief embeds the `writer` slice of [quality-bar.md](quality-bar.md), so the writer reads no second file.

Between `## Criteria` and `## Plan checks` it adds `## Spec excerpts` (a spec too large to read whole: the whole section of each cited REQ and DEC) and `## Scope map entries` (from `<slug>.plan.context.md`: entries that cite a path in the task's change headings or `Overlap:`; one that also cites a sensitive, unsafe or session path is left out, and the block counts them).

Result: `briefPath`, task, launch, `tier` (effective tier of the open launch per [worktree create](#worktree-create); `utility` uses the host's `utility` entry), UTF-8 bytes, `launchAs`, `model`/`effort`; plan lint `lintWarnings`. Refusals: `missing-approval`, `missing-confirmation` or level gate, `lint-errors`, unknown task, `no-open-launch`. Task setup runs [worktree create](#worktree-create) with `--brief`; a standalone render needs an open launch.
Every `brief` action that launches a worker resolves launch values first. A config that fails to load or validate refuses `config-invalid` (exit 2) and writes nothing. A missing config renders null launch values and adds `warnings` naming the tried paths and the sample to copy; a `utility` launch with no `utility` entry, a missing config included, refuses `config-invalid` the same way.

### brief explorer

Arguments: `brief explorer [<values.json|->] [--json <json|->] [--objective <text> --questions <text> [--output-path <path>]] [--solo] --session <session>`. JSON (path, stdin `-` or `--json`; prefer `-` or a file above 4,096 bytes) holds `objective`, `questions` (string or array of strings) and optional `outputPath`; or pass `--objective <text> --questions <text>` (required together) and optional `--output-path <path>`, never both forms. With an output path the result is a map brief, else a research brief.
Result: brief path, bytes, `kind` (`map` or `research`), `contextLimit`, `launchAs`, `model`/`effort`. A brief without `--solo` is a lead brief that allows one nesting level. Add `--solo` when named files already bound the topic within the doctor's `readingBudget`: the explorer then finishes whole and launches no subagent. `solo` as a JSON key is `invalid-input`. Refusals (`invalid-input`, writes nothing): unreadable values, flags beside values, a missing or unknown value, one of `--objective` and `--questions` without the other.

### brief fix-review-lite

Arguments: `brief fix-review-lite [<plan-or-design-path|code-review-id>] [--skip --reason <reason>] --session <session>`. `<target>` is a plan or design path (its latest reviewed round), the integration review (renders even with a note, so a repeat takes the next ordinal; shows the owed fix commits, or every fix after the reviewed round when none is owed) or a worktree review. With no target the call renders the oldest owed lite review (a sync merge, else the review `owedLite` names). [brief fix-review-lite recovery](#brief-fix-review-lite-recovery) holds lite review debt, which note clears it and the refusals.
Note grammar: rule the claims under [Check the fix](review-rules.md#check-the-fix), then append the returned `noteSkeleton` as rendered under its `noteKey`; it may go on with `; ` and free text, such as a rejected claim with its evidence. A plan or design skeleton is `mode=reviewed; hash=sha256:<64 hex>; kind <kind>` (`hash`: the `lint run` hash at render); an integration code or sync skeleton `kind code|sync; commits=<oid>[,<oid>...]` (full IDs); a worktree skeleton `kind code`, which clears no integration debt. A skipped note is `mode=skipped; hash=sha256:<64 hex>; reason=<text>` (`reason` last, may hold `;`).
A new note under a `fix-review-lite:` or `sync-review:` key refuses `invalid-record` while its text holds a placeholder: angle-bracketed text outside backticks starting with a letter or digit, such as `<n>`; fill it or backtick literal text.
`--skip --reason <reason>` (one non-blank line; a given target must be the bound plan or design) launches nothing. It passes only when the governed text equals the owed round's input, apart from trailing whitespace and the plan's `## Background` and `## At a Glance`, or the design's `## At a Glance` and `- Grounding leads:` lines of `## Increment Details`; any other difference refuses `review-required` (exit 4) and names the sections. A pass appends the `by: tool` note `mode=skipped; hash=<current hash>; reason=<reason>` and returns `skipped: true`, `review`, `round`, `noteKey`, `hash`, `seq`.
Otherwise the result is: brief path (under `<session>/.state/briefs/`), bytes, `review`, `round` (`merge` for a sync), `noteKey` (`fix-review-lite:<review>:<round>:<n>`; `sync-review:<merge>:<n>`), `diffPath`, `noteSkeleton`, `withheld` count (plan and design add `citations`, `unresolved`), `contextLimit`, `launchAs`, `model`/`effort`.
`lint run --fix-review-lite` (with an edit input) records the edit, then renders this brief; the value adds `brief`, the result above.

### brief fix-review-lite recovery

Read after a refusal of `brief fix-review-lite` or of a lite review debt, or for a warning in its result.

Lite review debt, which `worktree deliver` refuses as `sync-review-required` or `fix-review-lite-required`. A sync owes one while a `resolved` path not `[GENERATED]` in the plan, or a sync repair (a `worktree commit` without review-fix metadata whose last base move, `synced` or `reopened`, is `synced`) past the reviewed round, is named by no note; a full code review round starting at or after the sync clears both its hand-resolved paths and earlier repairs. Code debt (`fix-review-lite-required`) is every other fix commit after a reviewed round, an `included` commit of a `reopened` record among them, that no note names and no unfinished full round will read; a full round that started after the reopening reads the included ones, so it clears them once finished. Run `brief fix-review-lite` without a target, rule its claims under [Check the fix](review-rules.md#check-the-fix), then append the returned `noteSkeleton` as a `note` under its `noteKey` (`fix-review-lite:code-integration:<round>:<n>`, `sync-review:<merge>:<n>`). A later sync does not clear a debt.
Only the latest note of the owed round clears plan or design debt, and only as a `reviewed` or tool-minted skip note, without placeholder, whose `hash` equals the current artifact hash; so an edit after review reopens the debt. No note clears a plan or design round whose accepted `MUST` fix still needs a round, until the user's `close:` or `defer:` covers it. A code or sync note clears only the commits it names, under its own key family (`fix-review-lite:code-integration:` for `code`, `sync-review:` for `sync`); without a well-formed `commits=` it names none.
Warnings and failures of `lint run --fix-review-lite`: For a round that still needs one, the brief `warnings` and summary say that this lite review does not replace it. Failures carry `step`: `edit` (nothing appended) or `fix-review-lite` (the edit stays; a retry dedupes).
Refusals (none writes a file): no matching round, accepted finding, fix commit or change since the reviewed input; unreadable spec, round, merge or bound plan; unbound or defective bound plan (`lint-errors`, exit 4). A task, range or revision review as `<target>` refuses `invalid-input`; no target with none owed refuses `nothing-to-review`. `--skip` and `--reason` refuse `invalid-input` (`--reason` without `--skip` or the reverse, multi-line reason, another target, unreadable round input) and `nothing-to-review` (no plan or design lite review owed).

### worktree continue

Arguments: `worktree continue <task> --session <session>`. First resolve and stage every conflicted path in the integration worktree. Result: completed integration commit after a retained conflict; a pick that changes nothing lands as an empty commit. Refusals: `missing-approval` or `missing-confirmation` gate, `reopen-required` or `move-pending` as for [commit](#worktree-commit), `wrong-task`, `no-pending-integration`, `unresolved-conflict`.

### worktree commit

Arguments: `worktree commit --session <session> --reason <reason> [--review-fix <json-file|-> | --review-fix-json <json|->]`. Payload options are mutually exclusive; a leading BOM is fine. Use it after accepted fixes, inspected writer or utility deltas included. Result: integration fix commit and reason. The subject is `fix(dispatch): <reason>` (reason clipped to 85 characters), so write the reason for the host's commit rules without a type prefix; the commit carries a `Dispatch-Fix: <session>` trailer.
`--review-fix` takes `reviewFix` metadata `{review, round, generation, findings, from}` (review ID, round and generation numbers, nonempty finding IDs, full reviewed code commit), recorded in the integration `fix` record ([fix coverage](review-rules.md#rounds-and-convergence)).
Refusals: `invalid-input` (both payload forms), `reopen-required` (the delivery landed: run [`worktree reopen`](#worktree-reopen), then commit), `move-pending` (rerun the action that the message names), `sync-pending` (finish the caller sync with `worktree deliver`), `integration-pending`, `no-changes` (the message names staged changes that the files no longer have), invalid review-fix metadata (`invalid-review-fix` when HEAD's trailers hold it).

### worktree abort

Arguments: `worktree abort <task> --session <session> --reason <reason>`. Result: `{task, candidate, abandoned}`; the candidate is preserved. Refusals: blank reason (`usage`), wrong-task, no-candidate or already-integrated. See [user gates](decision-frame.md#user-gate-boundaries) before discarding work.

### worktree deliver

Arguments: `worktree deliver --session <session> (--commit <message-file|-> | --message <text>)`. Pass exactly one message option; a missing one is `invalid-input`. The message needs a blank line after its title, else `invalid-input`. It never pushes, skips hooks, rewrites the caller branch or resets caller work.

One call advances one recorded state and stops at the first state that needs you; rerun it until it returns `ok`. [worktree deliver recovery](#worktree-deliver-recovery) holds the sync, write and commit refusals and the inspection carry. The base is the `to` of the latest `synced` or `reopened` record, else the `opened` base.

Result: `{commit, source, from, dest, paths, ref, committed, noop?, differing?, warning?}`. `committed` is false on a retry that finds the landing already recorded. `noop` (source tree equals base tree) makes no commit; `commit` is the caller commit that holds the content.

Sync. A caller that moved off the base is merged into the integration worktree, never written, and the call refuses `checks-required`: run `check run`, then rerun. While a sync is pending, other integration-writing actions refuse `sync-pending`.

Gates, in order, the first failing one refuses (`status show` routes from the same predicate; a refusal writes nothing to the caller). An open follow-up without a change refuses `follow-up-empty` before them all: make the change and run `worktree commit`, or `worktree drop`.
1. `integration-dirty`: commit the changes with `worktree commit`; discarding accepted work is the user's choice.
2. `review-confirmation-required` (a MUST rejection lacks its [confirmation](review-rules.md#rejections-and-confirmation)).
3. `review-required` (names the commit, finding or escalation). A malformed finalized review file refuses `review-corrupt` (exit 2).
4. `coverage-required` (open `code-integration` coverage; [failed-slot coverage](review-coverage.md#failed-slot-coverage)).
5. `checks-required`: a plan command has no pass or waiver on the integration HEAD tree (`check run`).
6. `sync-review-required`, then `fix-review-lite-required` ([lite review](#brief-fix-review-lite-recovery)), which can move the tree.
7. `verification-required` (no verification outcome since opening, a nonempty open list, a later accepted verification ruling, an open `verification-recheck`, or a late fix that touches a required path and is unaddressed, per `covers` under [verification re-check](#verification-re-check): any non-doc file, test or `Test paths:` path, a file of a task owning a `check` criterion, or an undeclared path; the refusal names commits and remedy).
8. `checks-required` for a `missing` `inspect` then `review` criterion: an `inspection:SC<n>` ruling (`inspect`), the user's `manual-complete` (`review`) last, since a fix or re-check moves the tree and stales them.
9. `story-required` (at every plan Risk, no valid [story](templates/walkthrough.md#story) of the delivered diff; the message names the part to fix, and [`report render`](#report-render) lists every problem).

A `story-required` or earlier gate refuses before the call writes the caller branch (`status show --resume` routes `story-required` to `report render`). A rerun of a started write skips every gate after `review-confirmation-required`.

### worktree deliver recovery

Read after a refusal before the sync, or a sync, write or commit refusal of `worktree deliver`, or after an interrupted call.

Before the sync and the gates: `reopen-required` (the integration source changed after its delivery landed; the message says how to go on, see [worktree reopen](#worktree-reopen)) and `move-pending` (an interrupted `worktree reopen`, `drop` or `squash`: rerun the one that the message names).

Sync. The caller sync needs Git 2.38 or later (else `recovery-blocked`). `caller-moved`: the caller left its recorded branch (another branch or detached) or is not at a descendant of the base; ask the user, as the refusal states. On the recorded branch, a descendant of the base records `sync-started {from,to,head}`, merges its HEAD into the integration worktree (hooks run) and writes nothing to the caller, then refuses `checks-required`: run `check run`, then rerun. A conflict refuses `sync-conflict` (records `sync-conflict {to,paths}`): resolve and stage every path in the integration worktree, then rerun; the call commits the merge as `synced {from,to,head,merge,resolved?,own?}`. A merge needs a clean integration worktree (`integration-dirty`). A Git failure refuses `recovery-blocked` with the cause: clear it there and rerun. Index changes of a `pre-merge-commit` hook stay staged and refuse `integration-dirty`: commit them with `worktree commit` or discard them. `resolved` lists conflict paths and paths where `merge` differs from the automatic merge.

Inspection carry. A `met` `inspection:SC<n>` ruling stays `inspected` across clean syncs and reopened bases only (no `resolved` path, no fix or repair commit) when every path the criterion or its `Review:` lines name is byte-identical. In those paths a directory covers its files, a task file counts only when named. Each `Review:` line needs an `artifact:`, `file:` or `path:` part naming only existing paths; a glob, glued text or failed Git read keeps `missing`.

Write and commit. Refusals before any caller write: `lock-held` (exit 3, another delivery owns it); `caller-dirty` (wrong branch, staged index, or a modified, untracked or ignored caller path overlapping a delivered one; the user commits or moves their own change, then rerun); `unsupported-sparse` (sparse checkout); `unsupported-entry` (delivered gitlink). Other caller changes stay. A stale earlier write of this session is withdrawn first (`withdrawn {dest,from,source}`; its unedited files return to caller HEAD content) and delivered anew; a `delivered-source` ref that the source does not descend from refuses `recovery-blocked`.
The commit runs with your message and the caller hooks. `staged-changes`: a staged path outside the delivered ones, or one that differs from the source. `delivered-content-changed`: a delivered path differs from the source. `commit-failed` restores the index and leaves the changes in the caller: repair the cause and rerun. `caller-moved` after the write: rerun when the caller is on the recorded branch at a descendant of the base, else ask the user. `commit-differs` (the made commit lacks parent `from` or the source tree): it stays in the caller, recorded as `commit-differs {commits}` and not as landed; rerun to merge it into integration, where checks run. It counts as work once that sync lists it under `own`, which needs the caller branch to hold it still. `differing` lists delivered paths that hooks changed, with a `warning`; hook edits elsewhere go undetected.

Recovery. Rerun after any interruption. A resumed write accepts delivered paths equal to base or source; another path refuses `caller-dirty` naming it: where an earlier write can have changed it, restore it with `git restore --source=<ref> -- <path>` or discard it; else commit, stash or move it. A commit made but not recorded syncs into integration like any caller commit. Also `integration-pending` and `no-integration`. A delivery record holding `mode` needs a new session.

### worktree reopen

Arguments: `worktree reopen --session <session> [--include <commit>[,<commit>...]]`. Starts a follow-up of a delivered session, as [the follow-up guide](follow-up.md) says; works before and after `report complete` and cleanup, any number of times. It puts the integration checkout at the content of the caller's HEAD, creating a removed one, and never writes the caller's files, index or branch. Earlier tasks, reviews, checks and proof still count.

The follow-up includes by itself each pending steering commit: one that a [`steering:` note](#note) names, on the caller's branch after the first delivery, with exactly one parent and not already part of the work. `--include` names further commits made outside Dispatch that the user calls part of this work. Each needs one parent and must be on the caller's branch, after the first delivery and not already part of the work, else `invalid-input` names it. An included commit needs a proof decision like a fix, and a light review or a full round, whose integration review reads from the parent of the oldest included commit to the integration HEAD.

Result: `{path, followUp, base, included, others, othersTotal, reused?}`. `path` is the checkout, relative to the session; `followUp` its number. `others` lists the newest commits since the last landing that the work does not hold, and `othersTotal` counts them all: tell the user, who can name one that belongs. An open follow-up returns `reused: true`; it refuses an include that it does not hold (`invalid-input`), so land it first, then reopen with it.

Refusals: `undelivered` (nothing landed, so the session still takes changes), `invalid-input` (a closed session, or a design session or its increment: make a new plan), `caller-moved` (the caller is off the recorded branch or no longer holds the delivered commit), `recovery-blocked` (the integration branch or checkout holds a commit that was not delivered; the message says how to keep it), `integration-dirty` (Git cannot move the checkout over its uncommitted edits), `move-pending` (rerun the action that the message names first). Rerun after any interruption.

### worktree drop

Arguments: `worktree drop --session <session> --reason <reason>`. Ends the open follow-up without a delivery and returns the session to its delivered state. Only the user drops work ([user gates](decision-frame.md#user-gate-boundaries)). The spec, plan, story, page and verification summary get their content from the reopening back, and the dropped versions move to `<session>/.state/follow-ups/<n>/dropped/` with the review rounds and verification files of the follow-up. A drop leaves the caller's branch as it is: when a commit there still holds changes of the follow-up, name it to the user.

Result: `{dropped, ref, restored, removed}`. `dropped` is the number of the follow-up; `ref` keeps its commits; `restored` and `removed` list the files put back and moved away.

Refusals: `invalid-input` (no open follow-up, a closed session), `integration-dirty` (commit the edits with `worktree commit`, so that the ref keeps them), `sync-pending` (finish the caller sync with `worktree deliver`), `undelivered` (commits in the caller hold changes at paths of an unfinished delivery: finish it with `worktree deliver`, or have the user revert the commits that the message names, then rerun), `caller-moved`, `caller-dirty` and `unsupported-sparse` (the files of an unfinished delivery cannot be withdrawn safely; clear the cause: the message names it, or the caller is a sparse checkout), `recovery-blocked` (the checkout is unregistered or off its branch), `move-pending` (rerun the action that the message names first). Rerun after any interruption, before other work.

### worktree squash

Arguments: `worktree squash --session <session> (--commit <message-file|-> | --message <text>)`. Replaces the commits of this work, named ones included, by one commit with the same content and your message. The message needs a blank line after its title, else `invalid-input`. It rewrites the user's branch, so run it only when the user asks for it. It leaves the caller's files and index alone and pushes nothing. Commit hooks do not run, because the content passed them already; the commit is signed when `commit.gpgsign` is true.

Result: `{commit, replaced, ref}`. `replaced` lists the old commits, oldest first, and `ref` keeps them. Then run `report complete` again, because the page names the old commits until it does. To undo a squash that is still the newest commit, the user runs `git reset --soft <ref>`; the session cannot reopen while its branch lacks the squashed commit.

A refusal leaves the branch as it is. `caller-moved`: the caller is off the recorded branch, or the commits of this work are not the newest ones in one unbroken line. `invalid-input`: a closed session, no landed delivery, an open follow-up, only one commit, a commit that a remote branch known to local Git holds, or a delivery without changes whose commit nobody can attribute. Tell the user the reason and leave the commits separate. Also `no-integration` (no integration was opened), `commit-failed` (Git could not make or sign the commit: clear the cause and rerun), `lock-held` and `move-pending` (rerun the action that the message names first). Rerun after any interruption: it finishes a squash that already moved the branch, also under newer commits.

### worktree close

Arguments: `worktree close --session <session> --reason <reason>`. Result: `{closed, reason}`, ending an integration retained for recovery; `closed: false` when none was opened, with nothing recorded. Refusals (`usage`): blank reason or unexpected task argument. Closing records state; it does not establish verification or satisfy the [user gate](decision-frame.md#user-gate-boundaries).

### worktree cleanup

Arguments: `worktree cleanup --session <session>`. Result: `removed` paths and `kept` rows with `path` and `reason`. Failure rows may also include `code`, a bounded `message` and a session-relative `recoveryPath` for a stranded recovery sibling; unpreserved rows may list changed `paths`, an ignored folder as one entry. If a per-path removal or later registration/ref operation fails, the result is `ok: false`, exit 2, reason `cleanup-incomplete`; its value retains all known progress. A path may appear in both arrays when the directory was removed but Git registration, pruning or ref release failed. Read these arrays even at exit 2.

Reason `caller-cwd` means the caller's working directory is inside the path; nothing was removed there, so change to the repository root and rerun. Kept unowned, non-terminal or unpreserved paths do not always make the operation incomplete, but require inspection and a recovery or retention decision before handoff. Refusals: unexpected task argument (`usage`), session lease or pre-removal Git/filesystem fault. A refusal before per-path cleanup returns its own reason and message rather than a partial cleanup value. See [cleanup](worktree-cleanup.md) for retained refs, external locks and retry limits.

### worktree create

Arguments: `worktree create <task> --session <session> [--relaunch] [--tier coding] [--brief]`. Result: task, launch, worktree path, restored/relaunch markers. With `--brief` it also renders the writer brief: the [brief render](#brief-render) gates that need no launch (approval, confirmation or level gate, readable bound spec and plan, plan lint, task selection, host config, `config-invalid` when a `utility` tier has no `utility` entry) run before any worktree or record; the value adds `briefPath`, `brief` (the render value) and plan-lint `lintWarnings`.
`--tier coding` escalates a task whose `utility` writer failed checks or code review, without a plan edit. Effective tier, highest first: this flag, the task's latest `launched` `tier`, the plan's `- Tier:`, `coding`; so an escalation persists for later launches. Any other `--tier` value is `invalid-input` (a lower tier is a plan decision). On a reused open launch the flag supersedes it, and the result names the new launch. Call by launch state:

| Launch state | Call |
| --- | --- |
| Open, HEAD at base | `worktree create <task> --relaunch --tier coding --brief` |
| Open, one commit beyond base | [Land](#worktree-land) it, then a fresh coding fix brief on the integration worktree; or abandon and create fresh |
| Open, two or more commits beyond base | Abandon and create fresh |
| Finished, not integrated | Integrate it, then a fresh coding fix brief on the integration worktree; or [`worktree abort`](#worktree-abort), then create fresh |
| Landed | A fresh coding fix brief on the integration worktree |

"Abandon and create fresh" is [`worktree abandon <task> --reason <text>`](#worktree-abandon), then `worktree create <task> --tier coding --brief`. Each discard (`abandon`, `abort`) follows the [user gate](decision-frame.md#user-gate-boundaries).

`plan-review-open`: the session's first launch waits for the plan review, also after approval, and refuses before any worktree or record. Settle the step that [status show](#status-show) names; after the first launch the refusal never applies.

`baseline-pending`: the session's first launch also waits for the baseline [`check run`](#check-run) when the plan has commands, and refuses before any worktree or record (after `--brief` approval and lint gates); run `check run`, then rerun `worktree create`.

The call also [refreshes](#check-run) an unused integration checkout.

A render failure keeps the worktree and open launch; rerun with `--brief`: a Git worktree at the recorded base renders without creating; another existing directory refuses `writer-open`; a missing one `stale-worktree` (restore with `worktree create <task>`, then rerun with `--brief`). `--brief --relaunch` relaunches only a launch whose brief file exists; without one it reruns that render.
Refusals: unknown task, `prerequisite-pending` (names prerequisites without an `integrate` `done` record; nothing is created; a relaunch or restore skips this gate), `stale-worktree` (also an unlaunched crash worktree that lacks an integrated prerequisite, which is kept), `writer-open`, `candidate-pending`, `no-open-launch`, `missing-worktree`, `submit-pending`, and before any other gate `reopen-required` or `move-pending` as for [commit](#worktree-commit). Before `--relaunch`, establish that the old writer has stopped.

### worktree land

Arguments: `worktree land <task>[,<task>...] --session <session> [--no-check | --no-reuse] [--ack-stale <rationale>]`. Lands comma-separated distinct tasks in order: per task submit then integrate, skipping recorded steps (submit: launch `finished`; integrate: `done`). Then, unless `--no-check`, one [`check run`](#check-run) of the plan commands runs after the last task, on every call (`--no-reuse` passes through; with `--no-check` it is `invalid-input`; no plan command gives `check: null`). `--no-check` defers checking; `worktree deliver` and `report complete` still need a pass or waiver per command. Call it after the writers stop. The first failure stops the call, keeps earlier tasks and, with several, names the task; a rerun resumes there; a failing check's value lists each failed `command` and `log`. A pick that changes nothing lands as an empty commit, and a rerun of `land` finishes a pick whose conflicts are all staged. A candidate goes stale when its task section changed since its launch or a later `edit` record names the task in `affects`: rerun with `--ack-stale <rationale>` to accept it.

Submit accepts each path that the task's Changes list and each unlisted test file (a test by name or folder, or at or below a `Test paths:` entry), added, changed or deleted. Any other unlisted path is `out-of-scope`, and so is a test that a task lists when neither task is a direct or transitive prerequisite of the other.
Result: `{tasks: [{task, launch, steps, commit, undeclaredTests}], check}` (`undeclaredTests` holds the unlisted test files of the landed candidate, `[]` for none; steps `done`/`skipped`; `check` is the `check run` value, or null when no check ran).
Refusals keep exit 4, their reason, `step`, `help`. Submit: `no-open-launch`, `out-of-scope`, `submit-pending`, `no-changes`. Integrate: `missing-approval` or `missing-confirmation`, `unrecorded-change` or `intent-change` (an edit after the approval has no `edit` record, or its record is not `non-intent`), `reopen-required`, `move-pending` or `sync-pending` as for [commit](#worktree-commit), `integration-pending` (another task's pick), `no-candidate`, `stale-candidate`. `conflict` and `integration-abandoned` (run `worktree create <task>`) are exit 0, ok false; `checks-failed`, `mutated` and `dirty` are exit 4 after the tasks landed. Recover with [continue](#worktree-continue) or a `check run` rerun.

### worktree abandon

Arguments: `worktree abandon <task> --session <session> --reason <reason>`. Result: `{task, launch, path, abandoned}`; the writer snapshot is preserved. It accepts an open launch at any commit count. The snapshot is HEAD when the tested tree equals the tree of HEAD, else a commit of the tested tree with HEAD as its parent; the call writes the abandoned ref when the snapshot is not the base commit. Refusals: blank reason (`usage`) or no-open-launch. Preserve changes and follow the [user gate](decision-frame.md#user-gate-boundaries) when discarding work.

### check run

Arguments: `check run --session <session> [--no-reuse | --open]`. Runs every plan command once on the integration tree, in order, continuing after failures. Start it as a background command when the host supports one. Result: `{checks, executed, reused, failed: [{command, exit, log}], mutated, dirty}`; `checks` counts commands and `log` is an absolute path. Each command leaves one `.log` under `.state/evidence/` and one [`evidence`](#evidence) record.

- The checkout is unused while it is open with no writer launch, no started or finished sync or delivery, and a HEAD that is its recorded base or a commit the caller HEAD contains. When the caller HEAD or branch then differs from the latest `opened` record, `check run` and `worktree create` move it to the caller HEAD (a dirty one refuses `integration-dirty`) and record a new `opened`. Any other checkout stays as it is.
- `--open` opens or refreshes the checkout, runs no command and returns its path as `value.checkout`, for a plan's setup command. With `--no-reuse` it is `invalid-input`.
- A command passes when its latest run exits 0 on a clean, unchanged tree equal to the current clean HEAD tree; `check` criteria and the `contract` row are `verified` when every plan command passed.
- `integration-dirty`: commit or discard uncommitted work first. A command that changes the tree is `mutated`; later ones run on it and are `dirty`; neither proves a pass.
- A passing run on the exact same clean tree is reused (log hash checked), as its `evidence` record names it. Pass `--no-reuse` when gitignored files or external state (services, DBs, env, clock) changed, since tree identity covers Git-visible files only.
- A plan with no command returns `checks: 0` and opens no integration worktree, unless `--open`.
- Refusals: `invalid-input`, `integration-dirty`, detached caller, unreadable bound plan. `checks-failed`, `mutated`, `dirty` return exit 4 with the result, so a chained command stops.

### brief verifier

Arguments: `brief verifier [<values.json|->] [--json <json|->] [--constraints <text>] [--cycle <n>] [--checkout-path <path>] [--base <ref>] [--spec-path <path>] [--rows <id,...>] --session <session>`; values come from JSON (file, `-`, `--json`) or the flags, which set `constraints`, `cycle` (positive integer), `checkoutPath`, `base`, `specPath`, `rows`. It renders one verifier lead brief, with the `utility` launch values. [brief verifier recovery](#brief-verifier-recovery) holds the warnings and the refusals.
Rows: `rows` names carried rows, comma-separated, and renders the brief of one verifier that proves only those, with the `coding` launch values of the run level. Append only the record it returns, which also names the cycle's earlier unrecorded claims files.
Constraints: the lead plans its own proof from the spec, diff and credited checks. Pass `constraints` only for a hard safety or environment limit, a user concern or a non-obvious non-goal; never probe methods or per-module test scripts.
Defaults apply only when a backing record exists: `checkoutPath` the open integration worktree, `base` its base, `specPath` the bound spec, `cycle` the open `verification-recheck` cycle, else highest recorded + 1, else 1. A standalone run names `checkoutPath`, `base`, `cycle`, and `specPath` without a `bind`.
Credited checks: with a bound plan the brief lists `<command> <session-relative path>` of each plan command whose latest [`check run`](#check-run) passed on the exact clean tree of `checkoutPath`, which the lead does not rerun; with none it runs the repository's checks once.
Runtime scenarios: with a bound plan, every brief holds its `## Runtime Scenarios` text.
Result: `briefPath`, `bytes`, `evidenceDir` (`<session>/verification/`), launch values, `warnings`, `record`: the cycle's [verification record](#integrate), with no `key`. When the lead returns, fill `head`, `reason` and `open` (accepted unfixed issue IDs, else `[]`), add to `claims`, in order, each later claims file and drop any never written, then `ledger append` it.
The brief names `<evidenceDir>/<cycle>/claims.json` and `<evidenceDir>/<cycle>/report.txt` (`claims-<k>.json`, `report-<k>.txt` for later runs, k from 2). It carries the latest record's rows plus unrecorded rows of the cycle's claims files, so a replacement lead continues; the lead grades only what a fix touched and runs [lint run](#lint-run) on the claims file before returning.

### brief verifier recovery

Read after a refusal of `brief verifier`, or for a warning in its result.

`warnings` names: non-next `cycle`, `checks not credited`, `runtime scenarios missing`, uncarried claims file, reused row ID, unreadable HEAD, increment scope.
Credit: `no plan check earned credit for <n> command(s)` ending `(missing)`, `(dirty)` or `(stale)`: run `check run` (for `(dirty)`, commit or discard first).
Runtime scenarios: `runtime scenarios missing: <reason>`: the plan cannot be read or parsed; fix it and render again.
Refusals (`invalid-input`, write nothing): missing, unknown or malformed values, blank JSON values, a verification directory outside the session. Flags beside JSON are `invalid-input`. An ID that no carried row holds is `invalid-input`. A blank or unknown JSON value is `invalid-input`. A value with no default is `invalid-input`.

### ledger append

Arguments: `ledger append [<record.json|->] [--json <json|->] --session <session>`. Exactly one source: `<record.json>` (a path), `-` (stdin) or `--json <json>`, each one object or a non-empty array (all or none). Above 4,096 bytes or when quoting is fragile, use `-` or a file. In Windows PowerShell 5.1 never use `--json`: pass a file, or set `$OutputEncoding = [Text.Encoding]::UTF8` before the pipe.
Record: `{"kind":"note","by":"orchestrator","key":"note:sync","data":{"text":"Synced the caller branch."}}`. Every record needs `kind`, `by` and `data`.
Result: `seq`, `deduped`; a `record` is the next one to append (`level` or `approval`); an array adds `count`, `results` (`{seq, deduped}[]`; `deduped` true only when all deduped). A ruling on a bound plan/design review, or a bind of one with saved rounds, adds `findingsSection` (`updated`, `unchanged`, `skipped` with `findingsSectionReason`). A [`steering:` note](#note) adds `pendingSteering`, the pending steering commits (0 in a session that cannot reopen), omitted when Git cannot tell.
Refusals: no source or several, unreadable JSON, `lint-errors` (a new [bind](#bind)), `invalid-record` (also an empty array, an approval with no bind, a bad `increment` record, and an accepted ruling of a round whose `findings.json` has `stepBack` when neither batch nor ledger has its `step-back:<review>:<round>` ruling), `verification-claims` (a verification record's `claims`/`corrections` path, file, row, reuse, `no-op` or unnamed-file refusal; see [verification claims recovery](#verification-claims-recovery)), `missing-key`, `user-only`, key conflict, invalid edit chain, `approval-stale` (artifact keys or hashes differ from the bind). A verification record also runs the [lint run](#lint-run) claims checks. A `fix-review-lite:` note declaring `mode=skipped` is `invalid-input` for every author: only `brief fix-review-lite --skip` proves a skip. Fields and authorship are below. A `writer`, `integrate` or `increment` phase that the toolkit writes appends with a warning: append one only to repair a missing record, because later steps trust it.

### verification claims recovery

Read after a `verification-claims` refusal from `ledger append` on a verification record.

- Unnamed valid `claims*.json` files: a non-`no-op` append refuses when gap-free unnamed `claims*.json` files remain in the cycle folder (even when `claims`, `outcome`, and `open` are omitted). Add the files you want recorded to `data.claims` in order, or retire any superseded, rejected, or abandoned file by renaming or removing it outside the `claims*.json` pattern before retrying.
- Refused claims file or row: continue its author once for a corrected file holding all of its rows and concerns; name the replacement file instead and retire the old file outside `claims*.json`. A file with no good rows stays out: grade its rows `not proved` in `corrections.json` (checked by `lint run`), then retry.
- After a refused write, save inline text at its path before retrying.
- Reused row ID: give the new claim a new row ID, or keep the carried `req` and `claim`.
- `no-op` with named claims: omit `claims` and `corrections` for an explicit `no-op` record.

### ledger query

Arguments: `ledger query --session <session> [--kind <kind>] [--key <key>] [--since <seq>]`. Result: the matching full records. Refusals: positional arguments (`usage`) or invalid filters. Invalid `kind` names the allowed record kinds; invalid `since` gives the nonnegative safe-integer shape.
Tool-written phases, as `ledger query` reads them (IDs are full Git object IDs, `resolved` paths): opened {path, branch, base, `dest` {branch,path}}; started {task,candidate}; conflict {task,paths}; done {task,commit}; abandoned {task,candidate,reason}; fix {commit,reason,reviewFix?}; sync-started {from,to,head}; sync-conflict {to,paths}; synced {from,to,head,merge,resolved?,own?}; withdrawn {dest,from,source}; deliver-started {dest,from,source}; delivered {dest,from,source,noop?}; committed {commit,source,differing?}; commit-differs {commits} (from `worktree deliver`); closed {reason}; reopened {from,to,head,merge,`included` [{commit,reason}],reviewFrom?}; dropped {reason,head,ref}; squashed {commit,replaced,ref}; move-started {action,from,to,`end`: the data of the row that ends the move}; move-cancelled {action}. Only `ledger query` shows the rows of a dropped follow-up or a cancelled move: every other reader takes the session as if they had not happened. `verification-brief` (tool; `{cycle, briefs}`, key `verification-brief:<cycle>:<brief file name>`) records each verifier brief. A delivery record holding `mode` is invalid: start a new session.

### doctor run

Arguments: `doctor run --session <session> [--level <level>] [--probe]`.
Result: integrity, `ledger`, config path, `problems` (also a host with no `utility` or `coding` entry), `warnings` (malformed `pricing` entries, ignored, never blocking; [price overrides](readme/configuration.md#override-rates-for-cost-estimates)), level, `coding` (configured models, effort, `launchAs` per platform), `writeConcurrency` (`write-concurrency`, default 5: active task writers and verifier-lead verifiers), `host` (`{platform, source}`: the declared host and `declared`, else `null`/`none`), `utility` (per `claude`, `agy`, `copilot`, `opencode`, `codex`: `contextLimit` tokens, `readingBudget` KB of file and command output, `launchAs`; any level), `sandboxRemoved` (reasoning targets an unpinned roster drops for sandbox), `codingByLevel` (declared host's coding launch per level; with a declared host `coding` and `utility` list only it), `reasoning` (per platform `levels`, `targets`, `sandbox`; `nativeSubagentsOnly` platforms only on their host). `--level` selects coding models.
`integrity` is `{status: "fault", error}` when the check throws; `ledger` is `{status: "ok"}`, `{status: "fault", error}` (`reason: "ledger-corrupt"`; level resolves `medium`) or `{status: "skipped"}` under `--level`.
When `ok` is false, `reason` is the highest of `integrity-fault`, `integrity-drift`, `ledger-corrupt` or `fault`, `config-invalid`, then `probe-failed`; `missing-manifest` keeps `ok` true.
`--probe` checks configured `reasoning` live: `probes` (`platform`, `binaryFound`, `version`, `readiness`, `sandbox`, `failureCategory`, `remediation`) and `probeSummary` (`ok`, `failed`, `unprobeable`, `unverified`). A failed probe sets `ok: false`, `reason: probe-failed` when nothing ranks higher.
Refusals: positional arguments (`usage`), invalid config.

### status show

Arguments: `status show --session <session> [--resume]`.
Without `--resume` the result has ledger summary, artifact hashes, worktrees, writers, integration state, `reviews` (`budget` per review), `openRepositoryChanges` (`[{review, round, reportSeq, repositoryChanges?, repositoryCheck?, rerunPending?}]`), `lateFixes` (`{afterProof, unaddressed, decision?, fixes: [{commit, state}]}`; `afterProof` counts fix commits past the proved head; `decision` names the pending choice while `unaddressed` > 0), `verificationWarnings` (`{integration, other}`), `rejectionWarnings` (unconfirmed MUST rejections; an `approval` append returns them too).
`owedLite` (`{kind, review, round, commits?}`) is the [code debt](#brief-fix-review-lite-recovery), else the newest plan or design round with accepted fixes and no note matching the current hash, unless an accepted `MUST` or pending `MUST` rejection requires a round or a started one is unfinished. `warnings` includes `spec-status-pending`: rerun `lint run <spec> --confirm "<quote>"`.
A `writers` row has `untouched: true` for a clean worktree at base with no report, which does not prove its writer stopped ([interruption recovery](implement-recovery.md)).
With `--resume`: `next`, `reason`, `action` (`<verb>[ <subject>]`; absent for `complete`, `spec-missing`, `spec-unconfirmed` and a `design-complete` that owes no diagnostics), `guide` (the skill-relative path of the one guide that an `implement` run reads for this action; a `design` run reads it when it names `verbs/design-implement.md`; every other verb keeps its own guide; absent for `state-unreadable`, `gate-blocked` and `delivery-blocked`) and as apply `round`, `evidence`, `owedLite`, `lateFixes` (`{afterProof, unaddressed, decision?}`), `untouched`, `resumeRef`, `increments`, `designSession` (every result of an [increment session](#session-seed-increment): the absolute folder of its design session).

`governing` is always present: `{spec, plan?, design?}` from the latest `bind`, else `{spec}` from the session folder, else `{objective}`; its paths are repository-relative, while the other pointers, `guide` excepted, are session-relative. Run `action` at its step in the guide that this reading rule gives; [implement recovery](implement-recovery.md) explains single-word resume actions. An open follow-up names [the follow-up guide](follow-up.md) in place of the finish guide. `move-pending` means an interrupted `worktree reopen`, `drop` or `squash`: rerun `action` before anything else. `follow-up-empty` means that the follow-up holds no change yet.
While the ledger is readable and no plan is bound, `documents` lists the file names of the specs, context maps, designs and draft plans at the session root, when there are any.
A session with no bound plan or design, increment sessions aside, reports its spec: `spec-missing` (the session folder holds no spec and no `confirm` is on record, as in an empty session), `spec-unconfirmed` (the folder holds specs and the latest `confirm`, if any, matches none of them) or `plan-pending` (`action: "plan"`; it matches one, or a `confirm` is on record and the folder holds no spec). `spec-missing` and `spec-unconfirmed` are facts and name no owed step, because a `review` or `verify` run needs no confirmation and a dropped draft stays unconfirmed. Before the first bind, any content change outside the `Status` line makes a confirmed spec unconfirmed. A large result prints only `reason; action` as `summary`; read the pointers at `path`.
Before the first writer launch, with or without an integration checkout, a bound plan resumes at the first that applies: an owed lite review, a required or unfinished follow-up round, the latest plan review round's open step, the plan gate, then `baseline-pending`. The plan gate gives `approval-pending`, or `gate-blocked` for `missing-confirmation` and `level-unapproved`, which no approval clears. `baseline-pending` means a plan with commands has no checkout, an [unused checkout](#check-run) lags the caller, or a command has no recorded run, passed or failed, on the clean tree of the integration HEAD.
`next: inspect` with `action: status show` (`state-unreadable`, `gate-blocked`, `delivery-blocked`, escalations) means `evidence` names the blocker; clear it first. For the plan gate, also under `approval-pending`, `evidence` is the reason with which `worktree create --brief` and [worktree land](#worktree-land) refuse, plus the changed artifact (`unrecorded-change: plan`): a [confirm](#confirm) clears `missing-confirmation`, and a non-intent [edit](#edit) record clears `unrecorded-change` without the user. A level that staffs no code round goes straight to the delivery gates. `report complete` ending: `next: "done"`, `reason: "complete"`; a later non-`note` record returns it to `delivered`. An increment session reads `next: "continue"`, `reason: "increment-landed"`, `action: "ledger append"` instead of `complete`: append its [`increment`](#increment) `completed` record to `designSession`, then resume that session.
A design session takes the [design-session routes](#increment).
A repository-change report stays open (`rerunPending: true` until round `<round>+1` finalizes) until closed: a `note` keyed `repository-changes:<review>:<round>:<reportSeq>`; a user rerun decision is keyed `repository-rerun:<review>:<round>:<reportSeq>`, then `review run`. The [repository-change rule](review-coverage.md#repository-changes-from-native-voices) says which applies and who records it.
Refusals: positional arguments (`usage`), invalid state, Git or filesystem fault.

### lint run

Arguments: `lint run <artifact> --session <session> [--edit <fields.json|-> | --json <json|-> | --class <class> --rationale <text> --affects <id[,id...]> --diff-ref <ref>] [--confirm <quote>] [--fix-review-lite] [--fix] [--cycle <n>]`. Pass the artifact path positionally.
Result: kind, hash, errors, warnings (`L<line|-> <code>: <message>`, errors first). While no plan is bound, an unbound plan or design with a confirmed spec and no errors returns its `bind` record in `record`; weigh its warnings before the append. Maps use raw hashes; other artifacts canonical hashes. [lint run recovery](#lint-run-recovery) explains the errors, the claims warnings and the refusals.
`--edit`, `--json` or the four flags record an edit of a bound spec, plan or design, and `--fix-review-lite` then renders its [lite review](#brief-fix-review-lite); [edit](#edit) holds their fields, `before` and refusals.
`--confirm <quote>` ([confirm](#confirm)) runs on the bound spec, or any spec before the first bind; value adds `hash`, `confirm: {seq, deduped}`, `stamped`.
A `claims*.json` or `corrections*.json` session file is checked read-only with the grammar `ledger append` applies (corrections rows are `not proved` only; non-HTTPS `evidence` must exist in the session). The cycle comes from `verification/<cycle>/` or `--cycle <n>`. Result: `hash`, `rows`, `cycle`, `warnings`.
`--fix` (`.plan.md`, `.context.md`) repairs, lists `fixed`, then lints. On a context map it completes each short path or bare file name that exactly one file of its `Commit:` ends with; any other reference stays reported. On a plan it syncs Task Map titles from the `### T<n> — <title>` headings.

### lint run recovery

Read after an error, a warning or a refusal of `lint run`.

Context map: needs a `Commit:` that resolves (`context-commit`); each cited path is checked against it, so an explorer runs no per-path Git. Outside `Coverage` and `Precedent`, only a backticked path with a line ref is a citation. In those two, a path with a slash must exist. A bare file name with an extension and no line also counts when it matches a committed file, and is then a `context-ref-missing` error unless it exists as cited. Any other token without a line and without a slash counts only when it exists. A citation of an untracked, ignored or since-edited path warns `context-uncommitted` unless marked `(uncommitted)`; a deleted or outside-repository path is a `context-ref-missing` error. A map refuses `--edit` and `--json`.
Plan: at most one `- Tier: utility|coding` per task (`task-tier`); `[MODIFY]`/`[DELETE]` may group paths. Under a design `Parent:`, `design-traceability` covers paths outside the increment's Paths row (a warning until the design is bound in the ledger) and an inherited contract without the increment ID or a summary.
Design: structural defects are errors, including `missing-boundary-tokens` (`Rollback boundary` or `Affected contracts` needs `none` or a backticked span); `increment-behaviour`, `section-order` warn. A design cites every spec REQ in `## Approach` (`unsatisfied-requirement`).
Governing spec and design come from the bind, else `Parent:` pins: a bound path missing or unreadable is `governing-missing`; an unresolved pin without a bind warns. A design-bound plan is checked against its increment's REQs (`scoped-requirement-missing`). Invalid `path:line` or `path:start-end` refs in governed sections (not fences or HTML comments) are `broken-citation`.
A claims or corrections file: A row that gives a carried row ID another REQ or claim is a gap too, as at the append. Its `warnings`: `report-missing` when `report.txt` beside `claims.json`, or `report-<k>.txt` beside `claims-<k>.json`, is absent; `REQ gaps` for an in-scope REQ without a row; `no block` for a `not proved` row of a claims file that answers a REQ or a runtime scenario and has no `block`; `block without evidence` for a `not proved` row of a claims file that `attempt` or `tool` blocks and that cites no `evidence`; `scenario only read` for an `inspected` row that answers a runtime scenario; `process words in claim text` for an insider phrase in a claim, action, observed, reason, caption or limit, naming each place and phrase. It refuses `invalid-input` naming every gap, also with `--edit`, `--fix` or `--fix-review-lite`.
`--fix`: it refuses `invalid-input` after a plan approval or saved plan review (use `--edit`), for another artifact kind, an unreadable or parse-critical plan, or with `--edit`, `--cycle`, `--fix-review-lite`.
`--confirm`: If a crash leaves the stamp missing (`spec-status-pending` in `status show`), rerun the same call.
Refusals: unreadable or unknown artifact (`invalid-input`), `lint-errors`. [edit](#edit) and [confirm](#confirm) hold the rules of `--edit` and `--confirm`.

### diagnostics render

Arguments: `diagnostics render --session <session>`. No positional arguments.
Result: `diagnostics.md` in the session folder, for the whole session, as `report complete` renders it. A design session (no `increment` in its manifest, latest `bind` has a `design`) also covers each completed increment's session; an unreadable one adds a `warnings` entry and the render succeeds. Format: [diagnostics format](diagnostics-format.md).
Refusals: positional arguments (`usage`); `diagnostics-failed` (exit 4) leaves the earlier `diagnostics.md`; the earlier `diagnostics.json` stays after a failed render or a failed removal, and is gone after a failed report write. Treat it as a non-blocking note.

## Ledger records

Append JSON objects with kind, by, data, optional key and optional quote. Allowed by values are user, orchestrator and tool, except the user-only rules below. Tools supply seq and at on storage. Use stable explicit keys for bind, approval, confirm, level, escalation, edit, ruling and note; remaining kinds can derive idempotency keys. Reusing a key with different content refuses. Preserve quotes verbatim; never invent user evidence. Every read validates each stored record again: a malformed one refuses `ledger-corrupt` with `invalid record at seq <n>[, kind <kind>]: <cause>`, and the cause names the failing field.

### bind

data: `spec` and at least one of `plan` or `design` are artifact paths: repository-relative, or absolute (backslash, drive and Git Bash `/c/...` forms) inside the repository root. The record stores the canonical repository-relative forward-slash form with on-disk casing, so every form of one file dedupes. A path outside the repository, one with a NUL byte or `..` segment, one whose form differs from the root's, or one that names no existing `.<kind>.md` file refuses `invalid-record` with the cause. Design-only work binds spec/design before a plan exists; later bind the complete spec/plan/design set. Implementation operations require a bound plan. Optional `hashes` (`{spec?, plan?, design?}` canonical hashes of the bound files; a file unreadable at bind time gets none) is stored-only: the append records the current hashes when it first stores a bind key, an input that carries it refuses `invalid-record`, and a replay of the same bind after a file change dedupes and keeps them. A [lint run](#lint-run) without errors returns it in `record`. Requires a key, such as `bind:<slug>:1`; a later bind takes a new one. Allowed by: user, orchestrator, tool.
The append of a new bind lints the plan it names, else the design: lint errors refuse `lint-errors` (exit 4) and store nothing of the batch, and warnings return as `value.lintWarnings`. A replay of a stored bind dedupes and lints nothing.

### approval

data: `spec` and at least one of `plan` or `design` are the canonical hashes that `lint run` reports, not file digests, forming one approval tuple (a reply's `record` holds them while approval is next); their artifact keys must equal the `bind` artifact keys. A tuple with `design` and no `plan` is the design approval of a design session. Optional boolean `allIncrements` is stored, never compared with `bind`: on a design approval it lets the orchestrator approve each increment plan without returning to the user, and it covers increment plan approvals only.
Optional `delegatedFrom` is the repository-relative path of the design session, stored and never compared with `bind`: it marks the orchestrator's plan approval in one increment session, by orchestrator with the user's design quote, a `plan` hash and no `allIncrements`. The ledger refuses it (`invalid-record`) unless the path holds a session database inside the repository whose ledger records `increment:seeded` for this session; the design session's latest design approval is by user with `allIncrements: true`, a byte-identical quote and current hashes; the bound plan lints with no errors, whatever its warnings; no escalation is open; and the latest reviewed plan round that covers the plan hash (directly or through recorded non-intent edits), with any confirmation-only round after it, leaves no MUST finding unsettled, where only a rejected MUST with a rationale that the review confirmed is settled.
Requires a key of its own, never the `bind` key. Allowed by: user only with a nonblank quote, or orchestrator under `delegatedFrom`. Writer briefs and integration require the plan tuple unless the level's `plan-review` targets are `0`; recorded non-intent edits may carry it forward to the current hashes.

### confirm

data: `spec` is the canonical spec hash of the user's intent confirmation. Requires a key. Record it with `lint run <spec> --confirm "<quote>"` (one-line quote; the bound spec, or any spec before the first bind), which lints, appends this record (key `confirm:<hash>`; the same quote dedupes, another quote refuses `key-conflict`) and then stamps the spec `Status` line; it refuses first, with no record, when the stamp would change the spec hash, a bound spec's hash differs from, or has no, newest bind hash, edit `after` or approval (record the change with `--edit`, or rebind with a fresh key when the bind stored no spec hash). Allowed by: user only with a nonblank quote. `review run` for plan or design and `gate` at every level refuse `missing-confirmation` unless the latest `confirm` hash matches the current spec hash, directly or through recorded non-intent spec edits.

### level

data: level selects low, medium, high, xhigh or max. Requires a key. Allowed by: user, orchestrator, tool for low/medium/high; xhigh/max require by user with a nonblank quote. A fresh append that changes the level returns the host's coding launch line at the new level as its `hint`. The reply to a first `bind` returns the record in `record`, its `level` empty.

### waiver

data: `reason` and exactly one of `command` or `criterion`. `command` is the exact text of a plan command; it excuses that command only, on any tree, so a pass of the command or a later failing command that the waiver does not name still counts. `criterion` names an `inspect` or `review` criterion. The append refuses `invalid-record` when the bound plan lists no such command, has no such criterion, or when the criterion is `contract` or a `check` criterion (name the failing command instead); it warns when the plan cannot be read. Allowed by: user only with a nonblank quote.

### manual-complete

data: `criterion`, `evidence`, optional `tree`. The append refuses `contract`, and one on a `check` criterion excuses no command: waive the failing plan command instead. Allowed by: user only with a nonblank quote. The append ignores an input `tree` and stamps `data.tree` with the open integration checkout's HEAD tree; it refuses `integration-dirty` while that checkout holds uncommitted work, and it warns and stores no tree when no checkout is readable. The tree joins the stored key as for an `inspection:SC<n>` ruling (`<key>@<tree>`), so an exact retry on one tree dedupes and a moved tree takes a new record. The record counts only for the tree it names, while the checkout is clean: a later commit, sync or uncommitted edit makes the criterion `missing` again, and a record without a tree never counts while a checkout is readable. A render without a readable checkout keeps the credit until a later `integrate` record has a tree-moving phase (any phase but `opened`, `verification`, `verification-brief`, `verification-recheck`, `final-integration`, `abandoned`, `closed`, `dropped`, `squashed`, `move-started` and `move-cancelled`).

### escalation

data: id, state (open/resolved), summary. Requires a key. Allowed by: user, orchestrator, tool. A resolved review ceiling id `ceiling:<review>:<ceiling>` requires by user with a nonblank quote and a summary prefix from the [review escalation options](review-coverage.md#review-escalation); `close:` and `defer:` apply only to `plan-` and `design-` reviews. `review run` opens the ceiling id with by tool. A refused resolution leaves the escalation open. A resolved `coverage:<review>:<key>` id requires by user with a nonblank quote and the `accept:` or `grant:` summary of [failed-slot coverage](review-coverage.md#failed-slot-coverage); the ledger refuses other authors and summaries. A `rejection:<review>:<finding>` id (opened by tool for a disputed or unanswered MUST rejection) is resolved by user with a quote; the rejection returns to pending, and its no-reply count restarts, while one more disagreement opens it again. Resolve recorded escalations with retained evidence.

### ruling

data: `subject`, `ruling`, `rationale`, optional `impact`, `trigger`, `fix`. Requires a key. Allowed by: user, orchestrator, tool. A review subject `review:<review>:R<n>-F<nnn>` and a verification subject `verification:<cycle>:V<n>` (no leading zeros) take ruling accepted/rejected/duplicate/deferred. A `step-back:<review>:<round>` subject records the [step-back outcome](review-fixes.md#step-back-procedure); repeat with key suffix `:<m>` from 2. `fix` (`proposed` or `alternative: <reason>`) is required on an `accepted` review ruling, else empty.
`impact` and/or `trigger` override rating dimensions on an `accepted`, `rejected` or `deferred` review finding ruling (an omitted one inherits); severity is derived. Revise with a new `key` (`:<m>` from 2): the latest sets status and severity, but `rejected` and `deferred` keep the higher rating, and confirmation, continuation and the delivery gate use the higher of original and corrected.
Refused `invalid-record`: invalid value, a `severity` key, `impact` or `trigger` on a `duplicate` or non-review ruling, a `review:` subject outside `review:<review>:R<n>-F<nnn>`, a finding absent, unreadable or lacking `impact`/`trigger`, or an unchanged rating. A lowered `critical` and any rationale pass.
`deviation:REQ-<n>` with `accepted` records an accepted spec deviation (warns when the spec or REQ cannot be checked).
`inspection:SC<n>` with `met`: the integration tree meets an `inspect` criterion (`invalid-record` unless the bound plan has it as `inspect`). The append stamps `data.tree` (input `tree` ignored), refuses `integration-dirty`, and warns with no tree when no checkout is readable. The stored key is `<key>@<tree>`, so a moved tree appends anew: Retry with the key you passed, not the stored one.
`concern:<cycle>:C<n>` records a verifier concern (`accepted`, `rejected`, `duplicate`, `deferred`, else `invalid-record`); no gate reads it.
`late-fix:<commit>` with `unaffected` (else `invalid-record`) records that the late fix leaves proof intact (`rationale` says why); it addresses it for [worktree deliver](#worktree-deliver) and can close a `verification-recheck`. It warns when no late fix matches (`late-fix subject <subject> matches no late fix`).

### note

data: text. For a confirmed standalone spec edit that cannot be recorded as a validated bound edit chain, include the spec path, before and after canonical hashes, diff reference, rationale and standalone review result path in the note. This fallback is weaker than a validated edit chain and grants no edit or approval authority. Requires a key. `steering:<full commit ID>` records a direct commit made after a delivery, which the next [`worktree reopen`](#worktree-reopen) includes; another form of a `steering:` key is `invalid-record`. Allowed by: user, orchestrator, tool. A note under a `fix-review-lite:` or `sync-review:` key is by orchestrator: `ledger append` refuses one by tool (`invalid-input`; only the toolkit mints one) and refuses `invalid-record` while its text holds a placeholder ([note grammar](#brief-fix-review-lite)).

### edit

Edit a spec, plan or design at its bound path, then record it with `--edit` (file or `-`), `--json` or all four of `--class`, `--rationale`, `--affects` (IDs), `--diff-ref`: fields `class`, `affects`, `rationale`, `diffRef`, optional `before` (JSON only). `after` is the current hash and `before` is derived from the chain; `before` is the newest hash on record among the previous edit's `after`, the approval hash and a spec's confirm hash; without one, the latest completed review round's target, then the `bind` hash. Pass it only for a path bound with no `hashes` (a differing one is `invalid-input`). Lint errors, bad input or an unchanged hash (`no-change`) refuse. Exact retries dedupe. Value adds `edit: {seq, deduped, before, after}`.
data: artifact (spec/plan/design), `before`, `after`, `class` (non-intent/intent/dependency/discard), `affects` (task IDs), `rationale`, `diffRef`. Requires a key. Allowed by: user, orchestrator, tool. For a confirmed spec revision before initial bind, retain canonical hashes, diff reference and rationale, bind the revised spec, then append its `edit` record. Non-intent edits extend approved hashes. Other classes need a new approval tuple under [revision protocol](spec-stage.md#revision-protocol). For each edited artifact per fix batch, run `lint run --edit`. Name every accepted finding the batch fixes in its rationale. The walkthrough page lists every edit under its departures from the plan.

### evidence

data: `command`, `tree`, `clean`, `before`, `after`, `exit`, `path` (the log, session-relative), optional `logSha256` (`sha256:<hex>` of the log), optional artifacts tuple. Allowed by: user, orchestrator, tool; `check run` writes these records from actual commands. A record names a command, never a criterion, and counts only for that command on the current clean HEAD tree.
`inspect` and `review` criteria hold no command. An `inspect` criterion reads `inspected` for an [`inspection:SC<n>` ruling](#ruling) on the current clean tree, or for one that clean syncs carry to it ([deliver](#worktree-deliver-recovery)). Without one, and for every `review` criterion, the row reads `manual` for a user `manual-complete` on the current clean tree, else `waived` for a waiver naming the criterion, else `missing`.
A `check` criterion and the `contract` row each hold every plan command and read `verified` when all passed, `waived` when each passed or has a waiver naming it and at least one is waived, and `missing` otherwise, listing the missing commands; a `check` criterion also reads `manual` for a `manual-complete` on the current clean tree, and `contract` never does. An `inspect` row whose only ruling is uncarried and on an older tree reads `missing` with reason `re-inspect`. Only `missing` blocks the criteria completion gate. Automated `verifiedStage` needs every plan command to have passed; `manual` and `waived` do not satisfy it.

### writer

data includes `phase` and `task`. launched adds path, base {commit, taskSection, seq} and `tier?` (`utility` or `coding`); finished adds `launch`, `candidate`; abandoned adds launch and reason. Allowed by: user, orchestrator, tool; worktree tools maintain actual lifecycle records.

### integrate

data includes `phase`. You author three: `verification`, `verification-recheck` and `final-integration`.
`verification-recheck {cycle,head,reason}` opens a [verification re-check](#verification-re-check), which also holds the `covers` and closing rules.
`final-integration {head,checks,outcome}`: `checks` non-empty command strings, `outcome` `passed`; append it after the design's final checks pass.
`verification {cycle,outcome?,head,reason,open,report?,reports?,artifacts?,dirty?,target?,spec?,claims?,corrections?,covers?}`:
- `cycle` positive; `head` a full commit; `open` issue IDs `<cycle>:V<n>`. `outcome` is derived (`proved`, `partial`, `no-op`); a different explicit value is refused. `proved` and `no-op` need `open` empty; `proved` and `partial` need `report` (the lead writes `verification/<cycle>/report.txt`, `report-<k>.txt` for run k from 2). `dirty` marks uncommitted changes.
- `reports` is an optional list; the append adds each `report*.txt` of the cycle. Every file that `report`, `reports`, `artifacts`, `claims` (session claims files), `corrections` (one file) or row `evidence` names must exist in the session (HTTPS passes for report, artifacts, evidence).
- `target` `integration` (default) or `other`. `spec` is a readable repository-relative path (forward slashes, no `..`, no scheme).
- `claims` and `corrections` files hold JSON `rows` and `limits`; claims add `concerns` (`id` `C<n>`, `questions`, `evidence`, `alternative`), corrections add `retire`. A claims `limits` key replaces the whole carried list (`[]` clears it, the last file with the key wins, and a limit dropped within one record warns); an absent key keeps it; corrections `limits` only add. The input holds no `rows`, `limits`, `specHash`, `gaps`, `concerns`, `retired`.
- A row has `id`, `req`, `claim`, `grade` plus: `observed` `action`, `observed`, `evidence`; `tested` needs a written `evidence` (`source` alone is refused); `inspected` `source`; `not proved` `reason` and, in a claims file, `block` (`attempt`, `approval` or `tool`; its absence only warns in `lint run`); `failed` `issue` `<cycle>:V<n>`. Optional `captions`: an object of non-blank text keyed by screenshot paths of the row's `evidence`. `source`: `path`, `path:n` or `path:n-m`. Row `id` unique per file. Corrections rows are `not proved` only.
- The append carries the latest non-`no-op` table of the same `target` and `spec` (`integration`: only since the opening) and merges by `id` (a same-cycle `observed` row outlasts a `tested` re-report). Reusing an `id` for another `req` or `claim`, or omitting a valid gap-free unnamed `claims*.json` file in the cycle folder on a non-`no-op` append, refuses `verification-claims`. `retire` removes rows for good (a re-submitted one is dropped with a warning). Outcome: open issues give `partial`; no claims or corrections file `no-op`; `proved` needs a non-empty table with no REQ gap, each row `observed`, evidence-backed `tested`, or `inspected` with a source and a `req` that names no REQ or `Runtime scenario`; else `partial`.
- With `spec` the append stores `specHash` and `gaps` (spec REQs no row `req` names whole; `REQ-1` is not `REQ-10`). An increment session counts only the increment's REQs (bound design Approach and `Scope`): an open issue that only rows of other REQs name leaves `data.open` with a warning.
- Append warnings: no row for the cycle, unmatched `retire` ID, `REQ gaps: <ids>`, no REQ list, renumbered concern (`reported` holds your ID), `covers <commit> in cycle <n> matches no late fix`, `covers in cycle <n> re-checks nothing (no-op record)` or `covers in cycle <n> re-checks nothing (record of another tree)`, `increment <id> REQ scope not applied: <reason>`. `brief verifier` warns `cycle <c> is not the next cycle <h + 1>`; a `verification-brief` cycle with no record warns `brief cycle <c> has no verification record`. The append also stores `rows`, `limits`, `specHash`, `gaps`, `concerns`, `retired`.

Allowed by: user, orchestrator, tool.

### verification re-check

No verification record yet: launch the first verifier under the [verify guide](verbs/verify.md) and record its cycle; there is nothing to re-check.

A re-check proves the fixes made after the last passing verification; [the finish guide](verbs/implement-finish.md#procedure) says when to run it. Open it with `ledger append` of an `integrate` `verification-recheck` record `{cycle,head,reason}` (no `report`, `claims` or rows): `cycle` is the highest recorded cycle, which it reopens, and `head` is the integration HEAD then.

- `covers` lists full commit IDs of late fixes the cycle re-checked (`[]` = absent). A late fix is a `fix` record, or an `included` commit of a `reopened` record, after the commit the proof tested (the first integration record with empty `open` that is not `no-op`). It is re-checked once a later non-`no-op` integration record lists it, unaffected after a later `late-fix:<commit>` `unaffected` ruling, else unaddressed.
- A re-check closes when a later non-`no-op` integration record at the expected head (the latest commit after the opening, else `head`) has empty `open` and `covers` every unaddressed fix; or, when fixes were unaddressed, each gets a later `unaffected` ruling with no commit after the opening. A later `reopened` record leaves a closed one closed. While open: `status show` routes `verification-pending` and `worktree deliver` refuses `verification-required`.
- A re-check that launches no lead closes with a verification record naming `spec`, `covers` and, as `report`, a corrections file that grades the affected rows `not proved` with the reason.

### increment

data: `phase`, `increment` (an ID `I<nn>` of the bound design) and `sessionDir` (the repository-relative, forward-slash folder of the increment session). A missing or malformed field refuses `invalid-record`. You author `completed` and `blocked`.

| Phase | Further fields | Appended by |
| --- | --- | --- |
| `seeded` | none | `session seed-increment`, by tool |
| `completed` | `commit` (full Git object ID of the landed caller commit), `plan` (repository-relative path) | orchestrator, after it verifies both |
| `blocked` | `reason` (nonblank) | orchestrator |

Every `increment` append requires `key` `increment:<id>:<phase>:<attempt>` with its own `increment` and `phase`, the attempt being one more than the increment's earlier rows of that phase, so a retry or a second block does not dedupe to the earlier record; a missing key refuses `missing-key` and another shape `invalid-record`. [Status show](#status-show) derives each increment's state from the latest record. Allowed by: user, orchestrator, tool.

A design session's resume result holds `increments`, which lists `{id, state, action, reason?}` per increment neither `completed` nor `waiting` (`blocked` adds `reason`). States: `missing` (session folder gone), `seeded`, `blocked`, `completed`, `ready`, `waiting`. An increment is active while `seeded` or `missing`, and only one may be active. Each entry's `action`:

| State | `action` |
| --- | --- |
| `seeded` | `status show --resume --session "<increment session>"` |
| `missing` | the [seed command](#session-seed-increment) |
| first `ready` in design order, while none is active | the seed command |
| each `blocked`, while none is active and none is `ready` | the seed command; the user's decision, not design order, picks one |
| any other `ready` or `blocked` | `wait`: rerun `status show --resume` on the design session when the active one completes or blocks |

A blocked increment holds back only the increments that depend on it. Seeding it again reuses its session and records a new `seeded` row.

A design session (no `increment` in its manifest, latest `bind` has `design` and no `plan`) takes these routes among others:

| `reason` | `next` | `action` | When |
| --- | --- | --- | --- |
| `spec-confirm-pending` | inspect | `confirm` | ask the user, then record the quoted `confirm` |
| `design-approval-pending` | inspect | `approval` | ask the user for design approval of the current spec and design hashes |
| `increment-missing` | continue | `session seed-increment` | the active increment's session folder is gone |
| `increment-active` | inspect | `status show` | one is `seeded`; resume its session |
| `increment-ready` | continue | `session seed-increment` | none is active and one is `ready` |
| `increment-blocked` | inspect | `session seed-increment` | a user decision picks the blocked increment to retry |
| `final-integration-pending` | continue | `ledger append` | first run the design's `## Final Integration` checks, then append `integrate:final-integration` for HEAD |
| `design-complete` | done | `diagnostics render` when diagnostics is on, else none | every increment completed and final integration recorded |

## Native-slot replies

On `native-pending`, launch descriptors under [native slots](platforms.md#native-slots), which also covers timed-out handles. While `cliWave` is `"pending"`, rerun immediately with unchanged arguments to start the CLI voices beside the native ones; otherwise rerun with unchanged arguments once the native replies are in, to consume them. When the round reports `repositoryChanges`, inspect them under the [repository-change rule](review-coverage.md#repository-changes-from-native-voices) before delivery or approval. Report capability blockers or failed coverage; do not fabricate a capture.

## Session commands

These commands run before tool calls; those with `--session-dir` also take `--session`. Each session folder holds one `session.db` with the ledger, manifest, tool-internal records and leases; agents read it with `ledger query` and `status show`, never the file. Every session-scoped action refuses a legacy folder with `legacy-session` (exit 4), and a lease wait or SQLite busy timeout refuses `lock-held` (exit 3).

### session init

`session init --objective "<objective>" --host <platform> [--session-id <id>]` creates/reuses retained workspace session state in the current Git repository. It uses the `--session-id` flag or the platform session identity when available and a generated fallback otherwise. Stdout: {ok:true, summary, path:<sessionDir>, reused:<boolean>, sessionIdSource, hostRules, instructions, doctor}; `reused` is true when an existing folder is returned and false when init creates one. `hint` is the next step: ground if new, resume if reused.
`sessionIdSource` is `env` for the flag or platform identity, which a later `session init` finds again, and `generated` for the random fallback, which the result flags with a warning: reactivate that session by directory. `--host` is required: pass your current platform (`claude`, `agy`, `copilot`, `opencode`, `codex` or an alias); a missing or unknown value fails with reason `usage` and leaves the manifest unchanged. Init records it as `host` in the session manifest; the toolkit takes the orchestrator only from that record. A legacy folder (`ledger.jsonl` or `manifest.json` without `session.db`) with the same identity refuses `legacy-session` (exit 4); init skips other legacy folders.
`doctor` is the host-scoped [doctor run](#doctor-run) report without a liveness probe or `codingByLevel` (a [level](#level) append hint gives the coding launch at a new level); read `utility`, `coding` and `reasoning` from it. Every `session init` and `session reactivate` prints `hostRules` (the host-role [dispatch rules](templates/dispatch-rules.md), plus the host and Windows rules that apply, and a pointer to the [diagnostics rules](diagnostics.md) when diagnostics are enabled) and follows them. `<session>/.state/briefs/host.md` holds `# Host brief` and the same text as a reference copy; `instructions` says to ground first unless earlier work holds, then follow `hostRules`. A render or write fault returns `ok:false` with no `instructions` and no `hostRules`; rerun `session reactivate`.
A doctor fault never fails the command: `ok`, `path` and `reused` still return with `doctor.ok: false`, `summary` reads `Session <action> complete; doctor <reason>`, and an unexpected doctor throw returns `doctor: {ok:false, reason:"fault", error, level:"medium", coding:{}, utility:{}}`. Failures return {ok:false, summary, reason:'usage'|'fault', help?} with exit 1 or 2; `help` names the section to read.

When multiple retained folders match the identity and repository, init returns exit 2 with `reason: "fault"`, `help: "session reactivate"`, `candidates`, `candidateCount` and `omitted`. The `candidates` array contains at most five folder names in ordinal order. `candidateCount` gives the full count and `omitted` gives the number outside the array. Init leaves retained sessions intact. Select a folder under the canonical repository's `.scratch/dispatch-skills`, or name a directory the list omits, and pass it to `session reactivate`.

Resume selection. After the [SKILL.md](../SKILL.md) resume rules, reactivate the user's selection, else a remembered directory (the session path that this conversation already used). Without either, `session init` reuses its session only for `sessionIdSource: env`; `generated` starts a new one, so run [session list](#session-list) and ask the user which retained directory to use. A bound plan alone cannot identify a session.

### session reactivate

`session reactivate --session-dir <session> --host <platform>` reactivates the same session idempotently and records the host as `init` does. Run it from the session's repository folder or from a worktree under `<session>/.state/worktrees/` (`session quota-reprobe` likewise). Tool actions run on that host. They refuse `invalid-input` for a `--host` of another platform and, if host-dependent, for no recorded host or an environment that names only other platforms. Run this to declare a missing host or move to another platform. A platform that sets no session variable, started from another's shell, passes `--host <platform>` (the recorded one) instead. Stdout: {ok:true, summary, path:<sessionDir>, reused:true, hostRules, instructions, doctor, resume, hint} with the same byte cap, `hostRules`, `instructions`, `doctor` (no `codingByLevel`) and fault handling.
`resume` is the value that [`status show --resume`](#status-show) returns, so make no second call: take the status from it and follow the resume rules of [SKILL.md](../SKILL.md). A fault there leaves `resume` out without failing the call, and `hint` then names that command. A tool reply with a `notice` field asks for this call.

### session quota-reprobe

`session quota-reprobe --session-dir <session> --platform <id> --mode <mode> [--model <alias>]` clears one quota key. Stdout: {v:1, action:'quota-reprobe', key:{platform,model,mode}, appliesTo:'future-waves'}. Omit model for the platform default (null). Platform and mode must match a known platform implementation. Changes affect future platform selection. It also clears the `(platform, model)` `empty-output` breaker for that key. Two consecutive review rounds in which a CLI slot's whole cascade ends `empty-output`, `not-found`, `model-not-found` or `timeout` send that slot to its reserve from the next round and from round 1 of later reviews in the session; this call resets those slots for the platform, and `review run --pins` bypasses the check for that round only: a pinned launch whose whole cascade ends `empty-output`, `not-found`, `model-not-found` or `timeout` keeps the trip, and a success or a mixed-class failure closes it.

### session list

`session list [--limit <n>]` lists the retained sessions of the current repository, newest first. It takes no `--session-dir` or `--host`; `--limit` is a positive integer (default 20). It reads the session folders under `.scratch/dispatch-skills/` and orders them by the `at` of the last ledger record, else `manifest.createdAt`. Stdout: {ok:true, summary, sessions}, with `sessions` empty when the folder is missing.
A row is `{folderName, objective, host?, lastUsedAt, status, unreadable?, error?, legacy?}`. `objective` is `manifest.objective`, else `manifest.sessionTitle`; `status` is the resume `{next, reason, action?}`. A legacy folder gives `legacy: true` and `status: null`, with `objective` and `lastUsedAt` from a readable legacy manifest, else null; every session-scoped action on it refuses `legacy-session`. An unreadable ledger keeps the manifest fields with `status: null`, `unreadable: true` and `error`; an unreadable manifest also gives `objective` and `lastUsedAt` as null. A bad row never aborts the listing. Pass the chosen folder to `session reactivate`.

### session seed-increment

`session seed-increment --design-session <dir> --increment <id> --host <platform>` creates, or reuses, the retained session that runs one design increment. `--design-session` is a session folder of this repository. Stdout: {ok:true, summary, path, reused, increment, resume?}, with `path` the increment session and `resume` the additive read-only value that [`status show --resume`](#status-show) returns (omitted on fault).
The design session needs a `bind` with `spec` and `design`, a valid `level`, a user `confirm` of the current spec and a current design approval. The increment must exist in the design and each prerequisite must hold a `completed` record. Refusals write nothing: missing design-session state or an unknown increment (`usage`), `design-approval-pending`, `increment-not-ready` and `increment-active` (another increment is [active](#increment); the message names it; a rerun on the active increment itself reuses its session).
The new session has the id `<design session id>-<increment>`. Its ledger starts with the design session's `bind` (its `hashes` taken from the current files), latest `level` and `confirm`, and the recorded spec `edit` chain from the last edit that starts at the confirmed hash, so it accepts the spec that the design session accepts; its manifest holds `host`, `increment`, `designSession` (the repository-relative, forward-slash folder of the design session) and the `objective` `Design increment <id> of <design path>`. The call appends `increment:seeded` to the design ledger once per `sessionDir`, and again when the increment's latest record is `blocked`; a rerun repairs an interrupted seed, and a reseed after `increment-missing` records the new `sessionDir`.
A rerun finds the session by its id and verifies that its manifest identity, `bind`, `level` and `confirm` equal the design session's values; a divergent or unreadable session refuses `fault` with `session-mismatch`. A reused session whose confirmation gate no longer accepts the spec takes the recorded edits that it lacks, once; an unrecorded or intent change still refuses there.

### session controller-capture

`session controller-capture --session-dir <session> --host <platform> [--ref <rev>]` captures the committed `skills/dispatch/` tree at `--ref` (`HEAD` unless given) as the frozen controller of a [self-build](self-build.md). Stdout: {ok:true, summary, path, commit, inventory, doctor}, with `doctor: {ok: true}`, because a failing doctor refuses the call.
The capture lands in `<session>/controller/<commit>/`, with the inventory `<session>/controller/inventory-<commit>.json` (a hash per file path). The active config file is copied only when Git ignores it and it parses as JSONC; a tracked config keeps its committed bytes. The call then runs `doctor` with the captured tree as skill root, never the running controller.
It refuses `invalid-input` for a `--ref` that does not resolve to a commit or starts with `-`. It refuses `fault` and deletes all partial output for a failed Git read, a tree with no files, a tree entry that is not a regular file, an unreadable or invalid config, a non-empty destination, a link or path that escapes the destination, and a `doctor` result with `ok: false` or integrity not `ok`.
