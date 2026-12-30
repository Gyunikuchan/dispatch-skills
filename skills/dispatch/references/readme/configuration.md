# Configure Dispatch

Dispatch reads its configuration from the folder containing the skill. The sample explains each setting in its comments and shows the common variations, but it is not a default configuration.

## Set up a configuration

Copy `config.sample.jsonc` to `config.local.jsonc` or `config.jsonc`, then remove platforms you do not use and replace the example model names with identifiers accepted by their CLIs.

If both files exist, `config.local.jsonc` is used on its own; settings are not merged. Keep machine-specific settings in the local file.

| Setting | Needed for | What it controls |
| --- | --- | --- |
| `diagnostics` | Optional | Cost and friction report (`diagnostics.md`, `diagnostics.json`) for the Dispatch maintainer's agent |
| `write-concurrency` | Optional | Maximum number of active task writers and verifiers that a verifier lead runs at once; defaults to `5` |
| `reasoning` | `delegate run` and reviews | Reasoning tier: platform targets and their model choices per level |
| `coding` | Required for your host platform | Coding tier: native writer models per level; the default for plan tasks |
| `utility` | Required for your host platform | Utility tier: one native model for explorers, utility workers and plan tasks that declare `- Tier: utility`, with `context-limit` (tokens); ignores the level. A launch on the utility tier is refused without this entry |
| `phases` | Optional | Review target counts, rounds, platform filters, reviewer order and early wrap-up of slow reviewers |
| `pricing` | Optional | Model rates that replace or extend the shipped rates behind the cost estimates on the walkthrough page and in `diagnostics.md` |

The `write-concurrency` value must be a positive safe integer; omission defaults to `5`.

For example, a host agent running on Codex needs one native utility model and one native writer; one reasoning target enables reviews and `delegate run`:

```jsonc
{
  "reasoning": {
    "codex": {
      "targets": [{ "low": { "model": "your-reasoning-model" } }],
    },
  },
  "coding": {
    "codex": {
      "low": { "model": "your-coding-model" },
    },
  },
  "utility": {
    "codex": { "model": "your-utility-model", "effort": "medium", "context-limit": 300000 },
  },
}
```

Replace the platform and model names with choices available in your environment. Start small and add more when you need additional perspectives:

- **`reasoning`:** Prioritize strong reasoning/review models (and diverse families across platforms) at `medium`+; use faster, cheaper models at `low`.
- **`coding`:** Pick reliable coding models; scale from fast/mid-tier (`low`–`medium`) to your strongest coding model (`high`–`max`).
- **`utility`:** Pick a fast, cheap model with at least `medium` effort so exploration and routine tasks stay thorough.

Start at `medium` effort and raise it only when better results justify the cost: above `medium`, cost can rise several times for a small gain. Compare models by cost per finished task, not token price, because a model with a higher price can use fewer tokens ([Uber's coding-agent benchmark](https://www.uber.com/us/en/blog/uber-swe-benchmark/) measured both effects).

## Understand levels and pins

Levels are routing presets: `low`, `medium`, `high`, `xhigh`, and `max`. The level determines which configured model choices and review policy apply. If a target has no exact match, Dispatch uses its nearest configured lower level; when none exists, it uses the lowest configured higher level. Missing fields are not copied between level entries.

- `low` fits localized, routine, reversible work such as copy, documentation, isolated presentation changes, or pure tests when no runtime or domain invariant changes. Prompts, skills and other agent-read instructions are runtime behaviour, not documentation.
- `medium` is the normal level for bounded behavior in one feature or subsystem, such as validation, forms, flags, contained refactors, or backward-compatible integration. Use it when uncertainty is meaningful but failures remain observable and recoverable.
- `high` requires a credible consequential risk: financial or data-integrity errors, persisted-format or journal-replay invariants, security or write authority, an incompatible external contract that could materially harm callers, or cross-boundary failures that are difficult to recover. A large diff, changed external contract, finance repository, or state-machine file alone does not require high; a small rate-precision change can, while a broad reversible accessibility change may not.

- **Explicit vs. proposed level:** An explicit level stays in force. Otherwise, Dispatch proposes a level with a reason after it authors and lints a plan or design, then records it before the first review. That review uses the recorded level; you confirm the proposal with artifact approval, which comes for a plan while its review runs and for a design after its review.
- **Design runs & raises:** For a design, record the level before design review and carry it to its increment plans. Review or implementation may raise the level up to `high` and record the change when they find more complexity; the level never decreases mid-run.
- **Opt-in & defaults:** `xhigh` and `max` require your explicit choice. `delegate run` and standalone `review` resolve the level from the invocation, then the session ledger, then `medium`. A level selects your configured routing preset; it does not guarantee a fixed number of models or review rounds.

Pins affect one invocation:

| Pin            | Effect                                    |
| -------------- | ----------------------------------------- |
| `(claude,agy)` | Use eligible targets from those platforms |
| `(3)`          | Select three eligible targets             |
| `(all)`        | Select every eligible configured target   |

Each entry in a platform's `targets` list is a separate voice. A model array inside one target is a fallback list for that voice, not extra reviewers. When a model fails, the next one in the array continues the same session when one exists, so its work is kept, and starts fresh otherwise (a mode change or a reserve always starts fresh), while the other voices keep running. Every round starts at the first model of the array, also a [confirmation of rejected must-fix findings](review.md#faster-rounds), which continues the earlier session and passes it on until the model that answered before; no later model takes it over. A model in its [quota cooldown](#what-platform-delegates-cannot-do) is skipped. A reserve on your host platform starts only after the running platform delegates finish, so give a model that may disappear, such as a free one, a fallback in its array. The `fallbacks` field of a review or platform delegate result names each model that failed, the reason and what took over.

## Set review breadth

The optional `phases` setting controls how many independent targets review a change and how many review rounds they take. The `plan-review` policy is used for both design and plan reviews; `code-review` controls code reviews. Without a policy, standalone reviews use one target and one round. `rounds` is the round cap: the most rounds that your host chooses by itself. Smaller fixes get a lite review by default; your host may run a round below the cap instead, and tells you why. A must-fix finding requires rounds past the cap, and you can [ask for one](review.md#what-happens) at any time.

The plan approval gate follows the same policy: a level whose `plan-review` targets entry is `0` skips it; every other level, including `low` without an entry, needs it. A zero never cascades to higher levels, so a sparse `{ "low": 0 }` leaves the rest at the default. Code review skips only a level with zero `rounds` or `targets`. The sample skips it at `low` with `"phases": { "plan-review": { "targets": { "low": 0 } } }`.

Start with the sample's defaults. Increase breadth or rounds when the work needs more scrutiny, and keep review settings proportional to the change.

### Choose the reviewer order

`order`, in `plan-review` or `code-review`, sets how the eligible targets line up before the target count cuts the list: the first ones review and the rest are reserves, in the same order. One value covers every level of the phase.

```jsonc
{
  "phases": {
    "code-review": { "targets": { "low": 2 }, "rounds": { "low": 2 }, "order": "diversity-broad" },
  },
}
```

For a Claude Code host and a `reasoning` table that lists `claude` (target C1), then `opencode` (O1, O2, O3), then `codex` (X1):

| `order` | Meaning | Result |
| --- | --- | --- |
| `config-order` (default) | Platforms and their targets as written | C1, O1, O2, O3, X1 |
| `diversity-deep` | Host platform last; all targets of one platform before the next | O1, O2, O3, X1, C1 |
| `diversity-broad` | Host platform last in the platform sequence; the first target of every platform, then the second, and so on | O1, X1, C1, O2, O3 |

With two targets, `diversity-broad` picks O1 and X1, and C1 is the first reserve. Count and `all` pins follow `order`; a platform pin keeps its own order. A later round goes to all configured reviewers after an accepted must-fix finding, after an accepted `SHOULD` finding below the cap, past the cap when nothing requires it, and when the target did not change; else to the first reviewer, so `order` also decides who reviews those fixes. A round that only [confirms rejected must-fix findings](review.md#faster-rounds) asks the reviewers who raised them. `delegate run` ignores `order`; without a platform pin, it asks a platform other than the host first.

### Tune early wrap-up

A review round need not wait for one slow platform delegate: Dispatch can stop it early and resume its session with a request to answer from the work done so far, for at most 5 more minutes. No voice is dropped. Only platform delegates are asked to wrap up; native subagent reviewers are not.

By default, one rule applies at every level. No platform delegate is stopped before `floorMs` (15 minutes) after its launch. The early stop arms once 75% of all the round's voices, native ones included, have settled and at least one of them succeeded. A voice still running is then stopped a grace after that moment: `peerGraceFactor` times the median duration of the platform delegates that succeeded in the same call, but at least `peerGraceMinMs`, and never before `floorMs`. A round of three or fewer voices therefore has no early stop.

| `floorMs` | `softCapMs` | `peerGraceFactor` | `peerGraceMinMs` |
| --- | --- | --- | --- |
| 900000 | none | 1.5 | 120000 |

An optional soft cap (`softCapMs`) also stops a platform delegate that long after its launch, however many voices have settled. The earlier stop wins. Without an early stop, the platform delegate is asked to wrap up at 25 minutes.

Set `wrapUp` in `plan-review` (design and plan reviews) or `code-review` to change it. Your levels overlay this default, and missing levels then resolve like other [level settings](#understand-levels-and-pins), so `xhigh` and `max` follow `high` unless they have their own entry. An entry replaces the level's defaults: it needs `floorMs`, takes an optional `softCapMs` (not below `floorMs`), and the two grace fields default as shown. Use `false` for one level, or for the whole `wrapUp` key, to turn off the early stop only: a platform delegate is still asked to wrap up at 25 minutes.

```jsonc
{
  "phases": {
    "code-review": {
      "wrapUp": {
        "medium": { "floorMs": 360000, "softCapMs": 900000 },
        "low": false,
      },
    },
    "plan-review": { "wrapUp": false },
  },
}
```

Early wrap-up applies only to a fresh launch of a platform delegate in a review round, never to a resumed session. It does not apply to native subagent reviewers or `delegate run`, and a platform delegate whose session cannot be named at that time (a fresh Antigravity launch) keeps running to its 30-minute deadline.

## Check your setup

From the Dispatch skill folder, run:

```bash
node scripts/dispatch.ts session init --objective "Check Dispatch setup" --host <platform>
```

One `session init` call prints the session `path`, the `hostRules` (your host's launch, continuation, reply and write-boundary rules, plus its OS rules), the `instructions` (start with grounding, reusing earlier grounding that still holds, then follow `hostRules`; `<session>/.state/briefs/host.md` keeps a copy for recovery after compaction) and an embedded `doctor` report. Your host agent makes the same call at the start of every run and reads its `utility`, `coding` and `reasoning` entries from that report.

| `doctor` field | What it shows |
| --- | --- |
| `ok`, `reason` | Whether the setup is usable; `reason` names the highest-ranked problem when `ok` is false |
| `integrity`, `ledger` | Skill file integrity and whether the session ledger reads cleanly |
| `config` | Active configuration path, `problems` and `warnings` |
| `level` | Session level (`medium` until a level is recorded) |
| `coding` | Host coding-tier launch at the session level (a level change returns the new launch as its hint; `doctor run` adds `codingByLevel`, every level) |
| `utility` | Host `utility` entry with `contextLimit`, `readingBudget` and `launchAs` |
| `reasoning` | Each pinnable reasoning platform: configured levels, target count and sandbox |

When `doctor.ok` is false, the session path is still valid; fix the named `reason` with [Run a configuration check](troubleshooting.md#run-a-configuration-check), then rerun `session init`. Run `doctor run --session <returned-session-path>` with `--level <level>` to check coding models at one level, or with `--probe` to check platforms live. A tool action replies with JSON that holds `ok` and the result as `value`; a large result goes to a file, and the reply holds `summary` and `path` instead. Exit code zero does not mean `ok`, so read `ok`.

If doctor blocks with `config-invalid`, check that `coding` and `utility` include the host platform. A platform delegate is not a substitute for a native writer. A review or `delegate run` voice on the host platform always runs as a native subagent; a native failure takes a reserve, then `failed`.

### Check platforms live

Add `--probe` to the doctor command to check CLI launch and supported runtime capabilities for configured `reasoning` platforms, including the host when configured. OpenCode checks standalone configuration, agent discovery, and bubblewrap on Linux when available. Authentication for Claude, Codex, Copilot, and Antigravity is `unprobeable`. Dispatch keeps probe subprocess output in memory. Platform CLIs can still write their own caches.

Whenever `probeSummary.failed` is above 0, read each failed platform's `failureCategory` and `remediation` in the reply's `value`, or in the file at `path` for a large result, whatever the `reason`: a higher-ranked problem can hide `probe-failed`.

| Failure category | Action |
| --- | --- |
| `not-found` | Install the platform CLI and make its launcher discoverable. |
| `timeout` | Check whether the CLI starts promptly, then retry the probe. |
| `unsupported-version` | Upgrade OpenCode to a release with standalone mode. |
| `sandbox-unavailable` | Check bubblewrap and OpenCode state directories. |
| `sandbox-unsupported` | Set `sandbox: false` for this platform to opt out of OS isolation, or use a platform that supports its sandbox. |
| `config-error` | Check the platform configuration and available agents. |
| `probe-error` | Check that the installed platform CLI starts successfully. |

## Sandboxing and platform details

Platform delegates run headless with read and write access and no approval prompt. `sandbox` (default `true`) is their optional OS containment where a platform supports one. Review and analysis briefs tell the platform delegate to work read-only, output only its reply and launch no subagents; a research brief forbids file writes, and a map brief allows only its assigned map. The work, not the platform, sets that limit. Dispatch requests OS sandboxing by default where a platform and execution mode support it. An unpinned roster drops only a non-host platform whose sandbox cannot run on the host, and Doctor lists it in `sandboxRemoved`. If a run reports `sandbox-unsupported`, use the diagnostic to identify the affected platform and mode, or set `sandbox:false` for that platform.

| Platform | `sandbox: true` | `sandbox: false` |
| --- | --- | --- |
| Claude | Writes inside the OS sandbox (working directory, temp; network allowlist); WebFetch and WebSearch off. Native Windows stays `sandbox-unsupported`. | Unrestricted writes, shell, web fetch and search; no OS containment (all OSes). |
| Codex | `workspace-write`: workspace writes, no network. | `danger-full-access`: unrestricted. |
| Copilot | Writes inside the sandbox. | Unrestricted writes and shell, no OS containment. |
| OpenCode | Writes inside bubblewrap with the working directory writable; the network is shared with the host. | Unrestricted writes and shell, no OS containment. |
| Antigravity | No sandbox mode: writes with no OS containment either way. | Same. |

With `sandbox: false`, Claude, Copilot and OpenCode platform delegates have no OS containment, and Antigravity has none with either setting. Platform delegates can edit their checkout, so review the diff after any `delegate run` that was allowed to write. Claude platform delegates need Claude Code 2.1.259 or later, the Claude model presets 2.1.354 or later, and the Copilot presets GitHub Copilot CLI 1.0.106 or later. Under an organization's `bypassDisabled` policy, Copilot ignores `--allow-all-tools` and its own approval judge decides each shell command. If Claude Code's own sandbox blocks platform CLIs, `review run` and `delegate run` refuse with `host-sandboxed`; recovery steps are in the host file, for example [Claude Code](../hosts/claude.md#sandbox-recovery).

For Node.js requirements and supported platform CLIs, see the [repository README](../../../../README.md).

### What platform delegates cannot do

- **Read credential files:** `.env` files, keys, credential stores and their folders are denied, as are file names with the word `token`, `secret` or `secrets`. Source code files are exempt from that word rule, and so are session artifacts outside the session's worktrees. Native subagents run under your host's controls, so only their prompt tells them this.
- **Stay silent:** OpenCode is stopped after 60 s without output between steps or 180 s inside a step, other streaming platforms after 120 s; Claude and Antigravity are never stopped for silence. A rerun of the review resumes the unfinished session.
- **Run past a quota:** a quota failure cools that platform, model and launch mode down for one hour; ask your host agent to run `session quota-reprobe` to try it again sooner.
- **Use your OpenCode service:** each OpenCode run starts a private server (`--standalone`), so settings that only a running managed service holds are not inherited. Inline `OPENCODE_CONFIG_CONTENT` is refused, and a binary without `--standalone` needs an upgrade to a supported v2 release. Dispatch never edits your global OpenCode settings or stops the shared service.

## Optional settings

Use the strongest available model for the orchestrator, because cheap explorers and writers depend on a strong lead.

- **`utility`:** Define one `{ model, effort?, "context-limit": <tokens> }` entry for your host platform, plus any other platform you run Dispatch from (level-independent; `context-limit` is a required positive integer of total context tokens, e.g. `150000` for `claude`, `250000` to `300000` for others). Doctor shows it as a reading budget of `1 KB per 1,000 tokens` (`150000` reads as `150 KB`), and explorer briefs as a split threshold: an explorer looks for a split only above it, so a higher value means fewer splits. Some models charge more for a prompt above a size: Claude Haiku 5.5 costs five times more above 100,000 tokens, and a prompt also holds the agent's instructions and tools. A lower limit trades that cost for more explorers, which can miss a link between files that no single one reads. Without a valid entry for the host platform, Doctor reports a missing-entry blocker. Independent topics can run in parallel, and retained agents can be continued for immediate follow-ups ([routing](../../SKILL.md#routing)).

- `"write-concurrency"` bounds active task writers and verifiers that a verifier lead runs at once. Lower it below `5` when your host platform cannot run that many native subagents at once. It is an admission limit, not a capacity check.
- Set `"diagnostics": true` to write a local `diagnostics.md` and `diagnostics.json` at report completion or a verb's final handoff; nothing is uploaded automatically. With diagnostics on, every verb receives retro instructions at session start; with diagnostics off, none load. The walkthrough page shows cost and time either way, from records that every session keeps in its folder. See [Optional session diagnostics](concepts.md#optional-session-diagnostics) for what the report covers and how to share it, and [price overrides](#override-rates-for-cost-estimates) for cost estimates.

## Override rates for cost estimates

The walkthrough page and diagnostics estimate costs locally, without network access. For Copilot, Dispatch tries the `config.jsonc` override first. If it cannot price the counters, Dispatch tries complete `copilotUsage` billing data at $0.01 per AIU, then the shipped table `references/pricing.json`. Other platforms use the shipped table with overrides. These estimates do not show account charges.

```jsonc
{
  "pricing": {
    "lmstudio/qwen3.8-27b-ridge": { "rates": { "input": 0.1, "output": 0.2 } },
    "lmstudio/*": {
      "rates": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite5m": 0,
        "cacheWrite1h": 0,
      },
    },
    "my-model": {
      "rates": { "input": 0.5, "output": 2, "cacheRead": 0.05 },
      "tiers": [
        {
          "abovePromptTokens": 100000,
          "rates": { "input": 1, "output": 4, "cacheRead": 0.1 },
        },
      ],
      "periods": [
        {
          "from": "2026-12-01",
          "rates": { "input": 1, "output": 4, "cacheRead": 0.1 },
        },
      ],
    },
  },
}
```

- **Key:** an exact `route/model`, a `route/*` wildcard, or a generic model id without the route prefix or version suffix. Keys match without regard to case. An override replaces the shipped key of the same name.
- **`rates`:** USD per 1M tokens. `input` and `output` are required; `cacheRead`, `cacheWrite5m` and `cacheWrite1h` are optional. Each value is a number of 0 or more. List every counter rate that the model's route reports: a table entry cannot price a nonzero counter without a rate. A cache write that the source does not split by lifetime needs both `cacheWrite5m` and `cacheWrite1h`. Reasoning that a source reports apart from output (OpenCode) always bills at the output rate.
- **`tiers`:** optional. Each tier holds `abovePromptTokens` (a positive integer, ascending across tiers) and `rates` with the same keys as the base `rates`. A request whose prompt (uncached input, cache read and cache write) is above the threshold takes that tier's rates for all its tokens.
- **`periods`:** optional array of dated rate changes (`from`: `YYYY-MM-DD` UTC, ascending and unique; `rates` and optional `tiers` with the same shape as the base entry). Base `rates` and `tiers` apply before the first `from`; the latest period with `from` on or before the run's UTC start date applies (and a period without `tiers` has no tiers).

Dispatch matches each model id in this order:

1. For a qualified id, look up the exact `route/model`, including any reported suffix.
2. If the qualified id has no exact entry, look up `route/*`.
3. For a generic lookup, strip the route if present and remove any version suffix (`[1m]`, `@<date>`, `-v<n>:<n>` or `-YYYYMMDD`). Take the longest generic key that ends the id at its start or after `.`, `/` or `:`.

Usage sources that supply a bare model id use the generic lookup. OpenCode session data can supply the model provider and model together. The report labels configured model fallbacks separately from reported models.

An id with no table match is unpriced unless Copilot billing data can price it. For example, `bedrock.claude-opus-5-5`, `us.anthropic.claude-opus-5-5-v1:0` and `claude-opus-5-5@20261001` use the `claude-opus-5-5` rate, and `lmstudio/qwen3.8-27b-ridge` uses its exact entry above. Other qualified `lmstudio` models use `lmstudio/*`. Add a qualified entry when the observed route has partner-specific rates.

Dispatch ignores a malformed entry (unknown key, missing `input` or `output`, negative or non-numeric rate, tiers out of order or with different keys, or invalid/non-ascending `periods`). `doctor run` lists each one in `config.warnings`; the configuration stays valid and no launch is blocked. For cost estimates, ranges and cost reasons, see the [diagnostics report format](../diagnostics-format.md#cost).

## Platform-specific settings

<details>
<summary>Advanced platform settings</summary>

- `nativeSubagentsOnly: true` skips a platform CLI and uses that platform's native subagents when it matches the session's host. On other platforms, those targets are skipped. Each of its level entries needs `effort`, because a native launch has no CLI default. In a round that also has CLI reviewers, the host starts these native subagents first and the rerun then starts the CLI reviewers, so both run at the same time.
- OpenCode reads its selected native configuration, including `OPENCODE_CONFIG_DIR`; Dispatch does not copy inline settings into another platform's configuration.
- Doctor reports configured writer models without launching writers; it does not establish native capacity.

</details>
