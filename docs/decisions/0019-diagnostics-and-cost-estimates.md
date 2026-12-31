# ADR 0019: Diagnostics report, cost estimates and diagnostics.json

- **Status**: Accepted
- **Date**: 2026-11-15
- **Updated**: 2026-12-31
- **Audience**: Maintainers
- **Absorbs**: ADR 0020 (diagnostics.json)

## Context

Maintainers tune routing (cheaper explorer, utility and writer models) for efficiency, but raw token counts hide a 5× to 50× spread in model rates and prompt-size pricing tiers. Host transcripts and platform delegate output count usage differently, and route prefixes and version suffixes hinder model matching. A finding must name the agent or review that caused it. The maintainer acts on reports that users share: a fresh agent on another machine, with no session folder, transcript, configuration or repository, and it pays for every byte it reads.

## Decision

[Diagnostics format](../../skills/dispatch/references/diagnostics-format.md) owns how figures are estimated, their limits, the JSON keys and states, and the gap reasons; the report states its own layout. The decisions below give the why.

### Recording and the setting

- **Always record:** Every session records its toolkit call times and outcomes, host session ids, platform delegate usage, native launch roles and hashes, and build and configuration identity, with `diagnostics` on or off. These figures cannot be recovered later, recording costs milliseconds and no tokens, and the [walkthrough page](0027-portable-html-walkthrough.md) shows cost and time from them. The records stay in the session folder.
- **The setting gates what costs tokens or serves only the report:** `diagnostics` controls the report, the retro notes and their instructions, and whether refusal messages and recovery selections are stored.
- **Rejected: record only the host session id.** It loses platform delegate cost and call times, so the stage split is unreliable.
- **Rejected: find the host transcript only at render.** It misses the earlier host sessions of the run and all platform delegates.

### Usage layer and cost source

- **One usage layer:** It parses host, platform delegate and nested subagent usage per request, without persisting raw requests.
- **Tokens by band, not dollars:** Counters are stored per model, effort and prompt-size band, so historical runs stay repriceable when rate tables change.
- **Cut output is never a source:** A delegate launch whose output passed the capture limit reads its session, because cut output holds partial totals.
- **Cost sources:** For Copilot, a `config.jsonc` pricing override that covers the counters wins. Otherwise, use complete `copilotUsage` billing telemetry at $0.01 per AIU, then fall back to `pricing.json`. The table alone cannot represent Copilot gateway cache-write billing or price unlisted models. Other platforms use rate-table estimates: Claude’s own cost figure matches the estimate, and OpenCode stores zero for subscription launches. Neither telemetry nor list prices prove account charges.
- **No limit on reads:** The readers have no size or count limit and hold one file at a time, because a limit hid most of the cost of two long runs, and their reports showed only `partial`.
- **Rejected: higher limits.** Sessions grow into them.
- **A free refusal costs $0:** A quota or capacity refusal without usage or response counts as $0, except a capacity refusal whose session could not be read, because counting it as unknown marked almost every report partial and so hid real gaps.
- **No usage snapshot:** Diagnostics adds no table for one. A snapshot helps only a re-render after the host's transcript retention, which no retained session has reached, and cannot hold fold dimensions added later. `diagnostics.json` already gives agents every value.
- **Compaction calls come from the record file:** A compaction's usage is not in the transcript; Claude Code keeps it in a call record beside the transcript. That format is internal to the program, so an unknown shape becomes a stated gap (`unmeasured compactions`), never a failed render. Rejected: leave compactions out and say so, because their exact usage is on disk.
- **A run starts at the user's request:** The window opens at the user's last message before session init, in the host session that ran init, matched by its id. Those turns read the request and the skill, so they cost the run's first stage. Rejected: start at init, which drops that spend.

### Rates and matching

- **Shipped table:** A hash-tracked JSON table holds rates, tiers, dated periods and sources. A config `pricing` entry overrides it ([price overrides](../../skills/dispatch/references/readme/configuration.md#override-rates-for-cost-estimates)); a bad entry warns and never blocks a launch.
- **Price at run date:** Pricing runs only at render, on the run's start date, so a historical session keeps the rates in effect when it ran.
- **Aggregator routes:** The [refresh-pricing skill](../../.agents/skills/refresh-pricing/SKILL.md) owns how to price them, and why.
- **Ranges over guesses:** Where the data cannot fix a tier or cache lifetime, the report shows a range with a named reason.

### A digest for agents over a complete JSON

- **Agents are the only reader:** People read the [walkthrough page](0027-portable-html-walkthrough.md). One reader allows one layout: no folds, glossary or first screen.
- **Each fact once:** `diagnostics.md` states each figure and finding once, cuts small rows with a line that gives their number and total, and names the JSON key with all rows. It states the Dispatch build, the system and the settings that shaped the run, because a shared report's reader cannot look them up.
- **No finding needs the user's machine:** A finding names a shipped file and carries its evidence, and a fix asks for data by its `diagnostics.json` key, never for a session file, log or transcript that the reader cannot open. The host agent writes its notes to the same standard. What a report may hold is limited too, because it leaves the machine: no project content, path, command or identity.
- **One report model:** `diagnostics.json` holds every row of that model and the full configuration, so the size of the Markdown never removes data. No size cap or compaction: the section cuts bound the digest.
- **Rejected: keep a first screen for people.** It serves both readers and keeps the repeated tables; the walkthrough page serves people.
- **Rejected: only remove the duplicates.** It needs no second step and stays several times larger, and most rows never lead to a fix.
- **No compatibility promise across schema versions:** A reader takes one version and skips a stored `truncated: true` report, which an earlier build cut. The triage retro view reads only two keys of the report whose shape every version shares, so it reads any version.
- **Explicit value states:** A lower bound, an unavailable value and a not-applicable value are separate states, never a formatted string or a bare `0`.
- **Never stale:** No JSON from an earlier render stays beside a newer report, and a failed JSON write never loses the report.

### Cost of the main agent's context

- **Why:** The main agent is often the largest cost, and context is paid again on every later call, so new tokens alone rank the sources wrongly.
- **Estimate:** Each source costs its first write plus its share of each later cache read until a compaction, at the main agent's average rates, so the sources never add up to more than its cost. Built-in tools are named; other tools share one name, so no command, path or server name is recorded.
- **Claude Code only:** The split needs per-message context from the transcript; other hosts read as not measured.
- **Scripted calls:** The text that a script delivered is shared over the calls that the transcript records for it, by the length of their results, so each share goes to the row of the same call outside a script. Without this, one delivery tool hid every source. It is an estimate: a result that the script read and did not return still draws a share.
- **Rejected: match the delivered lines to the results.** It is more code and gained little in a trial on two sessions.
- **Rejected: use the recorded lengths unchanged.** It sizes text that the model never got.
- **Rejected: split shell output by kind of command.** About half or more of it comes from batched commands of several kinds.
- **Rejected: metrics for repeated reads and the largest single results.** Measured repeats are too small to matter, and the host already caps result size.

### Attribution and layout

- **Count once:** Each usage row counts in one run, and a host session that another captured session spawned is read once, so no usage counts twice. A conversation that only looked at the session counts to no run, because its usage paid for other work. For the same reason a conversation that joins later counts only from the user's message that led to its first call that does more than look; a question that it asked before that is left out, as the records cannot tell it from other work. Copilot stays a documented telemetry gap there.
- **Reconciliation never blocks:** A failed check between independent sources adds a Coverage warning, because a telemetry gap must not lose the report.
- **Tier rollup:** Spend rolls up by Dispatch tier, so a maintainer sees which tier tuning moves.
- **Reviewer yield:** Raised findings measure thoroughness, accepted and exclusive issues measure usefulness, and a cumulative total compares fairly only beside the rounds behind it.
- **Rejected: attributing host and subagent spend to a phase by time.** Phase spans can overlap and leave gaps, so it guesses; that spend is not in the `phases` rows. A follow-up differs: its borders are recorded and its spans never overlap, so each turn falls in at most one.
- **Stages say what the work was, follow-up rows say when:** A follow-up holds several kinds of work, so `lite review` is a stage of its own and each follow-up splits by stage. One `follow-up` stage would hide the lite-review and walkthrough parts.
- **Each moment and each main agent turn counts to one stage:** Times and costs add up. Verification and code review normally run together, so a stage also shows its elapsed time (its own time plus the time that the clock gave to another stage) and names the stages beside it. A stage with no main agent cost names the stage that holds it. Rejected: splitting main agent turns by what they did (it needs a signal per host platform, and one turn often serves both stages); one merged row (it hides which stage cost more and breaks the comparison with earlier runs); letting verification win (it moves the error to code review). `Earlier median` still compares whole stage costs, which the overlap shifts; comparing only agent costs was rejected, because the column would then mean different things in different rows.
- **A follow-up starts at the first message after the delivery:** A question and a direct commit before the request to finalise are work on the change, so its cost holds everything from the user's first message after the previous landing or drop. Unrelated talk in the conversation that did the run counts too, as the records cannot tell it apart, and the run already pays for it. Counting from the last message only was rejected: it charged that work to the delivery. The closing report before the first message stays with the delivery.
- **Time worked and no idle time:** A delivered run waits for nobody, so the pause until the user returns is in no time figure, and a change shows the time worked on it instead of the time from request to landing, which says nothing about effort.
- **Walkthrough turns come from recorded renders:** The walkthrough step has no fixed place in a run, so a time window misses story writing, and transcript text also matches mentions of a render and needs a reader per platform. Recording the render and the story write time needs only the time of each turn.
- **One driver row per agent in the JSON:** A row per agent and stage alone splits one costly agent into rows that each look small, so `costDrivers` keeps the agent with its stage groups; the digest prints rows per stage, to show where an agent spent.
- **Notes first, then findings by stake:** A retro note names a cause and a file to change, while an automatic finding names a symptom. Among automatic findings, an order by category puts seconds of lost time above most of a run's cost.
- **No host cost finding:** It fired in every run and repeated the cost tables, and Dispatch controls neither the host's brief nor its model.
- **Review names, not keys:** A review key leads the reader to no file, and its folder name can hold private text, so a review prints as its kind and number.

### Cache rebuilds

- **Computed at render:** The rule compares each call with the agent's previous one, which folded usage rows do not hold. Render reads the transcripts again each time, so it needs no storage.
- **Host and subagents only:** A delegate launch is one short CLI process, and most delegate platforms report no cache write. A record that cannot show a rebuild never reads 0.
- **Any reason counts:** Token counts do not show the cause.

### Roles from launch records

- **Recorded, never inferred:** Each producer of a native launch file stores its role and a hash, with diagnostics on or off, and render matches an agent's launch prompt to it. No role comes from the model or host agent type.
- **Hash, not path:** The hash is a SHA-256 prefix of the file's session-relative path, because a native prompt directory can hold an artifact slug.

### Retro notes

- **Rule is checked, not refused:** A note with a missing or wrong rule stays, because refusing it loses the note; the warning asks for the rule without repeating the value, which can hold private text.
- **Gate warns:** An unknown component or category is refused, because the component gate keeps private paths out of a report that users share. The refusal is a non-blocking warning, so the host that wrote the note repairs it ([retro rules](../../skills/dispatch/references/diagnostics.md)).
- **One note per grounding round:** It counts the facts that changed the work and the facts that the round missed. A falling `changed` count with a low `missed` count shows when a trial without that round is worth it; the counts alone prove nothing.
- **Recurrence lives in the maintainer triage skill:** Only a maintainer compares sessions, so shipped runs pay nothing, and raw `retro.json` does not change with the report schema.

### Refusal messages

- **Redaction allowlist:** With diagnostics enabled, a counted refusal stores a message only when it starts with a plain word (letters and hyphens, at most 24 characters, with optional dashes, quotes or punctuation around it). From the first other token to the end, the text becomes one `<redacted>`, so no word after an echoed path, key, id or credential survives. The result is at most 160 bytes, cut at a word boundary.
- **Applied twice:** The sanitizer applies the same rule on read, so a hand-edited capture cannot carry other text.
- **Rejected: a blocklist.** It needs token boundaries that refusal text does not give.
- **Where it shows:** Only the repeated-refusal finding quotes messages.

### Comparing runs after a cost change

- **Why:** A cost change is judged by the next runs against the runs before it, because total cost alone proves nothing: run sizes differ too much.
- **Measures, per run:** Cost by stage and accepted findings by round, from `diagnostics.json`, which needs diagnostics on at the run or at a later render. Refused calls (`ok: false`) and `help` lookups, from the host transcript, because `help` leaves no record. Late defects: changes after delivery that repair the delivered work.
- **Revert rule:** Fewer accepted findings or more late defects reverts the change responsible; a lower total cost alone does not prove the change.
- **`e60d498b` is kept** (2026-12-29, by the user): in five runs against the 11 before it, turns with only a `help` lookup fell from 5.2 to 2.2 per run, accepted findings stayed about level (8.5 and 8.0) and there were no late defects. The average cost ($21.15 before, $20.60 after) proves no saving, because single runs ranged from $11.65 to $39.32.

## Consequences

- Maintainers compare estimated dollar cost across phases, platforms, roles, models and efforts, and see each approximation or telemetry gap.
- An agent triages a shared report from `diagnostics.md` alone, and asks for `diagnostics.json` for more rows; each finding in it lists the reviews and attempts it cites.
- A re-render after the host deleted old transcripts loses host spend; a longer transcript retention keeps old sessions re-renderable.
- Roles on Codex, which encrypts the launch prompt, and of agents that a child orchestrator launched in its own session show `unknown`; the increment session's report has the latter.
- `diagnostics.json` has no run-time size cap.
- **Residual redaction risk:** A secret made only of letters and hyphens, at most 24 characters, passed as a key or option name, and the leading plain words of a relative path with spaces, can be stored in a refusal message.
- The shipped rate table needs periodic refresh.
- Limits of the cost report:
  - A cache-rebuild cost is an estimate from token counts and leaves out platform delegates.
  - The closing reply after the last toolkit call (about 0.05 to 0.15 USD per run) is outside the capture window, because the report exists before that turn.
  - A run whose host session id is not known, or whose host does not date user messages, starts at session init, so the turns before it are omitted.
  - OpenCode's session totals exceed its messages by about 0.005 USD per session; the cause is not proved.
  - Attempts that a server-side model fallback declined are not priced; none occurs in the local records.
  - DeepSeek charges double at peak hours (01:00–04:00 and 06:00–10:00 UTC, Monday to Friday, except Chinese public holidays); the report prices at the off-peak rate, so peak-hour spend reads low.
  - Fast mode, regional processing, and web search fees are not priced, so a run that uses them reads low.
  - Table-based pricing leaves a unit with nonzero `cacheWrite` tokens unpriced when it lacks the required `cacheWrite5m`/`cacheWrite1h` rates. Complete Copilot billing telemetry can price such a unit; when telemetry is incomplete, the shipped fallback has the same rate requirement.
  - A failed OpenCode launch can leave a step with no token record; only that step is absent from the total.
  - Claude CLI output gives an incomplete cache-lifetime split when the advisor ran, so a launch that falls back to it can show a range.
  - A transcript gives no effort for an advisor call, so its effort shows as not reported.
  - Stored captures are not rewritten, so Antigravity delegate usage captured while its thinking tokens counted apart from output can still bill them twice.
