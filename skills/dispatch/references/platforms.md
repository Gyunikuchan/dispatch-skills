# Platforms

Authenticate outside Dispatch. Platform-specific controls and failure parsing live in [Claude](../scripts/platforms/claude.ts), [Antigravity](../scripts/platforms/agy.ts), [Copilot](../scripts/platforms/copilot.ts), [OpenCode](../scripts/platforms/opencode.ts) and [Codex](../scripts/platforms/codex.ts).

## Native slots

A review or `delegate run` voice whose platform equals the session host runs as a native subagent instead of a platform delegate. The first call launches no CLI for these slots and returns one descriptor per slot with `slot` (logical target), `state: "native"`, `platform`, `promptPath`, `replyPath`, `attempt` (`<physical slot>#<nonce>`), `cwd`, `launchAs` and, when configured, `model` and `effort`. A new generation mints a new nonce and `replyPath`, so a late write from an unconfirmed stopped attempt cannot pass as another attempt's reply.

On `native-pending`:

1. Launch each configured native slot that has no retained handle, on any agent, and retain its handle under [await and continue](templates/dispatch-rules.md#await-and-continue). Tell the agent to read and execute its `promptPath`, work in `cwd` for reads with read-only Git commands, and follow the prompt's `Native reply` section with its `launchAs` line and permitted attachments. Pass the prompt by path; read it yourself only when you answer a native voice yourself.
2. When the result carries `cliWave: "pending"`, the rerun of the same call starts the CLI wave while native voices run and settles each valid native reply already on disk, so a round whose replies all landed finishes there. Where a launch returns at once, launch every native slot, then rerun at once. Where a launch blocks until the agent ends, start the rerun in the background first, because the CLI wave would otherwise wait for every native voice.
3. Wait on the retained handles. Stop a handle that passes the 30-minute wait before reporting it. The handle may still write after the checkout comparison, so record in a `note` each stop that cannot be confirmed and each late write that lands after the comparison.
4. Save a complete reply that arrives inline to `replyPath`, whether the host required it or the agent returned it unasked. Report a launch failure as `--native-failed '<attempt>=<reason>'`; an explicit report wins over any file at `replyPath`, which is kept as `.invalid-<n>`. A same-platform voice that returns `BLOCKED: <reason>` inline without writing `replyPath` is reported as `--native-failed '<attempt>=BLOCKED: <reason>'` with the prefix retained; the voice then takes its reserve or saves `failed`.
5. Rerun the consume call, which serves replies not yet on disk, only after every retained handle finished or was reported and each complete reply is in `replyPath`.

Native subagents may run host read tools that create or update only the tool's own cache or index, such as a code index, unless a stricter host rule forbids it; otherwise each keeps its [routing](../SKILL.md#routing) write boundary and [the Git-write boundary](quality-bar.md#shared).

## Shared platform controls

- Platform delegates use platform controls, credential stripping, sensitive-file guards, output bounds and timeouts. These controls do not cover native voices, which run under the host platform's own agent controls with only the prompt's write-boundary rule. The sensitive-file guard denies the listed credential files and directories everywhere. The guard also denies the whole basename words `token`, `secret` and `secrets` without regard to case; any character other than an ASCII letter or digit separates words. Only these word patterns exempt source-code files (e.g., `src/auth/token.ts`), so that reviewers can read auth code; shell, SQL, config and data files stay denied, because they often hold literal credentials. They also exempt a session artifact, but only when both its path and resolved path are inside the active session directory; the exemption excludes `.state/worktrees/` checkouts and resolved checkout directories.
- Platform delegates run headless with read and write access and no approval prompt; `sandbox` is their optional OS containment. Codex `true` limits writes to the workspace; Claude, Copilot and OpenCode `true` run inside an OS sandbox that allows working-directory writes; Antigravity has no sandbox mode. Supported sandboxes default on; an unsupported sandbox fails the slot, and configured sandbox false is an explicit opt-out. Under `bypassDisabled`, Copilot ignores `--allow-all-tools` and its LLM approval judge decides each shell command.
- Work briefs set the limits: the review, confirmation and `delegate run` analysis prompts each tell the agent to work read-only, output only its reply and launch no subagents; the inspection prompt keeps its work-based line. For OpenCode resolution details see [runtime](../scripts/platforms/opencode-runtime.ts).

Configured model and mode combinations cascade on failure, including `refusal` and `blocked`. The next model in the same array resumes the failed model's session when one exists, else starts fresh; a resumed launch that throws before it returns fails as `launch-error` and hands the session on the same way, except at the last model. A mode change or a reserve always starts fresh. Exhausted voices use reserves as available, then save `failed`. MUST rejection requests retain the original logical source slot through each fallback. The physical responder and explicit reply remain in the result; only assigned requests can establish confirmation. See [rejection confirmation](review-rules.md#rejections-and-confirmation). Preserve actual failure and coverage evidence, and tell the user about each `fallbacks` model that needs a config or sign-in fix, because it fails again every round until they act.

Streaming platform delegates with step events (OpenCode) stop after 60 s of silence between steps or 180 s inside a step; other streaming platforms stop after 120 s. Claude and Antigravity are never idle-stopped. A rerun of `review run` resumes an unfinished CLI slot in its saved session. Claude presets need Claude Code CLI 2.1.323 or later; Copilot presets need GitHub Copilot CLI 1.0.106 or later.

## Quota

Quota cooldown applies to the exact platform, model alias/default and launch mode for one hour from its recorded failure bucket. Effort changes share the key; other models/modes remain eligible. Use `session quota-reprobe` for one key. Reprobe affects future selection; retain already-issued work and available results.

## OpenCode private launches

Dispatch launches every OpenCode run and settings inspection with `--standalone`, so each starts a private server; settings present only in an already-running managed service are not inherited. Environment filtering still applies. A binary that rejects `--standalone` returns an actionable configuration failure; upgrade to a supported v2 binary. Dispatch never falls back to the shared service, edits global OpenCode settings or stops the shared service. Inline `OPENCODE_CONFIG_CONTENT` is refused because Dispatch cannot verify the effective config.

Teardown is bounded. If required exit evidence or the Windows `taskkill` result is not confirmed, Dispatch reports a lifecycle failure; retain the worktree and inspect the reported blocker before cleanup. Surviving descendants can still lock a worktree: use [partial cleanup recovery](worktree-cleanup.md) to retain and report blocked paths; do not kill shared or unrelated services.

## Child orchestrators

Launch a child orchestrator for each ready design increment on every host. Render the child orchestrator brief with `session seed-increment --brief`; a `briefRefusal` means no brief and no launch. The child follows that brief; the design loop owns the parent side.

Its model and effort follow the [launch rules](templates/dispatch-rules.md#launch); a host file owns each exception, such as a host that maps only `Model`. The host brief (`<session>/.state/briefs/host.md`, written by `session init` and `session reactivate`) carries both. Treat a mismatch that the host reports as a launch blocker.
