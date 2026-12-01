# Toolkit CLI contract

## Index

### call table
<!-- GENERATED: call-table -->

A subagent assigned a map may run `lint run` on that map only, without `--edit`; the host runs other tools. Paths: artifact from repo root, record/question from cwd.

Stdout is `{ok, summary, path, reason?}` (`hint` <=240 B on `ok: true`); `summary` <=1024 B; `path` is session JSON or null on usage/write failure. Items: counts, `first <k>:` (<=5), `+<n> more in result`. Exit: 0 returned, 1 invalid input/usage, 2 fault, 3 lock held, 4 gate or `native-pending`.

`node <skills-dir>/dispatch/scripts/dispatch.ts help <heading words...>` prints raw text (exit 0, no session); an unknown or empty heading returns `usage` with valid headings, unreadable help `fault` (2). Refusals may include `help` (next heading), except `native-pending`.

`\|` separates alternatives; `?` marks optional record fields. `<...|->` reads a UTF-8 file or stdin (`-`, BOM ignored; on Windows PowerShell 5.1 set `$OutputEncoding = [Text.Encoding]::UTF8` or use a file for non-ASCII); prefer `-` or a file above 4,096 B. `ledger append <record.json|-> --session <session>` reads an object or array. `help <kind>` lists fields.

| Type | Heading | Arguments |
| --- | --- | --- |
| action | ask run | `ask run [<question-file\|->\|--text <text>] --session <session> --host <platform> [--level <level>] [--pins <pins>] [--native-failed '<attempt>=<reason>' ...]` |
| action | review run | `review run <target> --session <session> --host <platform> [--kind plan\|design\|code] [--spec <path>] [--level <level>] [--pins <pins>] [--native-failed '<attempt>=<reason>' ...] [--resume-ref <ref>] [--note <file\|->]` |
| action | report render | `report render --session <session>` |
| action | report complete | `report complete --session <session>` |
| action | brief render | `brief render <task> --session <session> --host <platform>` |
| action | brief explorer | `brief explorer [<values.json\|->] [--json <json>] --session <session> --host <platform>` |
| action | brief fix-review-lite | `brief fix-review-lite <artifact> --session <session> --host <platform>` |
| action | brief orchestrator | `brief orchestrator [<values.json\|->] [--json <json>] --session <session> --host <platform>` |
| action | brief test-cleanup | `brief test-cleanup [<values.json\|->] [--json <json>] [--base <ref> --integration-path <path>] --session <session> --host <platform>` |
| action | worktree integrate | `worktree integrate <task> --session <session> [--ack-stale <rationale>]` |
| action | worktree continue | `worktree continue <task> --session <session>` |
| action | worktree commit | `worktree commit --session <session> --reason <reason> [--review-fix <json-file\|-> \| --review-fix-json <json> \| --test-cleanup <json-file\|-> \| --test-cleanup-json <json>]` |
| action | worktree abort | `worktree abort <task> --session <session> --reason <reason>` |
| action | worktree deliver | `worktree deliver --session <session> (--commit <message-file\|-> \| --message <text>)` |
| action | worktree close | `worktree close --session <session> --reason <reason>` |
| action | worktree cleanup | `worktree cleanup --session <session>` |
| action | worktree create | `worktree create <task> --session <session> [--relaunch]` |
| action | worktree submit | `worktree submit <task> --session <session>` |
| action | worktree land | `worktree land <task> --session <session> [--ack-stale <rationale>]` |
| action | worktree abandon | `worktree abandon <task> --session <session> --reason <reason>` |
| action | check run | `check run --session <session> [--criteria SC1,SC2,contract \| --task T<n>] [--reuse \| --fresh]` |
| action | brief verifier | `brief verifier [<values.json\|->] [--json <json>] --session <session> --host <platform>` |
| action | ledger append | `ledger append <record.json\|-> --session <session> \| ledger append - --cleanup <skip\|zero> --session <session>` |
| action | ledger query | `ledger query --session <session> [--kind <kind>] [--key <key>] [--since <seq>]` |
| action | doctor run | `doctor run --session <session> --host <platform> [--level <level>] [--probe]` |
| action | status show | `status show --session <session> [--resume]` |
| action | lint run | `lint run <artifact> --session <session> [--edit <fields.json\|-> \| --json <json>] [--fix-review-lite]` |
| action | diagnostics render | `diagnostics render --session <session>` |
| record | bind | spec, plan?, design? |
| record | approval | spec, plan, design? |
| record | level | level |
| record | waiver | criterion, reason |
| record | manual-complete | criterion, evidence |
| record | escalation | id, state, summary |
| record | ruling | subject, ruling, rationale, impact?, trigger?, paths?, fix? |
| record | note | text |
| record | edit | artifact, before, after, class, affects, rationale, diffRef |
| record | evidence | criterion, commandDigest, tree, clean, before, after, exit, path, artifacts? |
| record | writer (launched) | task, path, base |
| record | writer (finished) | task, launch, candidate |
| record | writer (abandoned) | task, launch, reason |
| record | integrate (opened) | path, branch, base, dest |
| record | integrate (verification) | cycle, outcome, head, reason, open, report?, artifacts?, dirty?, target?, spec?, claims?, corrections?, covers? |
| record | integrate (verification-brief) | cycle, briefs |
| record | integrate (test-cleanup) | from, fromTree, to, removed, deleted, merged, trees |
| record | integrate (started) | task, candidate |
| record | integrate (conflict) | task, paths |
| record | integrate (done) | task, commit |
| record | integrate (abandoned) | task, candidate, reason |
| record | integrate (fix) | commit, reason, reviewFix? |
| record | integrate (sync-started) | from, to, head |
| record | integrate (sync-conflict) | to, paths |
| record | integrate (synced) | from, to, head, merge, resolved? |
| record | integrate (deliver-started) | dest, from, source |
| record | integrate (delivered) | dest, from, source, noop? |
| record | integrate (withdrawn) | dest, from, source |
| record | integrate (committed) | commit, source, differing? |
| record | integrate (closed) | reason |
| record | focus | bullets, visual? |
| record | confirm | spec |
| session | session init | `session init --objective "<objective>" --host <platform> [--session-id <id>]` |
| session | session reactivate | `session reactivate --session-dir <session> --host <platform>` |
| session | session quota-reprobe | `session quota-reprobe --session-dir <session> --provider <id> --mode <mode> [--model <alias>]` |
<!-- END GENERATED: call-table -->

## Tool actions

### ask run

Arguments: <!-- GENERATED: action:ask-run -->`ask run [<question-file|->|--text <text>] --session <session> --host <platform> [--level <level>] [--pins <pins>] [--native-failed '<attempt>=<reason>' ...]`<!-- END GENERATED: action:ask-run -->. Use UTF-8 for files or stdin (`-`, BOM ignored). Supply one question source. Always start `ask run` as a background command when the host supports one. Wait for its completion notice without polling ([launch and continue](../SKILL.md#launch-and-continue)). Result path: answers, failed slots and native descriptors. Success also writes `answers.json`. With `cliWave: pending`, launch every native slot and retain its handle, then rerun at once for the CLI wave. Other native fields follow [review run](#review-run). Refusals: unreadable question, invalid level, level-unapproved, no read delegate, missing or unknown `--host`, malformed `--pins` or unknown/excluded provider (`invalid-input`), malformed `--native-failed` (`invalid-input`), `host-sandboxed` (exit 4), native-pending or ask-failed.

### review run

Arguments: <!-- GENERATED: action:review-run -->`review run <target> --session <session> --host <platform> [--kind plan|design|code] [--spec <path>] [--level <level>] [--pins <pins>] [--native-failed '<attempt>=<reason>' ...] [--resume-ref <ref>] [--note <file|->]`<!-- END GENERATED: action:review-run -->. Pass `--spec` until a spec is bound. Forward any compact status `resumeRef` via `--resume-ref` for optional diagnostics. `--native-failed` is repeatable; each value names a pending native `attempt` and its reason, and a malformed value is `invalid-input`. Always start `review run` as a background command when the host supports one. Wait for its completion notice without polling ([launch and continue](../SKILL.md#launch-and-continue)). Use a timeout of at least 90 minutes: a multi-reviewer round can exceed 30 minutes. Launch every native slot and retain its handle before the backgrounded rerun, so the CLI wave runs while native voices run.
Result path: `findings.json` holds the full round. Completed-round summaries name `findings.md` and `rulings.json`; `rulings.json` pre-fills an empty `fix` per ruling. The session-relative `value.findingsFile` and `value.rulingsFile` survive summary clipping. Use them to [rule the round](review-rules.md#rulings-and-fix-scope).

- From round 2, `findings.json` also carries an optional `stepBack` (`{units, fixInduced?}`) when a unit has `hotStreak` ≥ 2 (`units` lists them) or at least two findings and more than half of the round are fix-induced (`fixInduced`: `[count, total]`). It adds `step-back due` to the summary head with the units and the share, after the hot units (names trim first, then `+<k> more in findings.json stepBack`), and a `step-back:<review>:<round>` skeleton to `rulings.json`; follow the [step-back procedure](review-rules.md#step-back-procedure).
- From round 2, `findings.json` also carries an optional `cause` (`{primary, counts}`), the round's churn cause for diagnostics; older sessions omit it.
- `findings.json` carries `units` (`{unit, findings, hot, hotStreak, bytes?, delta?, growthStreak?}`), one entry per unit with findings in the round; the summary head lists hot units after the counts as `<unit> ×<hotStreak>` plus ` ±<delta> B` when sized, within 1,024 bytes (items drop first; else `+<k> more in findings.json units`).
- A round that ran a host-platform voice as a native subagent also reports `repositoryChanges` (`[{cwd, paths}]`) and persists it to `gen-<n>/checkout-report.json` and `findings.json`; a failed capture or compare keeps all replies and reports `repositoryCheck: {state: "unavailable", reason}` instead.
- Code review adds advisory `warning` to the value and summary for `worktree` with a bound plan and integrated task, or `integration` missing current verification or completed test cleanup.
- The summary names changed paths.
- `--note <file|->` takes one `note` record by `orchestrator` with key `fix-review-lite:<review>:<round>:<n>`, for a plan or design target and its latest completed round. It appends before every gate and round; an exact retry dedupes. A bad payload, key, stale round or stale path is `invalid-input` with step `note` and appends nothing. A later refusal keeps its reason, carries step `review` and names the note seq. A final batch with no further round records its note with `ledger append`.
- Native descriptors carry `slot`, `provider`, `promptPath`, `replyPath`, `attempt`, `cwd`, `launchAs` and configured `model`/`effort`.
- While a native voice is unfinished the value carries `cliWave` (`pending`: launch every native slot and retain its handle, then rerun at once to run the CLI wave; `done`: the wave settled) and unmatched `--native-failed` values are listed in `ignoredFailureReports`.
- The value adds `budget` (`{cap, ceiling, nextRound, asOfSeq, state}`: the saved round-1 cap, the current ceiling and the conditional admission of `nextRound`, historical at ledger `asOfSeq`; `state` is `allowed`, `requires-continuation`, `requires-ceiling-resolution`, `escalation-open` or `requires-coverage-decision`; a `code-integration` budget with open slots or an incomplete round adds `coverage`: `{state: 'readable', open, decision, use?}` or `{state: 'unreadable'}`, and its summary adds `coverage <decision>, open: <slots>`), `blocked` (`{slot, provider, model, reason}` per blocked attempt of a logical slot; `reason` is sanitized display text) and `blockers` (`{slot, reason, rounds}` when the same slot and reason repeat in the nearest earlier round with findings).
- Summary lists `blocked <slot>: <reason>` and `orchestrator blocker <slot>: <reason> (rounds <a>-<b>)` entries before any item list; a `review-failed` message carries the same entries.
- When the roster has fewer than configured targets or drops a native-only or sandbox-unsupported provider, the value adds `underfill` (`host`: declared orchestrator or null; `configured`; `resolved`; `excluded` providers; `sandboxUnsupported`: providers an unpinned roster dropped because their requested sandbox cannot run on the host, present only when nonempty), the summary header names it before any item list, adding `sandbox unsupported: <providers>` for that field, and zero targets carry the same note in the refusal.
- Summary items are `<id> <severity>: <defect>`, ordered MUST, SHOULD, CONSIDER.
- A reviewer locus outside the kind's grammar keeps its finding and sets `locus` to `unresolved-locus: <reported locus>`, with whitespace collapsed, at most 120 bytes and `(none)` when empty.
- The header adds `<n> unresolved loci`, marked findings list first as `<id> <severity>: <locus> — <defect>`, and the value adds `unresolvedLoci` (`{id, locus}` for every marked finding).
- Full and confirmation-only prompts list settled rows: accepted, rejected, deferred and duplicate findings, then the review's user decisions (the latest user-resolved escalation with a quote per review-scoped id, recorded by the round start; a later open record removes it) as `- <id> — user decision: <summary> — quote: "<quote>"`.
- `Since the previous round` keeps the inter-round diff and only lists accepted IDs and loci in the confirmation-only prompt.
- Plan/design results include `findingsSection`: `updated`, `unchanged` or `skipped`; a skipped refresh includes `findingsSectionReason` and does not fail the review.
- Findings carry `origin` (`original`, `fix-induced`, `unknown`); the header adds `<n> fix-induced` when nonzero.
- Rounds after the first store `interRound` (`diff`, `accepted`) in `round.json`; plan and design rounds write `round-<n>/inter-round.diff` when the governed text differs. Refusals: invalid input/kind/revision, malformed `--pins` or unknown/excluded provider (`invalid-input`), unreadable or conflicting spec, lint-errors, missing-confirmation, level-unapproved, missing integration/finished launch, `nothing-to-review` (integration with no done task, or an empty captured code diff), `host-sandboxed` (exit 4), native-pending, target-moved, escalation-open, round-cap, review-ceiling, `coverage-decision`, `coverage-required`, `stale-findings` (a saved findings payload of the review lacks `proposedFix`; exit 4 with no ledger record and no change under the review directory, `--note` included; finish that review on the Dispatch version that started it) or missing/unknown `--host`.
- Plan and design rounds also run blocking `broken-citation` validation (`lint-errors`) on new or superseded round starts (not `native-pending` resumes) for backticked repo-relative `path:line` and `path:start-end` refs in governed sections.
- `coverage-decision` (exit 4) names the user decisions: accept reduced coverage or grant one more coverage round.
- `coverage-required` (exit 4) means coverage state cannot be read.
- Rules: [failed-slot coverage](review-coverage.md#failed-slot-coverage).
- A level with zero configured review rounds skips a review with no prior round; for an existing review it refuses `level-unapproved` when a new round cannot be staffed, unless a pending MUST rejection supplies its saved source slots.
- At a staffed level the same refusal means no live or usable reviewer is configured; restore a provider or configure one.
- `round-cap` and `review-ceiling` follow the [continuation rule](review-rules.md#review-provenance-and-applicability); resolve `review-ceiling` under the [review escalation Decision Frame](decision-frame.md#review-escalation) with an [escalation record](#escalation).
- An open rejection escalation blocks launches while the rejection remains pending; an open ceiling escalation blocks new rounds.
- Resolve an open escalation with retained evidence, or accept the rejected finding for repair under [review rules](review-rules.md#rulings-and-fix-scope).
- A single revision without a merge-base is invalid-input.

When assigned rejection requests, each logical source slot must reply with `confirmations: [{requestId, decision: "agree"|"disagree", rationale}]`, with exactly those item fields and one nonblank rationale per request. Ordinary `status` and `findings` remain required. Missing, extra, duplicate or malformed replies fail validation. Results retain original finding/ruling identity, captured target/spec and physical responder. Old reports without confirmations remain valid only when no requests are assigned.

Plan/design target paths select artifacts. Code targets resolve in order: integration; a bound-plan task ID; worktree; `<a>..<b>`; `<rev>`. Without a bind, a task-like name resolves as a Git revision. Standalone review uses --spec or the bound spec and needs no plan. When a round `n > 1` satisfies the confirmation-only predicate in [review provenance](review-rules.md#review-provenance-and-applicability), `review run` labels the scope `(confirmation-only)` and staffs the assigned source slots plus reserves with the captured target revision identity; the compact confirmation prompt replaces the full review prompt. For a confirmed spec edit during standalone review that cannot be recorded in a validated bound edit chain, follow the [note fallback](#note). Worktree captures HEAD plus tracked/untracked changes through a temporary index, preserves HEAD blobs for tracked session paths, excludes all session changes and leaves the caller index and branch intact. Outside-repository sessions need no exclusion. Worktree round counts are per HEAD commit; a new commit starts a new review.

### report render

Arguments: <!-- GENERATED: action:report-render -->`report render --session <session>`<!-- END GENERATED: action:report-render -->. Result path: walkthrough path, criterion statuses, Review Focus, visuals, deviations, user records, findings, rejection confirmation states, coverage state and evidence references. Review Focus combines derived departures with authored `focus` bullets. Renders a recorded replacement; otherwise links plan visuals, then parent design visuals, or shows `None.`. Renders the current snapshot without claiming completion.
`## Runtime Proof` shows the latest non-`no-op` integration verification record (else the latest) with its claim table, limits, concerns with dispositions, warnings and later `no-op` records.
A record of target `other` gives the same section in `<session>/verification-summary.md`; the result adds `summaryPath`.
With no bound plan (no bind record, or one without `plan`), the call writes only that file, runs no diagnostics and returns `path`, `target`, `cycle` and `outcome`. Refusals: invalid arguments, unreadable bound artifacts or invalid plan; with no bound plan and no record of target `other`, `lint-errors` with `No bound plan and no verification record of another tree`.

### report complete

Arguments: <!-- GENERATED: action:report-complete -->`report complete --session <session>`<!-- END GENERATED: action:report-complete -->.
Result path: completed walkthrough path with Review Focus and visuals, criterion statuses, deviations, optional diagnostics path and optional non-blocking `warning` when diagnostics are enabled and retro is uncollected or lacks a valid `grounding-<phase>` item after a map explorer brief. The walkthrough labels each review fix `re-reviewed`, `verified but not re-reviewed` or `not verified`. The result carries `reviewedCodeBaseline` for qualifying cap-ending SHOULD corrections. For plan/design corrections, record the baseline, correction and verification in a `focus` bullet with evidence; the renderer includes it under Review Focus. A record of target `other` also gives `verification-summary.md` and `summaryPath`.
Completion checks accepted SHOULD correction scope against the saved final full review, permits a contiguous recorded correction chain only with no later review and current verification, and refuses unrelated or unverified changes under [review provenance](review-rules.md#review-provenance-and-applicability). A removed criterion counts as verified from evidence on the current tree or its recorded `trees[<criterion>]` tree, with reason `verified at <tree>; tests removed in cleanup`. Every other criterion needs evidence on the current tree. `status` lists removed criteria as verified at their recorded evidence tree; `report` and the walkthrough render them with the deleted and merged counts. Without a `test-cleanup` record, every criterion needs current-tree evidence.
Refusals: review-confirmation-required, no-integration, criteria-unmet, focus-required or undelivered. `focus-required` (exit 4) means a plan with Risk `med` or `high` lacks a latest `focus` record with at least three bullets. Inspect reason and statuses; only a successful result is completion.

### brief render

Arguments: <!-- GENERATED: action:brief-render -->`brief render <task> --session <session> --host <platform>`<!-- END GENERATED: action:brief-render -->. Result path: writer brief filename, task, launch, UTF-8 bytes, `launchAs` and launch `model`/`effort` values. Refusals: approval-chain, missing-confirmation or level gate, lint-errors, unknown task, no-open-launch or missing/unknown `--host`. Create the task worktree before rendering.

### brief explorer

Arguments: <!-- GENERATED: action:brief-explorer -->`brief explorer [<values.json|->] [--json <json>] --session <session> --host <platform>`<!-- END GENERATED: action:brief-explorer -->. Pass JSON via a file path, stdin (`-`), or `--json` (prefer `-` or a file above 4,096 bytes) holding `objective`, `questions` (a string or an array of strings), and optional `outputPath`. With `outputPath` the result is a map brief; without it, a research brief. Result path: explorer brief path, UTF-8 bytes, `kind` (`map` or `research`), `contextLimit`, `launchAs` and launch `model`/`effort` values. Refusals: unreadable values, a missing or unknown value, missing/unknown `--host`; writes nothing.

### brief fix-review-lite

Arguments: <!-- GENERATED: action:brief-fix-review-lite -->`brief fix-review-lite <artifact> --session <session> --host <platform>`<!-- END GENERATED: action:brief-fix-review-lite -->; `<artifact>` is the plan or design path that `review run` reviewed.
Selects latest completed round for `<artifact>`. Writes current governed text, diff from `round-<n>.input.md` and brief under `<session>/.state/briefs/`. The brief includes accepted findings, added-line citations, the round spec and any reviewed snapshot, reading bounds and a consumer search. Unique listed suffix matches resolve short citations. The unresolved list shows up to five readable matches each. Withheld reasons: `sensitive`, `outside repository`, `session`, `unrenderable name`, `not listed`.
Result path: brief path, UTF-8 bytes, `review`, `round`, `noteKey` (`fix-review-lite:<review>:<round>:<n>`), `diffPath`, `noteSkeleton`, `citations`, `unresolved` and `withheld` counts, `contextLimit`, `launchAs`, launch `model`/`effort`. The summary counts unresolved citations and ends with `noteSkeleton`. To fit, it shortens the path to session-relative, then clips counts/review ID and the launch line as needed.
Refusals: code-review artifacts, no matching round or accepted finding, no change since round input, unreadable spec, or missing/unknown `--host`. Refusals write no file.

### brief orchestrator

Arguments: <!-- GENERATED: action:brief-orchestrator -->`brief orchestrator [<values.json|->] [--json <json>] --session <session> --host <platform>`<!-- END GENERATED: action:brief-orchestrator -->. Pass JSON via a file path, stdin (`-`), or `--json` (prefer `-` or a file above 4,096 bytes) holding a string for each of `controllerPaths`, `designSession`, `specPath`, `incrementSession`, `level`, `parentModelEffort`, `priorWalkthroughs` and `launchAuthority`, and an optional `incrementFacts` (a string or an array of strings). Result path: orchestrator brief path under `<session>/.state/briefs/orchestrator-<n>.md`, and UTF-8 bytes. The child orchestrator launches on documented inheritance, so the result holds no `launchAs`. The action runs with diagnostics enabled or disabled. Refusals: unreadable values, a missing or unknown value, missing/unknown `--host`; writes nothing.

### brief test-cleanup

Arguments: <!-- GENERATED: action:brief-test-cleanup -->`brief test-cleanup [<values.json|->] [--json <json>] [--base <ref> --integration-path <path>] --session <session> --host <platform>`<!-- END GENERATED: action:brief-test-cleanup -->. Pass JSON via file, stdin (`-`), or `--json` holding `base` and `integrationPath`, or pass both `--base` and `--integration-path` directly (combining modes or omitting one direct flag fails `invalid-input`); `planPath` derives from the bind record. Result path: test-cleanup brief path, UTF-8 bytes, `launchAs` and launch `model`/`effort` values. Refusals: unreadable values, a missing or unknown value, missing/unknown `--host`, or no bound plan; writes nothing.

### worktree integrate

Arguments: <!-- GENERATED: action:worktree-integrate -->`worktree integrate <task> --session <session> [--ack-stale <rationale>]`<!-- END GENERATED: action:worktree-integrate -->. Result path: integration commit and task, or retained conflict paths. Integration `fix` and `test-cleanup` records retain correction provenance; see [commit](#worktree-commit). Refusals: approval-chain or missing-confirmation gate, no-candidate, stale candidate, pending integration or wrong task. A non-intent plan edit after the brief, or an `edit` record affecting the task, makes the candidate stale; rerun with `--ack-stale <rationale>` to accept it. Inspect conflict state before continuing.

### worktree continue

Arguments: <!-- GENERATED: action:worktree-continue -->`worktree continue <task> --session <session>`<!-- END GENERATED: action:worktree-continue -->. Result path: completed integration commit after a retained conflict. Refusals: approval-chain or missing-confirmation gate, wrong-task, no-pending-integration or unresolved-conflict.

### worktree commit

Arguments: <!-- GENERATED: action:worktree-commit -->`worktree commit --session <session> --reason <reason> [--review-fix <json-file|-> | --review-fix-json <json> | --test-cleanup <json-file|-> | --test-cleanup-json <json>]`<!-- END GENERATED: action:worktree-commit -->. The payload options are mutually exclusive. All payload inputs accept a leading UTF-8 BOM. Result path: integration fix commit and reason; when supplied, the tool records structurally validated review-fix metadata with the commit. Use after accepted fixes, including inspected assigned writer or utility deltas. With `--test-cleanup`, the commit is the test cleanup commit: see [test cleanup](verbs/implement.md). Refusals: blank reason, integration-pending, no-changes, invalid review-fix metadata or a test-cleanup refusal.

The file holds `{"removed": ["SC<n>", ...], "deleted": <count>, "merged": <count>}`: the criterion IDs whose Check commands no longer run any test, and non-negative counts of deleted and merged tests. The `fix(dispatch): <reason>` header collapses whitespace and clips to 100 characters. Trailers are `Dispatch-Fix: <session>` and ordered `Dispatch-Test-Cleanup-Data: <base64url chunk>` lines of at most 100 characters. Recovery joins the chunks and decodes the stable JSON.

The tool appends one `integrate` record with phase `test-cleanup` and data `{from, fromTree, to, removed, deleted, merged, trees}` instead of a `fix` record, where `trees` maps each `removed` ID to the accepted evidence tree. `from` is the commit's parent. A clean-tree retry whose HEAD carries matching trailers and no `test-cleanup` record appends the record without a second commit. A clean-tree `worktree commit` without `--test-cleanup` refuses no-changes when HEAD carries the cleanup trailer or a `test-cleanup` record names HEAD.

Refusals: test-cleanup-evidence-required (a `removed` ID is not a plan criterion, lacks latest clean passing evidence with matching `commandDigest` and `before` equal to `after`, or has a diff between that evidence tree and the pre-cleanup tree matching one of its declared `Changes:`/`Tests:` paths or any undeclared path not matching any criterion's declared paths; names each stale or missing criterion), test-cleanup-paths-unchanged (a `removed` criterion declares no `Tests:` path that the commit deletes or modifies), test-cleanup-recorded (a `test-cleanup` record exists) and test-cleanup-empty (`removed` is empty and both counts are 0).

`--review-fix` accepts `reviewFix` metadata `{review, round, generation, findings, from}`: review ID, round number, generation number, nonempty finding IDs and full reviewed code commit. The tool validates structure and records it in the integration `fix` record. Policy: [review provenance](review-rules.md#review-provenance-and-applicability).

### worktree abort

Arguments: <!-- GENERATED: action:worktree-abort -->`worktree abort <task> --session <session> --reason <reason>`<!-- END GENERATED: action:worktree-abort -->. Result path: preserved candidate and abandoned state. Refusals: blank reason, wrong-task, no-candidate or already-integrated. See [user gates](decision-frame.md#user-gate-boundaries) before discarding work.

### worktree deliver

Arguments: <!-- GENERATED: action:worktree-deliver -->`worktree deliver --session <session> (--commit <message-file|-> | --message <text>)`<!-- END GENERATED: action:worktree-deliver -->. Pass exactly one message option; other actions refuse both. A missing or blank message (BOM stripped) is `invalid-input`. The action never pushes, skips hooks, rewrites the caller branch or resets caller work. The caller sync needs Git 2.38 or later (`git merge-tree --write-tree`); an older Git refuses `recovery-blocked`.

One call advances one recorded state and stops at the first state that needs the orchestrator; rerun it until it returns `ok`. The current base is `to` of the latest `synced` record, else the `opened` base. Order: message, recorded landing, caller classification, gates, lock and caller guard, withdraw, write, commit.

Result path: `{commit, source, from, dest, paths, ref, committed, noop?, differing?, warning?}`. `committed` is false on a retry that finds the recorded landing; that retry returns before any caller check and ignores later caller work. A source tree equal to the base tree makes no commit: `noop` is true and `commit` is the caller commit that holds the content.

Refusals: `invalid-input`, `integration-pending`, `no-integration`, `caller-moved`, `caller-dirty`, `integration-dirty`, `unsupported-sparse`, `unsupported-entry`, `checks-required`, `sync-review-required`, `sync-conflict`, `sync-pending`, `review-confirmation-required`, `verification-required`, `coverage-required`, `lock-held` (exit 3), `staged-changes`, `delivered-content-changed`, `commit-failed`, `commit-differs` and `recovery-blocked`; the paragraphs below state each.

Sync. The caller classification refuses `caller-moved` when the caller is on another branch, detached, or at a HEAD that does not descend from the current base. A HEAD that descends from the base records `sync-started {from,to,head}` and merges `to` into the integration worktree (`git merge --no-ff`, repository hooks run); an integration that already holds `to` records `synced` with no merge. A sync call writes nothing to the caller and refuses `checks-required`: run `check run`, then rerun. A conflict records `sync-conflict {to,paths}` and refuses `sync-conflict`. Resolve and stage every path in the integration worktree, then rerun: the call commits the merge and records `synced {from,to,head,merge,resolved?}`; an unmerged path refuses `sync-conflict` again. A pending sync completes against its recorded `to` and judges only the caller branch; other integration-writing actions refuse `sync-pending`.

A merge starts only in a clean integration worktree (`integration-dirty` otherwise). A Git failure refuses `recovery-blocked` with the cause; clear it in the integration worktree and rerun. `resolved` lists every conflict path and every path in which `merge` differs from the automatic merge of `head` and `to`. Index changes of a `pre-merge-commit` hook stay staged and the rerun refuses `integration-dirty`; commit them with `worktree commit` (a sync repair) or discard them.

Gates, with the caller at the base: `review-confirmation-required` (the closure query in [review rules](review-rules.md#rulings-and-fix-scope) leaves a MUST rejection unconfirmed); `integration-dirty`; with a `synced` record since opening, `checks-required` (a criterion or the contract row is `missing` on the integration HEAD tree; `verified`, `manual` and `waived` pass) and `sync-review-required`; `verification-required` (no verification outcome follows integration opening, its open list is nonempty, or a later accepted verification ruling exists); `coverage-required` (open `code-integration` coverage; see [failed-slot coverage](review-coverage.md#failed-slot-coverage)). A rerun of a started write skips the last three.

Lite review. A sync owes one when a `resolved` path is not `[GENERATED]` in the bound plan (every `resolved` path when the plan is unbound or unreadable), or a sync repair follows it. A sync repair is a `worktree commit` without review-fix metadata after a `synced` record; it needs current checks and the lite review, not a review round. Run `brief explorer` with the merge commit, both parents, their merge base, the hand-resolved paths and the repair commits. The reader compares both side diffs against the merge base with the merged file; `git show --cc` hides a resolution that takes one side whole. Rule on its claims, then append a `note` by `orchestrator` with key `sync-review:<merge>:<n>` and text `raised <n>; confirmed <n>; rejected <id: evidence | none>; mode <explorer|inline>`. The gate checks only that a note for `merge` exists; a later sync does not clear the debt, and the oldest owed merge is reported. The review is advisory.

Write and commit. The call takes the repository delivery lock `<git-common-dir>/dispatch-deliver.lock` and waits 10,000 ms; a failed acquisition refuses `lock-held` (exit 3) and names the owner. It repeats the classification, then guards the caller: the recorded branch, an empty index (intent-to-add included), and no tracked-modified, untracked or ignored caller path that equals, contains or is contained by a delivered path (`caller-dirty`). `unsupported-sparse` refuses a sparse checkout and `unsupported-entry` a delivered gitlink, before any caller write. Other caller changes stay. Git writes through a session-owned temporary index, never the caller index.

A write of this session with a stale source or base has its own unedited paths restored to the caller HEAD content and `withdrawn {dest,from,source}` recorded; the call then delivers as new and the source stays in integration. Before `deliver-started {dest,from,source}` the call retains the source at `refs/dispatch/<safeSessionId>/delivered-source` (a missing ref is created, an equal one reused, one that the source descends from advanced; any other value refuses `recovery-blocked`). Cleanup keeps this ref. After the write it records `delivered {dest,from,source,noop?}`.

The commit stages the source with `git read-tree` and runs `git commit` with the message and the caller hooks. `staged-changes` refuses a staged path outside the delivered paths, a staged delivered path that differs from the source, or an index that changed before the commit; `delivered-content-changed` refuses a delivered path that differs from the source. `commit-failed` (for example a hook) restores the prior index and leaves the delivered changes in the caller; repair the cause and rerun. A caller HEAD that moved after the write refuses `caller-moved`: rerun when the caller is on the recorded branch at a descendant of the base (the rerun syncs it and withdraws the stale write); otherwise ask the user.

After the commit the call requires the recorded branch, parent `from` and the source tree. Any other commit, for example one that a hook changed, refuses `commit-differs`, stays in the caller and records no landing; rerun to merge it into integration, where checks run on it. Otherwise the call records `committed {commit,source,differing?}`. `differing` lists delivered paths whose content differs from the source, with a `warning`; edits that a hook leaves outside the delivered paths are not detected.

Recovery. Rerun after any interruption. A recorded `deliver-started` or `delivered` for the same source and base resumes the write: delivered paths that equal the base or the source are accepted. A path that matches neither (an interrupted Git write or a user edit) refuses `caller-dirty` and names it; restore it with `git restore --source=<ref> -- <path>` or discard it. A commit that was made but not recorded syncs into integration like any caller commit. A source that changed after a recorded landing refuses `recovery-blocked`. Preserve refs, records and worktrees. The action also refuses `integration-pending` and `no-integration` (no `opened` record, or no integration worktree and no recorded landing). A session whose delivery record holds `mode` needs a new session.

### worktree close

Arguments: <!-- GENERATED: action:worktree-close -->`worktree close --session <session> --reason <reason>`<!-- END GENERATED: action:worktree-close -->. Result path: closed state and reason, ending an integration retained for recovery. Refusals: blank reason or unexpected task argument. Closing records state; it does not establish verification or satisfy the [user gate](decision-frame.md#user-gate-boundaries).

### worktree cleanup

Arguments: <!-- GENERATED: action:worktree-cleanup -->`worktree cleanup --session <session>`<!-- END GENERATED: action:worktree-cleanup -->. Result path: the result file contains `value.removed` paths and `value.kept` rows with `path` and `reason`. Failure rows may also include `code`, a bounded `message` and a session-relative `recoveryPath` for a stranded recovery sibling; unpreserved rows may list changed `paths`. If a per-path removal or later registration/ref operation fails, the result is `ok: false`, exit 2, reason `cleanup-incomplete`; its value retains all known progress. A path may appear in both arrays when the directory was removed but Git registration, pruning or ref release failed. Read the result file even at exit 2. Kept unowned, non-terminal or unpreserved paths do not always make the operation incomplete, but require inspection and a recovery or retention decision before handoff. Refusals: unexpected task argument, ledger lock or pre-removal Git/filesystem fault. A refusal before per-path cleanup returns its own reason and message rather than a partial cleanup value. See [cleanup](worktree-cleanup.md) for retained refs, external locks and retry limits.

### worktree create

Arguments: <!-- GENERATED: action:worktree-create -->`worktree create <task> --session <session> [--relaunch]`<!-- END GENERATED: action:worktree-create -->. Result path: task, launch and worktree path, plus restored/relaunch markers when applicable. Refusals: unknown task, `prerequisite-pending`, `stale-worktree` (an unlaunched crash worktree lacks an integrated prerequisite; the tool keeps it), writer-open, candidate-pending, no-open-launch, missing-worktree or submit-pending. `prerequisite-pending` names each prerequisite task without an `integrate` `done` record, creates no worktree and appends no record; a relaunch or restored launch skips this gate. Relaunch requires the orchestrator to establish that the old writer has stopped.

### worktree submit

Arguments: <!-- GENERATED: action:worktree-submit -->`worktree submit <task> --session <session>`<!-- END GENERATED: action:worktree-submit -->. Result path: task, launch, candidate commit and any uncommitted paths. Refusals: no-open-launch, out-of-scope, submit-pending or no-changes. The orchestrator invokes this Git-writing tool after the writer stops.

### worktree land

Arguments: <!-- GENERATED: action:worktree-land -->`worktree land <task> --session <session> [--ack-stale <rationale>]`<!-- END GENERATED: action:worktree-land -->. Runs submit, integrate and `check run --task` in order, each under its own lock. A step is skipped when its record exists (submit: launch `finished`; integrate: `done`); check always runs. The first failure stops the call and a rerun resumes there. `--ack-stale` goes to integrate. Result path: `{task, launch, steps, commit, checks:{passed}}` (steps `done` or `skipped`) plus the `check run` value under `check`.

Refusals: a step's refusal keeps exit 4, its reason, `step` and `help`. The summary reads `<step>: <reason>`, counts, then up to five conflict paths or failed criteria with evidence paths. `conflict`, `checks-failed`, `mutated`, `dirty` and `integration-abandoned` (run `worktree create <task>`) are exit 0, ok false. Recover with [continue](#worktree-continue) or a `check run` rerun.

### worktree abandon

Arguments: <!-- GENERATED: action:worktree-abandon -->`worktree abandon <task> --session <session> --reason <reason>`<!-- END GENERATED: action:worktree-abandon -->. Result path: preserved writer snapshot, task/launch and abandoned marker. Refusals: blank reason, no-open-launch or submit-pending. Preserve changes and follow the [user gate](decision-frame.md#user-gate-boundaries) when discarding work.

### check run

Arguments: <!-- GENERATED: action:check-run -->`check run --session <session> [--criteria SC1,SC2,contract | --task T<n>] [--reuse | --fresh]`<!-- END GENERATED: action:check-run -->. `--criteria` IDs are comma-separated and trimmed. `--task` selects the criteria in that task's Task Map `Criteria` cell, applies the default filters (skip `Evidence: review` and criteria removed by test cleanup), and never selects `contract`. Without `--criteria` or `--task`, checks skip criteria marked `Evidence: review` and criteria removed by test cleanup. Explicitly naming a removed criterion refuses test-cleanup-removed; its recorded evidence-tree evidence remains eligible under [report completion](#report-complete). Always start `check run` as a background command when the host supports one. Wait for its completion notice without polling ([launch and continue](../SKILL.md#launch-and-continue)). Result path: checks with command digests, tree identity, clean/before/after state, exit, and evidence/log paths; `executed`, `reused`, `failed`, `mutated`, and `dirty` (`; reused <n>` in summary when `reused > 0`).

- Within one run (unless `--fresh`), passing clean Git-non-mutating commands deduplicate per `(command, tree)` (`mode: 'dedup'`, preserving provenance without incrementing `executed` or `reused`).
- `--reuse` (mutually exclusive with `--fresh`) reuses a prior clean passing execution in `.state/evidence/commands/index/<cacheHex>.json` (`<execId>.json`/`.log`) on the exact same clean Git tree (`testedTree === headTree === cached.tree`) after live hash and invariant validation, falling back to fresh execution on any mismatch; without `--reuse`, cross-call cache entries are never reused. A caller passes `--reuse` only when gitignored files and external state (services, DBs, env, clock) have not changed since each reused command's source execution (`commands[]` in `.state/evidence/<hex>.json` or the active cache pointer `.state/evidence/commands/index/<cacheHex>.json` → `.state/evidence/commands/<execId>.json` `createdAt`, `command`, `tree`, even when no criterion evidence record was written yet), and omits it (runs fresh) whenever unchanged external state cannot be established for every selected command's source execution.
- `--fresh` bypasses within-run per-command deduplication (use when commands share mutable gitignored or external state).
- Each run mints a `runId` and writes immutable criterion JSON at `.state/evidence/<evidenceHex>.json` (`runId` and per-command `commands` provenance) plus combined `.log` (`value.checks[].logPath`), while appended `evidence` ledger records keep the unchanged field set. Refusals: unknown criterion or unknown task, which names each unknown ID and the valid IDs; `--task` with `--criteria`; `--reuse` with `--fresh`; explicitly selecting a review-only criterion is rejected before integration setup or any evidence file or ledger write; test-cleanup-removed (a named criterion was removed by test cleanup); invalid arguments or unreadable bound plan. checks-failed, mutated and dirty can return exit 0 with ok false. Checks execute on the integration tree; successful evidence must match current commands and a clean unchanged tree.

### brief verifier

Arguments: <!-- GENERATED: action:brief-verifier -->`brief verifier [<values.json|->] [--json <json>] --session <session> --host <platform>`<!-- END GENERATED: action:brief-verifier -->; values (from file, stdin `-`, or `--json`) are `cycle` (digits, no leading zero), `checkoutPath`, `base`, `specPath` and `focus`, plus optional `assignmentPath`: the session-relative assignment file. Add `checks passed` only when `check run` passed on the verified tree with `executed + reused > 0`; omit it when no bound integration is targeted or no command ran, so the verifier runs and reports the repository baseline. No plan binding is required.
Result path: `briefPath`, `bytes`, `evidenceDir` (`<session>/verification/`), utility launch values and, when not empty, `warnings` (an unparsable assignment, an assignment that omits a spec REQ, an unreadable `specPath`, a wrong `cycle`); the summary counts them. The brief names the check-evidence directory `<session>/.state/evidence` and the claims file `<evidenceDir>/<cycle>/claims.json`. Refusals: missing, blank, unknown or malformed values; an `assignmentPath` that is not an existing file in the session (`assignmentPath must name an existing file in the session`); invalid input writes no brief, directory or record. Lanes: [verifier lanes](verifier-lanes.md).

### ledger append

Arguments: <!-- GENERATED: action:ledger-append -->`ledger append <record.json|-> --session <session> | ledger append - --cleanup <skip|zero> --session <session>`<!-- END GENERATED: action:ledger-append -->. `<record.json>` is a file path, not inline JSON; `-` reads stdin. Both accept a single record object or a non-empty JSON array of record objects with the same validation. A leading UTF-8 BOM is ignored. Under Windows PowerShell 5.1, set `$OutputEncoding = [Text.Encoding]::UTF8` before piping stdin or use a file for non-ASCII records; for inline flags on other actions, prefer `-` or a file above 4,096 bytes.
Result path: appended seq and deduped boolean; an array call also returns `count` and `results` (`{seq, deduped}[]`), with `seq` the last appended or matched sequence and `deduped` true only when every record deduplicated. An array validates each record sequentially against the fold and commits under one `withLedger` lock with an in-transaction findings refresh. For a ruling of a bound plan/design review, or a bind of a plan/design that has saved review rounds, the result value also includes `findingsSection`: `updated`, `unchanged` or `skipped`; a skipped refresh includes `findingsSectionReason`. Other records omit these fields.
With `--cleanup skip`, pipe `{head}` after the live doc-only decision. With `--cleanup zero`, pipe `{head,report:{removed:[],deleted:0,merged:0}}` from the matched cleanup reply after committing any rewrites. The tool checks the clean current integration HEAD, saves zero counts atomically, and binds the checkpoint to this integration opening, commit and tree.
Refusals: unreadable JSON, invalid-record (including an empty array, an approval with no bind record, and a batch with an accepted ruling of a round whose `findings.json` carries `stepBack` when neither the batch nor the ledger holds that round's `step-back:<review>:<round>` ruling; an absent or unreadable file imposes none), missing-key, user-only, key conflict or invalid edit chain. Fields and authorship are below.

### ledger query

Arguments: <!-- GENERATED: action:ledger-query -->`ledger query --session <session> [--kind <kind>] [--key <key>] [--since <seq>]`<!-- END GENERATED: action:ledger-query -->. Result path: matching full records. Refusals: positional arguments or invalid filters. Invalid `kind` names the allowed record kinds; invalid `since` gives the nonnegative safe-integer shape.

### doctor run

Arguments: <!-- GENERATED: action:doctor-run -->`doctor run --session <session> --host <platform> [--level <level>] [--probe]`<!-- END GENERATED: action:doctor-run -->.
Result path: integrity, configuration path, `problems` (including a problem when the host has no `utility-subagents` or `write-subagents` entry) and `warnings` (one message per malformed `pricing` entry, which Dispatch ignores; warnings never set `ok` false or block a launch; see [price overrides](readme/configuration.md#override-rates-for-cost-estimates)), selected level, `writers` (per canonical platform: configured models, effort and host-formatted `launchAs`), `writeConcurrency` (the configured `write-concurrency`, or 1 when omitted or invalid), `host` (`{platform, source}`: the declared session host and `declared`, or `null` and `none` when absent or invalid) and `utility` (per canonical platform `claude`, `agy`, `copilot`, `opencode` or `codex`: its `utility-subagents` entry with `contextLimit` and host-formatted `launchAs`; independent of level). `sandboxRemoved` lists each live non-host read delegate that an unpinned roster drops because its requested sandbox cannot run on the host platform, derived from the provider table. `--level` selects writer models.
With `--probe` and valid config, check configured `read-delegates` live. `probes` exposes only `provider`, `binaryFound`, `version`, `readiness`, `sandbox`, `failureCategory` and `remediation`. `probeSummary` counts `ok`, `failed`, `unprobeable` and `unverified`. Dispatch keeps subprocess output in memory and writes no probe files.
Refusals: positional arguments, invalid configuration or missing/unknown `--host`. A failed live probe sets `ok: false` and `reason: probe-failed` and keeps the probe results. Inspect `ok` and `reason` for failed integrity or unavailable capabilities.

### status show

Arguments: <!-- GENERATED: action:status-show -->`status show --session <session> [--resume]`<!-- END GENERATED: action:status-show -->.
Result path: ledger summary, artifact hashes, worktrees, writers, integration state, `reviews` (the `review run` `budget` per review with a round, recomputed from the latest ledger after rulings and ceiling resolutions), `openRepositoryChanges` (`[{review, round, reportSeq, repositoryChanges?, repositoryCheck?, rerunPending?}]`: every persisted change report the rules below leave open, with the `reportSeq` that a closing or rerun decision names) and `testCleanup` (`{from, trees, removed, deleted, merged}` of the latest test-cleanup record, `null` when none; an empty `removed` still reports), `lateFixes` (with an integration opening: `{afterProof, unaddressed, decision?, fixes: [{commit, state}]}`; `afterProof` counts fix commits after the current proof and is `null` without one; `decision` names the pending choice while `unaddressed` is above zero) and `verificationWarnings` (`{integration, other}`: the warnings of the latest record of each target kind, with the late-fix warnings).
With `--resume`, the result contains `next`, `reason`, `action` (`<verb>[ <subject>]`), and optional `round`, `evidence`, `cleanup`, `lateFixes` (`{afterProof, unaddressed, decision?}`, only when a late fix exists; it changes no route) and diagnostics `resumeRef`; an absent ledger folds empty and returns `plan-pending` (`action: "plan"`). The result fits within 2,048 UTF-8 bytes. Read pointers relative to the session. `cleanup` is `checkpoint` for validated cleanup of the current integration opening through an ancestor of clean HEAD, or `unbound` when no such proof is available. Follow [interruption recovery](verbs/implement.md#interruption-recovery) for action routing.
Refusals: positional arguments, invalid state or Git/filesystem fault. In the compact view, unreadable retained state returns `state-unreadable` (`next: "inspect"`, `action: "status show"`). A report stays open with `rerunPending: true` until round `<round>+1` finalizes or a `repository-changes` note exists. Close a report with a `note` record keyed `repository-changes:<review>:<round>:<reportSeq>`; record a user rerun decision with key `repository-rerun:<review>:<round>:<reportSeq>`, then run `review run`. The [repository-change rule](review-coverage.md#repository-changes-from-native-voices) decides when each key applies and who may record it.

### lint run

Arguments: <!-- GENERATED: action:lint-run -->`lint run <artifact> --session <session> [--edit <fields.json|-> | --json <json>] [--fix-review-lite]`<!-- END GENERATED: action:lint-run -->. Pass the artifact path positionally.
Result path: artifact kind, hash, errors and warnings. Findings use `L<line|-> <code>: <message>`, errors first. Maps use raw hashes and check paths, ranges and invariant quotes. Other artifacts use canonical hashes. A plan warns `outside-increment` at each path outside its pinned increment, or when the pin cannot be read. Plan and design artifacts also fail closed with `broken-citation` on invalid backticked repo-relative `path:line` and `path:start-end` refs in governed sections (excluding fenced blocks and HTML comments, and ignoring bare paths without line numbers).
Refusals: unreadable/unknown artifact or lint errors.
With `--edit` (file or stdin `-`) or `--json` (mutually exclusive), pass UTF-8 JSON fields `class`, `affects`, `rationale`, `diffRef` and optional `before`. Edit a spec, plan or design at its bound path. `after` is the current lint hash. `before` defaults to the latest edit's `after` recorded for the same bound path. If that path has no recorded edit, run `lint run` without `--edit` before the first batch, then pass its `value.hash` as `before`. Lint errors, invalid inputs and unchanged hashes refuse the append. Exact retries deduplicate. The value adds `edit: {seq, deduped, before, after}`. The summary gives the sequence and append or retry status.
With `--fix-review-lite` (needs `--edit` or `--json`; no `--host`), the call then renders the [fix-review-lite brief](#brief-fix-review-lite). The summary adds the brief path, `launchAs` and the note skeleton with its key; the value adds `brief`. Failures carry `step`: `edit` (lint errors, exit 4, nothing appended) or `fix-review-lite` (brief refusal; the edit stays and a retry dedupes it).

### diagnostics render

Arguments: <!-- GENERATED: action:diagnostics-render -->`diagnostics render --session <session>`<!-- END GENERATED: action:diagnostics-render -->. Takes no positional arguments.
Result path: `diagnostics.md` in the session folder, rendered from the whole session as `report complete` renders it.
- `diagnostics.json` (`schemaVersion: 1`) beside it holds the same Summary, role, stage, cost-driver, review-health, agent, finding and invocation rows as data, plus `truncated`. When `truncated` is `false`: `summary`, `roles`, `stages`, `costDrivers`, `reviewHealth`, `agents` (`rows`, `noLabel`, `responseRows`), `findings`, `invocations`, `omitted`. A state value is an object, for example `{"state":"lowerBound","value":12,"unmeasured":2}`, `{"state":"unavailable"}` or `{"state":"notApplicable"}`; a cost is `{"low":1.2,"high":1.2}` or a state object. A role row holds `share`, `coverage` (`usageGroups`, `unpricedUnits`, `sources` by usage source) and `limited`; a stage row holds `share`; `summary.captureSpanMs` is the capture span; a yield row holds `costPerAccepted`, `costPartial` and `priorLaunchesExcluded`. Warning lines and the text of a notes cell are in the report only. No compatibility promise across versions.
- Reader rule: read `diagnostics.json` only when it exists and parses as one object with `schemaVersion` `1`. Otherwise, or when `truncated` is `true` (the report was cut at its byte limit after full compaction), use `diagnostics.md`.
- Write: an earlier `diagnostics.json` is removed first, then the report and the JSON are written, each through a temporary file and a rename. A failed removal or report write is `diagnostics-failed` (exit 4) and writes nothing. A failed JSON write keeps the new report, leaves no JSON and warns `diagnostics.json not written (<code>)`, with no path; `report render` and `report complete` carry it in `warning`.
- Markers: `—` unavailable, `n/a` not applicable, `≥` lower bound, `~` USD estimate. Visible sections use `n/a` for a meaningless cell (no dimension, zero denominator, filler row) and `—` for a value not measured; collapsed sections keep `—` for both. `none` marks an empty notes cell.
- Unit: one host row, one `model#effort` entry of a launched delegate, or a launched delegate without usage; priced or unpriced, reason in the notes columns.
- Count values: a turn or tool-call total prints `1,234` when every unit has a value, `≥1,234 (2 unmeasured)` when some lack one (the sum of the measured units), and `—` when none has one. A host or subagent gap adds one unmeasured unit of its role to each total it lowers: the Summary, the role row and each stage row with a turn of that role. A tool cell prints `<calls> (<tool turns>)` with at most one suffix: `≥940 (≥684) (1 unmeasured)`, `12 (—)`. `(limited)` marks a Codex turn count from token-count events.
- Visible Tier-1 dashboard: `## Summary` (`Capture span` and `Toolkit time`, defined in `Terms:`; `Top findings` only when a finding is kept; warnings only when degraded), the `Terms:` block, `### Spend & Turns by Role`, `### Spend & Turns by Stage`, `## Cost drivers`, `## Review health`, `### Grounding` (omitted when empty) and `## Findings`.
- The Summary groups explicit review recovery by selection ref (`.state/diagnostics/<ref>.json`). Counts are distinct logical slots per linked review call: saved replies reused, slots with observed CLI launches (reserves included), and slots returned without a completed reply. `Uncollected` marks unavailable evidence. Ordinary retries stay in Waste / recovery.
- `### Spend & Turns by Role` groups host, subagents and CLI delegates; `### Spend & Turns by Stage` groups stages. Both show `Share` (10-character `█`/`░` bar of the cost-midpoint share, or tokens when unpriced), `Cost`, `Tokens (all classes)`, `Cache hit`, `User turns`, `LLM turns` and `Tool calls (tool turns)`. Role adds `Cache-read share` (`—` without a unit reporting a cache-read counter, `n/a` at a zero total) and `Coverage` (usage groups, unpriced units, coverage reasons). Subagent and CLI delegate `User turns` are `n/a`. Cache hit is partial for unmeasured units, token-bearing rows missing `cacheRead`, or incomplete host or subagent coverage; measured zero-token units weigh zero. The Stage note flags missing host or subagent data.
- `## Cost drivers` ranks up to five `Stage · Platform · Role · Model · Effort` groups by cost midpoint, unpriced groups after them by tokens, with `Share`, `Cost`, `Tokens (all classes)`, `Cache hit`, `LLM turns` and `Source and rate notes` (usage source such as `session`; rate origin and match such as `override qualified rate (<day>)`). A remainder row (`N more`, with `(N unpriced)` when unpriced) keeps numeric shares at 100%; its Platform to Effort cells are `n/a`. A `Rate note:` line follows a shipped generic rate. Without priced cost or tokens the section reads `No priced cost or tokens.`
- `## Review health` (omitted when no review, fix choice or step-back) has a per-round table (`Run` when multi-run, `Review`, `Round`, `Wall span` marked `(CLI only)` when a slot has untimed native attempts, `Host turns`, `Reviewer turns`, `Accepted`, `Rejected`, `Recurring`). Each CLI launch and native slot of a round is a reviewer unit. Its summary bullet sums the rounds, then `Rounds past cap`, `Fix choices` and `Step-backs` bullets per review. `### Responder yield` (`Provider`, `Model`, `M/S/C`, optional `Fix-induced`, `Accepted`, `Rejected`, `Dup`, `Cost`, `Cost / accepted`, `Notes`) shows `native` as Model on native rows and `n/a` for Model and Cost on tool rows; a `costPerAccepted` of `notApplicable` prints `0 accepted` when `accepted` is 0, else `n/a`. `partial` marks incomplete attempt coverage.
- Tier-2 `<details>` blocks hold analytical tables:
  1. `Cost & token breakdown (platform, stage, model, and metadata)`: healthy `Build`, `Host`, `Rate basis`, `Timing scope`, `Full conversation totals`, `Host retro` and `Collection health` bullets; `### Tokens by platform` and `### Tokens by stage` (uncached input, cache read, cache write, output, reasoning, `Coverage`, `Cost notes`, `Cost`). Host and subagent stages are time-derived; delegates use recorded phases.
  2. `Turn & context efficiency (by stage, role, and agent)`: per-cause CLI recovery costs, `### Context efficiency by stage and role`, and `### Turns & context efficiency by agent` (`Dispatch role`, `Event basis`, `Observed turns`, `Coverage`, `Matched turns`, `Matched uncached input`, `Uncached input / turn`, `Tool calls (tool turns)`), using the count values. A counted zero is evidence; response events, CLI launches and toolkit calls have separate denominators. `Agents with no label` follows the agent table.
  3. `Execution & review detail (phases, per-slot timing, and workload)`: `### Phases` (zero-invocation phases kept until compaction), `### Review round timing` (retry-inclusive per-slot wall time; latest finisher marked only when every slot is measured), and `### Review round workload` (calls by phase, `Host tokens`, `Host turns` and `Reviewer turns`). Multi-host rounds on unmeasured host threads render `—` for `Host tokens` and `Host turns`.
- Tier-3 `<details>` (`Invocations, provenance, and configuration`) lists per-invocation rows with `Attempt id` (omitting `Run` for a single run and suppressing `(reported: X)` when equal to configured model; marking `nudge` and `wrapUp`; the stored launch ordinal prints as `launch`) plus run provenance and config JSON.
- `Dispatch role` (agent rows; JSON `agents.rows`): the role Dispatch launched the agent under (`explorer`, `utility`, `writer`, `reviewer`, `child-orchestrator`), from launch records of the rendered session; `unknown` when no record matches or records of one agent disagree. Codex stores its launch prompt encrypted, so its native agents show `unknown`; Claude Code and Antigravity are proved on real runs, OpenCode and Copilot by fixture tests only. Never inferred from the model or host agent type.
- `Agents with no label` (JSON `agents.noLabel`): identities past the 32-label cap of a run. `≥` when a record of the run dropped agents or predates `agentsDropped`, so it may hold more.
- Findings `Source`: the finding id and run, then `agents <ids>`, `reviews <keys>` (`review-<16 hex>`, on round rows), `attempts <ids>` (`Attempt id`, Invocations table) or a record kind (`toolkit refusals` for H8, `writer launches` for H9; no row). `omitted <n>`: cited rows not printed, a lower bound when a usage read dropped agents. No source prints `none`; a retro finding prints `not recorded`. With several runs ids print as `run <n> <id>`; the JSON holds `run` and `id` per source.
- Caps: a list at its cap ends `+<n> omitted` at every report size: Grounding 20 rows; `Rounds past cap`, `Fix choices` and `Step-backs` 8 lines each; 16 entries per `Rounds past cap` or `Step-backs` line; 16 hosts; 8 OS values. The JSON holds each `<n>` in `omitted`, or `omittedEntries` of its review-health row.
- Heuristics: low host/subagent cache-read share of non-write input (`< 50%` at `>= 100,000` input + cache-read tokens). Turn-count findings give measured turns, role and estimated cost, with no verdict: an agent of role `explorer`, `utility`, `writer` or `unknown` at `>= 60` LLM turns across non-review stages (child orchestrators and reviewers are not named; a lower bound counts), and a non-review stage at `>= 120` LLM turns. Each fix says to check first whether the task was large.
- `partial` marks a gap measured in the run: a role reader note; `host usage unavailable` (host read failed or no host row); `subagent usage unavailable` (no subagent row and host read failed); delegate reasons (`delegate usage unavailable`, `delegate legacy source unknown`, `delegate stdout fallback`, `delegate coverage: <reason>`); `other host threads unmeasured`; `captures partial`; pricing reasons (`rate table unavailable`, or a unit's reason for no rate). A successful host read without a subagent row is no gap. `Full conversation totals` states the subagent scope limit without setting `partial`. See [diagnostics coverage](readme/troubleshooting.md#understand-diagnostics-coverage) for limits and recovery.
- A review round opens at its first captured review generation and closes at its latest review run end, ruling or fix-review-lite note, bounded by the next round start of any review. Calls count by start time; gaps, report/diagnostics calls and subagent usage are excluded. Plan or design rounds list rounds exceeding 6 calls or 25 host turns, or `none`. Code-only tables omit the advisory budget line.
- When diagnostics are off, the summary is `diagnostics off` and no file is written.
- With diagnostics on, a `.state/retro.json` that is missing, unreadable, malformed, non-array, or lacks a valid `grounding-<phase>` item after a map explorer brief adds a non-blocking `warning`.

Evidence: configured launch preferences do not establish observed model or effort. Missing model, effort, lineage or billing stays unknown; partial billing does not establish zero cost. Reported billing units and multipliers are not token-price USD estimates and do not prove account charges.

Cost: usage is priced from `references/pricing.json` and the config `pricing` override (entry shape, dated `periods`, id matching: [price overrides](readme/configuration.md#override-rates-for-cost-estimates)) at the run's UTC start date (earliest positive capture start, else session manifest `createdAt`, else base rates); it reads no network resource. A cost cell shows `~$1.23`, a range `~$0.10–$0.25` when low and high differ, `~$<0.01`, `~$0`, or `—` when no unit in it has a rate. The Summary `Estimated cost (host, subagents and CLI delegates)` line shows the priced subtotal and priced and unpriced unit counts. `Rate basis` gives the table date, UTC effective day or base-rate fallback, and counts by origin (shipped or override) and match (qualified, wildcard or generic). `### Phases`, `### Tokens by platform`, `### Tokens by stage`, `## Cost drivers` and `### Responder yield` show cost; Tier-3 shows none. Without a readable table the Summary reads `not estimated (rate table unavailable)` and every cost cell is `—`; a rate change reprices stored facts at the next render.
Phase cost: a `### Phases` row sums its CLI delegates and the host and subagent rows attributed to that phase by time. `unattributed phase` takes host rows and delegates with no or unknown phase; `all phases` is the run total. A run with no phases shows both rows. Token columns count CLI delegates only.
Bands and ranges: usage is stored per `model#effort` in prompt-size bands `le100k`, `le200k`, `le272k` and `gt272k` (prompt = uncached input + cache read + cache write). A tier applies to a prompt above its `abovePromptTokens` and prices the whole request; a band inside one tier takes that tier's rates. A band a tier threshold splits, and a bandless aggregate (stdout fallback) above the lowest threshold, render a range with `tier unknown`. A cache write that the source does not split into 5m and 1h parts needs both lifetime rates: equal rates give one value, different rates a range with `cache TTL unknown`. Reasoning adds `reasoning × output rate` to cost. Effort never changes a rate.
Coverage and cost reasons: coverage reasons include `no usage`, `transcript unavailable`, `invalid counters` and `unverified zero`. `Cost notes` separates cost reasons: `unpriced model`, `no usage`, `tier unknown` and `cache TTL unknown`. Each reason's cause and fix: [recovery](readme/troubleshooting.md#understand-diagnostics-coverage).
Size: the report stays within 131,072 bytes. Compaction keeps the Summary, `Spend & Turns` tables and `Cost drivers`, drops Tier-3 content, then lower-severity findings, then folds Tier-2 tables (`responses`, `timing`, `workload`, `phase`, `stage`, `platform`) before Tier-1 `yield`. A folded table keeps its top-ranked rows that fit (cost high then low, tokens, key), in normal order, and adds an `N smaller rows` row. `all phases` and `unattributed phase` never fold; the Summary total is computed before folding. Byte truncation is the last guard.
Rate refresh (maintainers): launch a research explorer against the official pricing pages in `source` (OpenRouter list price of the undated model id for aggregator-routed models such as `opencode-go`). Add or change only models with a confirmed official rate, as dated `periods`; update `asOf`; run `npm run hashes` and `npm test`. Unconfirmed models stay out and render unpriced.
Refusals: positional arguments. `diagnostics-failed` (exit 4) leaves an existing `diagnostics.md` unchanged; a failed removal of an earlier `diagnostics.json` also leaves that file, and a failed report write after the removal leaves no `diagnostics.json`. Treat it as a non-blocking note.

## Ledger records

Append JSON objects with kind, by, data, optional key and optional quote. Allowed by values are user, orchestrator and tool, except the user-only rules below. Tools supply seq and at on storage. Use stable explicit keys for bind, approval, confirm, level, escalation, edit, ruling and note; remaining kinds can derive idempotency keys. Reusing a key with different content refuses. Preserve quotes verbatim; never invent user evidence.

### bind

data: `spec` and at least one of `plan` or `design` are canonical artifact paths. Design-only work binds spec/design before a plan exists; later bind the complete spec/plan/design set. Implementation operations require a bound plan. Allowed by: user, orchestrator, tool.

### approval

data: `spec`, `plan`, optional `design` are artifact hashes, forming one approval tuple. Allowed by: user only with a nonblank quote. At medium and above, writer briefs and integration require this tuple; recorded non-intent edits may carry it forward to the current hashes.

### confirm

data: `spec` is the canonical spec hash of the user's intent confirmation. Requires a key. Allowed by: user only with a nonblank quote. `review run` for plan or design and `gate` at every level refuse `missing-confirmation` unless the latest `confirm` hash matches the current spec hash, directly or through recorded non-intent spec edits.

### level

data: level selects low, medium, high, xhigh or max. Allowed by: user, orchestrator, tool for low/medium/high; xhigh/max require by user with a nonblank quote.

### waiver

data: `criterion`, `reason`. Allowed by: user only with a nonblank quote.

### manual-complete

data: `criterion`, `evidence`. Allowed by: user only with a nonblank quote.

### escalation

data: id, state (open/resolved), summary. Allowed by: user, orchestrator, tool. A resolved review ceiling id `ceiling:<review>:<ceiling>` requires by user with a nonblank quote and a summary starting `re-author:`, `model-effort:`, `relax-split:`, `close:`, or `defer:`. The `close:` and `defer:` prefixes apply only to `plan-` and `design-` reviews. See the [review escalation options](decision-frame.md#review-escalation). `review run` opens the ceiling id with by tool. A refused resolution leaves the escalation open. A resolved `coverage:<review>:<key>` id requires by user with a nonblank quote and a summary `accept: <slot>[, <slot>]*` (unique `name[index]` slots) or `grant: <reason>`; the ledger refuses other authors and summaries. See [failed-slot coverage](review-coverage.md#failed-slot-coverage). Resolve recorded escalations with retained evidence.

### ruling

data: `subject`, `ruling`, `rationale`, optional `impact`, `trigger`, `paths` and `fix`. Allowed by: user, orchestrator, tool. A review subject is review:<review>:<finding>, and a verification subject is `verification:<cycle>:V<n>`; both use ruling accepted/rejected/duplicate/deferred. A `step-back:<review>:<round>` subject records the step-back outcome: `ruling` is `patch`, `rewrite`, `re-author` or `user`; a repeat uses key suffix `:<m>` from 2. `fix` (`proposed` or `alternative: <reason>`) is required on an `accepted` review ruling and refused on any other unless empty; stored rows without it stay valid. `impact` and `trigger` correct the finding's rating as a pair, only on an `accepted` ruling of a review finding; the toolkit derives the severity. Refused with `invalid-record`: a lone dimension, an invalid value, a `severity` key, a non-accepted or non-review ruling, a subject outside `review:<review>:R<n>-F|RED<n>`, a finding that is absent, unreadable or lacks a stored `impact`, a lowered `critical` impact (rule the finding rejected instead), an unchanged rating, and a rationale that does not literally name each changed dimension (`impact` and/or `trigger`).

A `concern:<cycle>:C<n>` subject records a verifier concern; it appends with a warning when no stored concern matches or the ruling is not `accepted`, `rejected`, `duplicate` or `deferred`; no gate reads it.

A `late-fix:<commit>` subject with ruling `unaffected` records that the late fix `<commit>` leaves proof intact; `rationale` gives the reason. It appends with a warning when no late fix of that commit precedes it (`late-fix subject <subject> matches no late fix`) or the ruling is another value (`late-fix ruling <value> on <subject> is not unaffected`); no gate reads it.

### note

data: text. For a confirmed standalone spec edit that cannot be recorded as a validated bound edit chain, include the spec path, before and after canonical hashes, diff reference, rationale and standalone review result path in the note. This fallback is weaker than a validated edit chain and grants no edit or approval authority. Allowed by: user, orchestrator, tool.

### focus

data: `bullets` is an array of 0–5 `{text, evidence}` items; each `evidence` is an HTTPS URL or a relative path with no whitespace, leading `/` or drive letter. Optional `visual` is Markdown that replaces copied walkthrough visuals. Allowed by: user or orchestrator. Requires a key; the latest record is used.

### edit

data: artifact (spec/plan/design), `before`, `after`, `class` (non-intent/intent/dependency/discard), `affects` (task IDs), `rationale`, `diffRef`. Allowed by: user, orchestrator, tool. For a confirmed spec revision before initial bind, retain canonical hashes, diff reference and rationale, bind the revised spec, then append its `edit` record. Non-intent edits extend approved hashes. Other classes need a new approval tuple under [revision protocol](spec-stage.md#revision-protocol). For each edited artifact per fix batch, run `lint run --edit`. Name every accepted finding the batch fixes in its rationale. For a qualifying plan/design SHOULD correction, record the baseline, correction and verification in an evidence-linked `focus` bullet. Include every edit as a walkthrough deviation.

### evidence

data: `criterion`, `commandDigest`, `tree`, `clean`, `before`, `after`, `exit`, path, optional artifacts tuple. Allowed by: user, orchestrator, tool; verify writes these records from actual commands. Review-only criteria reject tool evidence, including older empty-command records; only user `manual-complete` or an applicable waiver resolves them. Criterion status is `verified` for eligible tool evidence, `manual` for `manual-complete`, `waived` for waiver, and `missing` otherwise; only `missing` blocks the criteria completion gate. Automated `verifiedStage` excludes review-only criteria; every other check needs successful, clean, unchanged-tree evidence on current commands. `manual` and `waived` do not satisfy it.

### writer

data includes `phase` and `task`. launched adds path and base {commit, taskSection, seq}; finished adds `launch`, `candidate`; abandoned adds launch and reason. Allowed by: user, orchestrator, tool; worktree tools maintain actual lifecycle records.

### integrate

data includes `phase`: opened {path, branch, base, `dest` {branch,path}}; started {task,candidate}; conflict {task,paths}; done {task,commit}; abandoned {task,candidate,reason}; fix {commit,reason,reviewFix?}; sync-started {from,to,head}; sync-conflict {to,paths}; synced {from,to,head,merge,resolved?}; withdrawn {dest,from,source}; deliver-started {dest,from,source}; delivered {dest,from,source,noop?}; committed {commit,source,differing?} (tool only, from `worktree deliver`); closed {reason}; test-cleanup {from,fromTree,to,removed,deleted,merged,trees}; verification {cycle,outcome,head,reason,open,report?,artifacts?,dirty?,target?,spec?,claims?,corrections?,covers?}; the append stores `rows`, `limits`, `specHash`, `gaps` and `concerns` on it.

- Verification has a positive cycle, outcome `proved`, `partial` or `no-op`, a full commit head, and open issue IDs `<cycle>:V<n>`; proved and no-op require an empty open list.
- Proved and partial require report. Report and artifacts follow the focus evidence path rule; dirty marks uncommitted changes.
- Append checks that `report`, `artifacts`, `claims`, `corrections` and every row `evidence` entry exist as session files (HTTPS links pass for report, artifacts and evidence); a refusal names the field and path.
- `target` is `integration` (default) or `other`. `spec` is a repository-relative path (forward slashes, no `..`, no scheme). `claims` lists session claims files; `corrections` names one corrections file. Both hold JSON with `rows` and `limits`; claims add `concerns` (`id` `C<n>`, `questions`, `evidence`, `alternative`) and corrections add `retire`. Input holds no `rows`, `limits`, `specHash`, `gaps` or `concerns`.
- `covers` lists full Git object IDs of the late fixes that the cycle re-checked; `[]` reads as absent and the append stores the list as given. A late fix is a `fix` record after the first integration-target record with an empty `open` list and an outcome other than `no-op` (a `no-op` one only when no other exists); a zero-count cleanup rewrite (`test-cleanup:zero` note directly after it) is none. A late fix reads re-checked after a later non-`no-op` integration-target record that lists it, unaffected after a later `late-fix:<commit>` ruling `unaffected`, otherwise unaddressed. No gate reads `covers`.
- A row has `id`, `req`, `claim`, `grade`, plus fields by grade: `observed` needs `action`, `observed` and `evidence`; `tested` needs `evidence` or `source`; `inspected` needs `source`; `not proved` needs `reason`; `failed` needs `issue` `<cycle>:V<n>`. `source` entries are `path`, `path:n` or `path:n-m`. A claims row may set boolean `added` (a row beyond the assigned list). Corrections rows are `not proved` only and refuse `added`; a row refusal names the grade.
- The append carries the table of the latest non-`no-op` integration-target record after the opening, merges claims, applies corrections (rows replace by `id`; `retire` removes), then derives the outcome and refuses a different value: open issues give partial; no claims or corrections file gives no-op; a non-empty table of observed rows gives proved; otherwise partial.
- With `spec`, the append stores `specHash` (governed hash) and `gaps`, the spec REQ IDs that no row `req` names whole (`REQ-1` does not match `REQ-10`); a `no-op` record stores no gaps. A repeated concern ID of a cycle is stored as the next `C<n>` with `reported` holding the given ID; concerns carry forward with the table.
- Warnings go in the append result and CLI summary: no row of the record's cycle, unmatched `retire` ID, `REQ gaps: <ids>`, an unreadable spec or one without a REQ list (gaps not computed), a renumbered concern, and a row `id` that replaces a carried row of another `req` or `claim`. Late-fix warnings follow: `covers <commit> in cycle <n> matches no late fix` and `covers in cycle <n> re-checks nothing (no-op record)` (both only after an opening), and `covers in cycle <n> re-checks nothing (record of another tree)`. A record, `late-fix:` ruling or zero-cleanup note that moves the window also reports the entries that the move leaves unmatched.
- `brief verifier` appends one tool record `verification-brief` (key `verification-brief:<cycle>:<brief file name>`, data `{cycle, briefs}`, `briefs` the session-relative brief paths) after it writes the brief; an append failure keeps the brief and leaves the ledger unchanged, and a retry renders a new brief and record. The call warns `cycle <c> is not the next cycle <h + 1>` when `<c>` is not one above the highest cycle `h` of any verification record, or `h` itself after a `<h>:V0` open record (the step 9 re-check); it still writes.
- A cycle runs from its first brief record after the latest `<cycle>:V0` record to its latest verification record. The proof section lists per cycle that wall clock, `verifiers returned` (claims files of the latest record) and `briefs rendered`; the wall clock reads `no verifier launched` (a `no-op` outcome, or no brief record and no claims file), `start not recorded` (claims but no brief record) or `pending` (a verifier runs after the latest record, or the latest record opens a `<cycle>:V0` re-check). A brief cycle with no verification record warns `brief cycle <c> has no verification record` in the proof section and `status show`. No gate reads the brief record.
- With diagnostics enabled, `diagnostics render` attributes usage inside each timed cycle to a `verification` stage and adds a `Verification:` line with cycles, duration, verifiers returned and cycles without a recorded start.
- Delivery fields `from`, `to`, `head`, `merge`, `commit` and `source` are Git object IDs; `noop` is boolean; `resolved` lists paths. Delivery records require this shape; unknown fields, including `mode`, are invalid, and older records need a new session.
- operation is a stable snapshot digest; pre/final contain exact criterion identities, command arrays and commandDigest.
- Allowed by: user, orchestrator, tool; worktree tools maintain actual lifecycle records.

## Native-slot replies

When reason is native-pending, follow [native slots](providers.md#native-slots) to launch descriptors, handle `cliWave: "pending"` and timed-out handles, and rerun with unchanged arguments to consume replies. The tool consumes the reply and reuses completed slots. When the round reports `repositoryChanges`, inspect them under [review rules](review-coverage.md#repository-changes-from-native-voices) before delivery or approval. Report capability blockers or failed coverage; do not fabricate a capture. [Providers](providers.md) owns launch fidelity and read-only controls.

## Session commands

These commands use --session-dir rather than --session and run before tool calls.

### session init

<!-- GENERATED: session:init -->
`session init --objective "<objective>" --host <platform> [--session-id <id>]`<!-- END GENERATED: session:init --> creates/reuses retained workspace session state in the current Git repository. It uses the platform session identity when available and a generated fallback otherwise. Stdout: {ok:true, summary, path:<sessionDir>, reused:<boolean>}; `reused` is true when an existing folder is returned and false when init creates one. Summary is at most 1024 UTF-8 bytes. `--host` is required: pass your current platform (`claude`, `agy`, `copilot`, `opencode`, `codex` or an alias); a missing or unknown value fails with reason `usage` and leaves the manifest unchanged. Init records it as `host` in manifest.json; the toolkit takes the orchestrator only from that record. Read manifest.json for session identity. Follow optional `instructions` returned by init or reactivate. Failures return {ok:false, summary, path:null, reason:'usage'|'fault', help?} with exit 1 or 2; `help` names the section to read.

When multiple retained folders match the identity and repository, init returns exit 2 with `reason: "fault"`, `help: "session reactivate"`, `candidates`, `candidateCount` and `omitted`. The `candidates` array contains at most five folder names in ordinal order and occupies at most 1,024 UTF-8 bytes when serialized. `candidateCount` gives the full count and `omitted` gives the number outside the array. Init leaves retained sessions intact. Select a folder under the canonical repository's `.scratch/dispatch-skills` and pass its directory to `session reactivate`.

### session reactivate

<!-- GENERATED: session:reactivate -->
`session reactivate --session-dir <session> --host <platform>`<!-- END GENERATED: session:reactivate --> reactivates the same session idempotently and records the host as `init` does. Use it to declare a host on a session without one. Stdout: {ok:true, summary, path:<sessionDir>, reused:true} with the same byte cap.

### session quota-reprobe

<!-- GENERATED: session:quota-reprobe -->
`session quota-reprobe --session-dir <session> --provider <id> --mode <mode> [--model <alias>]`<!-- END GENERATED: session:quota-reprobe --> clears one quota key. Stdout: {v:1, action:'quota-reprobe', key:{provider,model,mode}, appliesTo:'future-waves'}. Omit model for the provider default (null). Provider and mode must match a known provider implementation. Changes affect future provider selection. It also clears the `(provider, model)` `empty-output` breaker for that key.
