# ADR 0019: Diagnostics report, cost estimates and diagnostics.json

- **Status**: Accepted
- **Date**: 2026-11-15
- **Updated**: 2026-12-23
- **Audience**: Maintainers
- **Absorbs**: ADR 0020 (diagnostics.json)

## Context

Maintainers tune routing (cheaper explorer, utility and writer models) for efficiency, but raw token counts hide a 5× to 50× spread in model rates and prompt-size pricing tiers. Host transcript rows and platform delegate stdout sums used separate counter logic, and route prefixes or version suffixes prevented consistent model matching.

`diagnostics.md` was the only diagnostics output. Agents that analyse a run parsed its Markdown tables, a finding could not name the agent or review that caused it, and agent rows showed `subagent-<n>` with no role, so an explorer, a utility worker and a writer could not be told apart.

## Decision

### Unified usage layer with banded storage

One per-platform usage layer parses session transcripts and CLI stdout into per-request usage across host, platform delegates and nested subagents without persisting raw requests. Capture folds each request into counters per `model#effort`, split into prompt-size bands at known tier thresholds (up to 32 keys, `MAX_MODEL_KEYS`, plus an unpriced `other` bucket), with CLI stdout totals as a labelled fallback. A platform delegate launch whose output passed the capture limit reads its session alone and never its cut output, which holds partial totals. Token counters stored by band, not capture-time dollar amounts, keep historical runs repriceable when rate tables change. The usage layer reads one row per model call: a Claude advisor call and an OpenCode compaction call are spend without a turn, so they add tokens and cost to their model and no turn, tool call or per-turn input to the agent.

### Shipped rate table with config override

A hash-tracked JSON rate table stores USD rates per million tokens, prompt-size tiers, dated `periods` and sources. An optional config `pricing` table adds or overrides entries (including `route/model` and `route/*` wildcards); override issues warn in `doctor` without blocking launches. Pricing runs only at render time, on the run's UTC start date, so historical sessions keep the rates in effect when they ran. Aggregator routes (`opencode-go`) use the model maker's own endpoint price, and OpenRouter's list price only for a model whose maker has no endpoint, because OpenRouter's featured list price changes with whichever provider it features.

### Banded tier pricing and model ID matching

- **Tier pricing with range fallback:** A band within one tier prices the whole request at that tier. A band straddling a threshold, an unsplit aggregate above the lowest threshold, or an unsplit cache write with differing lifetime rates renders a `low–high` range with a named reason. Reasoning tokens add output-rate cost and count toward billed tokens only where reported apart from output, which only OpenCode does; Antigravity output already includes its thinking tokens.
- **Model ID resolution:** Qualified IDs match case-insensitively against exact `route/model`, then `route/*`, then the longest generic model prefix after stripping route and version suffixes (covering Bedrock, Vertex and dated aliases). Suffix stripping repeats until the ID is stable, so stacked suffixes such as `-20260101-free` or `:free` resolve to the base model's list rate. Each priced unit records its rate origin, match kind and tariff period without exposing local override secrets.

### Transcripts and the rate table are the cost source

The report does not read a cost that a CLI reports about itself. It would add a second source with no accuracy gain: Claude's figure equals the estimate, and OpenCode stores 0 for subscription launches, so old sessions could not be repriced either. Cost is therefore a list-price equivalent, and the report says so.

### Coverage notes and compaction-safe placement

Session and comparison reports share coverage calculations and separate unpriced models from missing-telemetry gaps. Native slots rely on host-subagent transcript rows, not a synthetic estimate, to avoid double counting. A host session that a captured host session spawned as a subagent is read once: the render drops the child session and extends the parent's window to the child's end, because a platform that runs a subagent as its own host session otherwise counts its usage under both; Copilot stays a documented telemetry gap. Cost totals appear in visible executive sections (`Summary`, `Spend & Turns`, `Findings`, `Cost drivers`, `Review health`) ahead of the collapsed Tier-2 `<details>` breakdowns and the Tier-3 Appendix, so cost visibility survives report compaction.

### One compacted model, two formatters

`renderDiagnostics` builds one compacted report model; `diagnostics.md` and `diagnostics.json` are two formatters of it. The JSON serialiser reads no run facts, so a JSON number is the model value that the table cell formats.

- **Schema version 5:** holds the full model: provenance, warnings, reconciliation results, Summary, review health, role, tier, stage, cost-driver, grounding, token, phase, recovery, round timing and workload, agent, finding and invocation sections. A text cell is a `TextValue` state object and no cell is a bare `null`, so an agent reads every cell without a Markdown parse. No compatibility promise holds across versions: a reader of report sections takes version 5 alone and checks `schemaVersion` and `truncated` before any other key. The triage retro view reads only `provenance.startedAt`, which keeps same-day cutoff precision, and `summary.captureSpanMs`; every version shares their shape, so it reads any version, and a file without both gives no stored end.
- **Value states:** a lower bound, an unavailable value and a not-applicable value are separate explicit states, never a formatted string or a bare `0`.
- **Write order and failure rule:** each render removes an earlier `diagnostics.json`, writes the report, then writes the JSON, each through a temporary file and a rename. A failed JSON write keeps the new report, leaves no JSON and returns the warning `diagnostics.json not written (<code>)`, which holds no path. A failed removal writes nothing, so the earlier pair remains. A report write that fails after the removal writes nothing more. No JSON from an earlier render stays beside a newer report.
- **Byte cut:** the report keeps its byte cut as a guard. Lists that compaction cannot fold have caps that print an omitted count, so the cut does not fire for the measured fixtures. If it fires, the JSON holds only `schemaVersion` and `truncated: true`.

### Attribution, yield and reconciliation

- **Count once:** a design report holds the design run and each increment run. The design run's host read skips each completed increment's capture window, and the increment run reads its own window, so a host or subagent usage row counts in one run. Render also counts raw rows found in more than one run's set and keeps only that count.
- **Agent, role and tier:** each unit carries a run-qualified agent label (`host-<n>`, `subagent-<n>`, or `delegate-<n>` for a CLI invocation), a Dispatch role (`host` for host rows) and a tier. An advisor call keeps its parent's agent, role and tier, adds `advisor`, and stays a separate group, so it shows its own model and no turns. In `Cost drivers` an advisor call stays in its parent's row, marked.
- **Reviewer yield:** one row per platform, model and effort counts distinct issues (`Unique`, `Exclusive`, `Shared`), rulings, runtime and cost. `Raised (M/S/C)` counts every finding in the row's own replies at that reviewer's severity, repeats and rejected findings included, so it measures thoroughness where `Accepted` and `Exclusive` measure usefulness. `Rounds` counts the review rounds the row answered, because a cumulative total compares fairly only beside the rounds behind it. An issue key is run-unique. A finding merged from several sources credits each source, and a finding ruled `duplicate` credits its raiser with the original issue, taken from the first finding id in the rationale; a duplicate that names no id counts as unresolved. The `Total` row counts each distinct issue once and sums `Raised`.
- **Critical slot:** one function marks, per review round, the slot that ends last; a round with an unmeasured slot marks it a lower bound and names each unmeasured slot's reason.
- **Reconciliation:** render checks five identities between independent sources (usage counted once, drivers plus remainder equal the priced total, yield Total equals the distinct issues in the findings files, no unresolved duplicate, a critical slot or reason per round). A failed check adds a Coverage warning with both values to both files and never blocks the render, because a telemetry gap must not lose the report; `diagnostics.json` records every result in `reconcile`.
- **No usage persistence:** diagnostics adds no SQLite table and stores no usage snapshot. A snapshot helps only a re-render after the host's transcript retention, which no retained session has reached, and cannot hold fold dimensions added later. `diagnostics.json` already gives agents every value, and the maintainer triage script slices it.

### Tier rollup and delegate-only phases

`### Spend & Turns by Tier` folds host, subagent and delegate units into six Dispatch tiers (`Host`, `Utility`, `Coding`, `Reasoning`, `Orchestrator`, `Unknown`) by Dispatch role and review stage, so a maintainer sees which tier tuning moves. The Role, Tier and Stage tables share one column set after the first cell, so a reader compares the same measure across them; a cache-read share column is left out because it nearly repeats `Cache hit`. A host gap joins `Host` and a subagent gap `Unknown`, so Tier rows reconcile with Role rows. `### Phases` covers delegates and toolkit calls only, because attributing host and subagent spend to a phase by time guessed at overlap; that spend stays in the Stage table. `Waste / recovery` splits retry waste from failed-attempt driver time and from review churn, which heuristics `H11` and `H12` price against run cost.

### One driver per agent, with cost parts

`Cost drivers` holds one row per host or subagent across its stages, and one per platform, model and effort of the delegates, because a row per agent and stage split one costly agent into rows that each looked small. A row splits its cost into uncached input, cache write, cache read and output, which shows what to change; pricing sets the parts, so no total changes. The table prints up to 10 rows or the rows to 80% cumulative share (5 to 12) and names the remainder's cost per tier. The JSON keeps the groups of each row, and the agent table keeps one row per agent and stage.

### Findings ranked by stake

`## Findings` follows the Summary. Each finding states what is at stake, an estimated cost, else driver time, else none, and ranks by it, because an order by category put seconds of lost time above most of a run's cost. Causes that share a heuristic and component print as one finding; the JSON keeps one entry per cause, so the triage script still recognises an increment's finding in a design report.

### Cache rebuilds

The report shows the cost of prompt content that an agent wrote to cache again, and `H13` flags a run where it is large.

- **Computed at render from call order:** the rule compares each call with the previous one of the same agent, which the folded usage rows no longer hold. Render reads the transcripts again each time, so the tally needs no storage.
- **Host and subagents only:** a delegate launch is one short CLI process, and most delegate platforms report no cache write. A record that cannot show a rebuild prints `—`, never 0.
- **Any reason counts:** a rebuild for another reason than a wait counts too, because token counts do not show the cause.

### Roles from launch records

With diagnostics enabled, each Dispatch producer of a native launch file stores one record: the role (`explorer`, `writer`, `utility`, `reviewer` or `child-orchestrator`) and the first 16 hex characters of the SHA-256 of the file's session-relative, forward-slash path. The record stores no path, because a native prompt directory can hold an artifact slug. The render reads every host session that wrote a capture, each once on its own platform, and counts unreadable ones as a coverage reason. The host usage read matches each agent's launch prompt to a record and keeps only the role token. An agent with no match, or with records of two roles, shows `unknown`; a role is never inferred from the model or the host agent type.

Host support: Claude Code and Antigravity are proved on real runs; OpenCode and Copilot are matched by fixture tests only; Codex stores the task encrypted, so its native agents always show `unknown`.

### Retro notes: strict gate, measured grounding, maintainer recurrence

- **Strict gate that warns:** the gate still refuses an unknown component or category, because the component gate keeps private paths out of a report that users share. `diagnostics render` and `report complete` name each refused note in a non-blocking `warning`, so the host that wrote it repairs it.
- **One measured note per grounding round:** each note counts the facts that changed the work and the facts that the round missed. A falling `changed` count with a low `missed` count shows when a trial run without that round is worth it; the counts alone prove nothing.
- **Recurrence lives in the maintainer triage skill:** only a maintainer compares sessions, so shipped runs pay nothing, and the raw `retro.json` does not change with the report schema.

### Refusal messages

With diagnostics enabled, a counted toolkit refusal stores its summary as `message` beside `tool`, `action` and `cls`, only when the summary starts with an allowlisted word (letters and hyphens, at most 24 characters, with optional leading dashes or quote and optional trailing quote or punctuation). From the first other token to the end, the text becomes one `<redacted>`, so no word after an echoed path, key, id or credential survives; the result is at most 160 bytes, cut at a word boundary. The sanitizer applies the same rule when it reads a capture, so a hand-edited capture cannot carry other text. The rule is an allowlist because a blocklist needs token boundaries that refusal text does not give.

A message reaches `diagnostics.json` only through the repeated-refusal finding (H8), which quotes up to three distinct messages with their counts.

## Consequences

- Maintainers compare estimated dollar cost across phases, platforms, roles, models and efforts, and see every pricing approximation or telemetry gap.
- Agents read rows, numbers, value states and findings as data without parsing Markdown; each finding lists the reviews and attempts it cites.
- A reader must not use `diagnostics.json` after an unknown `schemaVersion` or when `truncated` is `true`.
- A re-render after the host deleted old transcripts loses host spend; a longer host transcript retention keeps old sessions re-renderable.
- Roles on Codex, and roles of agents that a child orchestrator launched in its own session, show `unknown` in the parent report; the increment session's report shows the role it recorded. Older captures hold no launch records, so their agents show `unknown` and their no-label count is a lower bound.
- `diagnostics.json` is at most 1,048,576 bytes, eight times the report limit; no run-time cap is added.
- Residual: a secret made only of letters and hyphens, at most 24 characters, passed as a key or option name, and the leading plain words of a relative path with spaces, can be stored in a refusal message.
- Limits of the cost report, each with its effect:
  - A cache-rebuild cost is an estimate from token counts and leaves out platform delegates.
  - Work before the session starts and after the last toolkit call is outside the capture window, so the report omits its cost.
  - DeepSeek charges double at peak hours (01:00–04:00 and 06:00–10:00 UTC, Monday to Friday, except Chinese public holidays); the report prices at the off-peak rate, so peak-hour spend reads low.
  - Fast mode, regional processing, web search fees and OpenAI cache writes are not priced, so a run that uses them reads low.
  - A failed OpenCode launch can leave a step with no token record; the launch keeps its recorded steps, and only the unrecorded step is absent from the total.
  - Claude CLI output gives an incomplete cache-lifetime split when the advisor ran, so a launch that falls back to it can show a cost range.
  - A transcript gives no effort for an advisor call, so its effort shows as not reported.
  - Stored captures are not rewritten, so Antigravity platform delegate usage captured while its thinking tokens counted apart from output can still bill them twice.
- The shipped rate table needs periodic refresh. The [toolkit reference](../../skills/dispatch/references/toolkit.md#diagnostics-render) documents the JSON contract, the reader rule and the host limits.
