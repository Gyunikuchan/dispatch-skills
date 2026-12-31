# Diagnostics report format

With diagnostics on, a run writes two files to its session folder:

- `diagnostics.md`: a digest for agents. Its head, headings and lines explain themselves; each heading names in brackets the JSON keys with all rows. People read the walkthrough page.
- `diagnostics.json`: every row, as data.

This reference holds what the digest does not say: how figures are made, their limits, and what the JSON states and keys mean.

Not in either file, by design: user source, objectives, commands, paths and file names of the project, server names and identities. Retro and grounding notes are free text of the host agent: the note gate refuses absolute paths, URLs, emails, UUIDs and secrets, and cannot detect other project content.

## Digest

A section without data is absent, as is a table column that is unmeasured in every row. A line states what a cut left out.

| Section | Rows printed |
| --- | --- |
| Findings, Stages, Reviewers, Follow-ups, Grounding | All |
| Agents by stage | At most 15, each at least 2% of run cost |
| Main agent context by source | At most 12, each at least 1% of main agent cost |
| Review rounds | The 20 longest |
| Slow toolkit actions | At most 10, each over 1 minute |

- A report over several runs (a design with its increments) marks rows `run <n>`, sums stage times that can overlap, and has no working-time split or delivery size.
- `Slowest reviewer (ahead of next)`: the model of the reviewer that ended the round (its slot when no model is recorded) and by how much; `≥` when a reviewer has no timing, so another can be the slowest.

## Findings

- A finding is a retro note of the host agent (named by its note id) or a heuristic (`H1`…). `Fix (unverified)` is a proposal: check it against the current file.
- Notes print first, by category; heuristic findings follow by cost at stake, then time. Heuristic causes with one id and component merge and their stakes add.
- Stake: `H1` failed attempts (cost, else driver time); `H4`, `H5` the cited launches; `H10` that platform's role; `H11`, `H12`, `H13` the cost in the evidence; others and notes none.

| Id | Flags |
| --- | --- |
| `H1` | Failed CLI attempts of one failure class; a quota or capacity refusal that spent nothing and that a fallback recovered is left out |
| `H2` | A review that re-raises a rejected finding, or answers `patch` to the three-round step-back 3 times in a row |
| `H3` | A round that rejected more than half of 3 or more findings |
| `H4`, `H10` | Under half of input and cache tokens read from cache: a platform delegate's platform (`H4`), or a host or subagent role with at least 100,000 such tokens (`H10`) |
| `H5` | One launch of 3 or more with over half, and over twice an even share, of the measured uncached tokens |
| `H8` | The same avoidable toolkit refusal twice or more |
| `H9` | Writer relaunches |
| `H11` | A subagent group or agent, never the main agent, above 35% of priced run cost and $1 |
| `H12` | Review rounds past the cap above 20% of priced run cost and $1 |
| `H13` | Cache rebuilds above 10% of priced run cost and $1 |

## Cost

- Costs estimate spend, not account charges. Copilot uses the first source that prices the unit or rebuild: a `config.jsonc` [pricing override](readme/configuration.md#override-rates-for-cost-estimates), complete `copilotUsage` billing data ($0.01/AIU), then `pricing.json`. Other platforms use list prices with overrides. Table rates use the run’s UTC start date and the base rate for `-free` or `:free` models. Stored usage reprices on render.
- Calls with fast mode, US-only inference or paid web search price at the standard rate; a warning gives their count.
- Usage is stored per model and effort in prompt-size bands `le100k`, `le200k`, `le272k` and `gt272k` (uncached input + cache read + cache write). A range means a tier or cache lifetime that the data does not fix.
- A transcript is read once per usage row, also for a host session spawned by another. An advisor call counts to its parent agent. A compaction call that Claude Code recorded counts to the agent that it compacted, as spend that is no turn.
- A quota or capacity refusal before any response counts as $0 and has no reviewer row, except a capacity refusal whose session could not be read.
- `partial` marks a gap measured in the run (`Measurement gaps` in the Summary states it); the real total can be higher.
- `median of N earlier … runs`: stored reports of the same verb beside this session, needing 3; `Earlier median` likewise needs 3 reports that priced the stage, and compares a stage's whole cost, which the overlap shifts.
- `per 100 changed lines`: run cost over added plus removed lines of the landed delivery; a binary file counts no lines.

### Main agent context

Measured for a Claude Code host only; `partial` when one host session gives no data.

- New tokens of a source: the growth of the prompt that each message wrote to the cache. The message's own earlier output is `own output`; the rest splits over what entered since, by text length.
- Re-read tokens: each later cache read is shared over the sources still in context, in proportion to their size, until a compaction.
- Cost: new tokens at the main agent's average cache-write cost per token, plus re-read tokens at its average cache-read cost. Advisor calls are left out. Source costs never add up to more than the main agent's cost.
- The split and the costs are estimates. `Without a source` is the rest, and holds compaction calls.
- Source names: built-in tool groups (`shell output`, `file reads`, …), `other tools` for every other tool, `toolkit: <action>`, and `rules: <shipped file>`. Calls that a script made take the names of the same calls outside a script. The text that the script returned is shared over them by the length of their results, so a file that the script read but did not return can draw a share; without a recorded call it reads `other tools`.
- A turn is a message of the main agent; `tool turns` called a tool.

### Cache rebuilds

A rebuild is a call that writes again what its agent had cached on the previous call, while the prompt did not shrink: the smaller of (previous cache read + write − this read) and this write. Its cost is those tokens at the write rate minus the read rate; the wait is the gap between the two calls. Host and subagents only. Any cause counts, not only a wait.

### Reviewers and rounds

- A native reviewer's cost, tokens and time come from the host subagents of its slots and are in no run, stage or agent total. Without one subagent per slot run they are lower bounds or unmeasured, and `subagentGap` says why: `no match`, `several matches`, `no label`, `host not read` or `shared subagent`.
- A finding from several reviewers credits each. A `duplicate` ruling credits its raiser with the original issue.
- A round runs from its first review generation to its latest run end, ruling or light-review note.
- `review churn`: the cost of rounds past the cap or with a fix-caused finding.

## Time

- Stage time is the time that the run's clock read that stage; stage times of one run sum to its capture span: from the user's last message before session init (else the first toolkit record) to the last toolkit record, without idle time. The turns from that message to init belong to the first stage. The closing reply after the last toolkit call is not in the report, because the report exists before that turn.
- Overlap is the time in a stage's own recorded intervals that the clock gave to another stage. Elapsed time is the stage time plus its overlaps. Only verification, the reviews and lite review have such intervals. An overlap under one second is not shown and adds no time to the elapsed time. Elapsed times can add up to more than the run.
- `Waited` is the part that waited for the user, from the end of running work to a user message. It needs dated host user messages (including Copilot) and reads of all host sessions.
- The work is delivered from a landing (its commit, else the delivery of a change already committed) or the drop of a follow-up until the next reopening. A wait whose message arrives then, also the pause after a message that got no work, is idle: no time figure holds it. The work then, such as an answer or a direct commit, still counts. A design and its increments have no idle time.
- It reads too short for permission prompts and, outside Claude Code, question-tool waits, and after a resumed subagent; too long when the main agent ran a program as a message arrived or a subagent's records were read in part.
- Working time (time minus waits) splits in this order: a subagent or platform delegate ran, else a toolkit call ran, else the main agent alone. So a toolkit action beside a subagent counts to the subagent, and one slow action can outlast the toolkit part. It needs one run with every host session read in full.

### Stage attribution

- Host stages follow the clock. A subagent that serves one review, verification or page render counts to that stage whatever the clock reads; platform delegates count to their recorded phase.
- `lite review`: light reviewers, and the turns from a fix-review-lite brief to the note that ends it. A full review holds its stage from `review run` to its last ruling; `verification` holds verification cycles outside both.
- `implementation` starts at approval or the first writer launch. `delivery` starts when `worktree deliver` begins to write; a failed one returns to `implementation` at the next writer launch or `check run`.
- `walkthrough` holds the cold-read agent and the story and render turns, counted by call, so it has cost and no time. It reads slightly low. Codex native agents are not role-identifiable, so theirs stay on the clock.
- A follow-up starts, in each host session, at the user's first message while the work was delivered before its reopening (else at the reopening), and ends at the next follow-up or capture end. So a question and a direct commit before the reopening belong to it, and the delivery stage ends at that message. Time worked is the time from the earliest such start to the commit without any wait or idle time. Its turns are `implementation` unless a delivery, verification or review covers them.
- `counted in <stage>`: a stage with overlap and no main agent cost. Its main agent turns fall in the named stages, which are the stages beside it that took its clock time; several join with ` and `.

## JSON

`diagnostics.json` has `schemaVersion` `7` and holds the digest's model with every row. Read it when it parses as one object with that version and `truncated` is not `true`. `truncated` is always `false`; a `true` one was cut by an earlier build. No compatibility promise across versions, and an older report can lack a key of a later build.

States: a measured value is `{"state":"exact","value":12}` or `{"state":"lowerBound","value":12,"unmeasured":2}`; `{"state":"unavailable"}` is not measured (`—`); `{"state":"notApplicable"}` has no meaning here (`n/a`); `notMeasured` marks a host or block that gives no data. A text value is `{"state":"value","value":"…"}`; a cost is `{"low":1.2,"high":1.3}` or a state. Unmeasured never reads as `0`.

| Question | Key |
| --- | --- |
| Run totals, clock, working-time split, delivery size, comparison | `summary` (`comparison.stages`, `workingTime`, `delivered`, `cacheRebuilds`) |
| Which version, hosts, OS, rate table, rates used | `provenance`: `version`, `build`, `hosts`, `os`, `startedAt`, `endedAt`, `rateBasis` (`originCounts` and `matchCounts` each include a `billing` count for Copilot telemetry) |
| Which models, effort, reviewers and round limits | `provenance`: `settings` (last snapshot, resolved at the run's level: the recorded one, else that of its last review round, else `medium`), `config` (each distinct snapshot) |
| Is the collection or note list complete | `provenance`: `collection`, `retroState`, `retro` (accepted and rejected notes, `rejectedBy` reason) |
| Warnings and identity checks | `warnings`, `reconcile` |
| Findings and their cited rows | `findings` (one per cause; `sources` cites reviews, attempts and agents) |
| Cost by stage, role, tier | `stages`, `roles`, `tiers` (`Host`, `Utility`, `Coding`, `Reasoning`, `Orchestrator`, `Unknown`) |
| Time lost to other stages, and elapsed time | `stages[].overlaps` (`stage`, `timeMs`), `stages[].elapsedMs` |
| Cost by agent, token class, model, rebuilds | `costDrivers` (`parts`, `groups`, `rebuilds`) |
| Turns, new context per turn, tool calls by agent | `agents`: `responseRows` (per stage), `rows`, `noLabel`; `contextEfficiency` (per stage and role) |
| What filled the main agent's context | `contextSources` (`rows` with `rereadTokens` and `cost`, `costByClass`) |
| Tokens by platform, stage and model | `tokensByPlatform`, `tokensByStage` |
| Each launch: platform, model, effort, outcome, tokens | `invocations` |
| Toolkit and platform delegate action times | `phases` |
| Retries, failures, churn | `recovery`, `reviewRecovery` (reused, launched and unresolved slots) |
| Reviewer usefulness, rounds, kinds, fix choices | `reviewHealth` (`yields`, `yieldTotal`, `roundRows`, `kinds`, `pastCap`, `choices`) |
| Round critical path and host turns | `roundTiming`, `roundWorkload` |
| Follow-ups, verification, grounding rounds | `followUps`, `verification`, `grounding` |
| Platform delegate lineage and billing | `accounting` |

- `reconcile` checks: `usage-counted-once`, `drivers-sum` (cents), `yield-total`, `yield-unresolved`, `round-critical`, `stage-split`, `stage-times`. A failed check warns and both files are still written.
- `dispatchRole` comes from launch records, never from the model: `explorer`, `utility`, `writer`, `reviewer`, `voice` (`delegate run`), `child-orchestrator`, `verifier-lead`, `verifier` (named rows, on the coding tier), `ad hoc` (subagent without a Dispatch brief), `unknown`. Codex encrypts launch prompts, and agents of a child orchestrator are in the increment's report.
- `agents.noLabel` counts agents past the 32-label cap of a run.

## Gaps and recovery

Coverage and cost reasons, in `coverage` and `costNotes`:

- `unpriced model`: no rate for the id, over 32 model/effort keys, or a missing counter rate; add a `pricing` entry with every counter the route reports, then render again.
- `no usage`, `transcript unavailable`, `invalid counters`, `unverified zero`: inspect that platform's session storage; `no usage` also covers a launch the model provider refused.
- `unrecorded steps`: a cut-off OpenCode step, or a compaction without recorded usage of a Claude platform delegate, left no record; read counts as lower bounds.
- `unmeasured compactions`: a compaction has no recorded call, reply or usage (for example an older Claude Code version, or an aborted call); cost is a lower bound, while counts of turns and time stay exact.
- `tier unknown`, `cache TTL unknown`: read the range as bounds, or set both cache lifetime rates.
- Host read notes: `no adapter`, `no host id`, `invalid host id`, `host id file missing`, `invalid session start`, `zstd unavailable`, `no usage records`, `read-error:*`.
- `host sessions unread <n>`: render on the machine that holds the transcripts, else accept the lower bound. A host that deleted old transcripts loses that spend on a new render.
- `retries` (`recovery.wasteCost`): the cost of the launched platform delegate attempts whose reply was not accepted or that belong to a superseded generation; a failed attempt that a resume of the same session recovered is no waste. `recovery.byCause` counts launches by cause, accepted ones too, so its costs do not add up to it.

## Writing

- A render reads every host session that wrote a capture, except one that only looked (`status show`, `ledger query`): it did other work. A conversation that joined later counts only from the user's message that led to its first other call, and its earlier looks are left out, because it can hold earlier work of its own. Captures are written with diagnostics on or off; refusal messages and recovery selections only with it on.
- A failed render, removal of the earlier `diagnostics.json` or report write is `diagnostics-failed` (exit 4). A failed JSON write keeps the new report, leaves no JSON and warns `diagnostics.json not written (<code>)`.
- With diagnostics off, `diagnostics render` reports `diagnostics off` and writes nothing.
