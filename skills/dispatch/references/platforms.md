# Platforms

Use `doctor run` for integrity, config, level and writer models. Execution discovers binaries/modes and enforces sandbox support. Authenticate outside Dispatch.

Platform-specific controls and failure parsing live in [Claude](../scripts/platforms/claude.ts), [Antigravity](../scripts/platforms/agy.ts), [Copilot](../scripts/platforms/copilot.ts), [OpenCode](../scripts/platforms/opencode.ts) and [Codex](../scripts/platforms/codex.ts).

## Native slots

A review or `delegate run` voice whose platform equals the session host runs as a native subagent instead of a platform delegate. The first call launches no CLI for these slots and returns one descriptor per slot with `slot` (logical target), `state: "native"`, `platform`, `promptPath`, `replyPath`, `attempt` (`<physical slot>#<nonce>`), `cwd`, `launchAs` and, when configured, `model` and `effort`. A new generation mints a new nonce and `replyPath`, so a late write from an unconfirmed stopped attempt cannot pass as another attempt's reply.

Launch every native slot and retain its handle first; then rerun the same call at once when the result carries `cliWave: "pending"`: that rerun starts the CLI wave while native voices run, and the same call settles each valid native reply already on disk, so a round whose replies all landed finishes there. Otherwise wait on the retained handles and launch only descriptors with no retained handle. Rerun the consume call only after every retained handle finished or was reported. Stop a timed-out handle (30-minute wait) before reporting it. When the stop cannot be confirmed, record that in a `note`: the handle may still write after the checkout comparison, so the comparison may be stale. Separately, record a late write that lands after the comparison in a `note`. Report a launch failure through the toolkit as `--native-failed '<attempt>=<reason>'`; an explicit report wins over any file at `replyPath`, which is kept as `.invalid-<n>`.

- For `native-pending`, read the result's slot descriptors. Launch each configured native slot on any agent with an instruction to read and execute its `promptPath`, work in `cwd` for reads and read-only Git commands (a native voice runs read-only Git commands only), and follow the prompt's [native reply channel](../scripts/toolkit/fanout.ts), using its `launchAs` line and permitted attachments; do not read or paste the prompt body. When answering a native voice yourself, read its prompt. When a same-platform voice returns `BLOCKED: <reason>` inline without writing `replyPath`, report it through the toolkit as `--native-failed '<attempt>=BLOCKED: <reason>'` with the prefix retained; the voice takes its reserve or saves `failed`. If a complete reply arrives inline without a file, save it to `replyPath`, whether the host required it or the agent returned it unasked.
- Rerun the consume call, which serves replies not yet on disk, only after the complete reply is in `replyPath`. Retain handles under [await and continue](templates/dispatch-rules.md#await-and-continue). Native subagents may run host read tools that create or update only the tool's own cache or index, such as a code index, unless a stricter host rule forbids it; otherwise each keeps its [routing](../SKILL.md#routing) write boundary and [the Git-write boundary](templates/quality-bar.md#shared).

## Shared platform controls

- Platform delegates use platform controls, credential stripping, sensitive-file guards, output bounds and timeouts. These controls do not cover native voices, which run under the host platform's own agent controls with only the prompt's write-boundary rule. The sensitive-file guard denies the listed credential files and directories everywhere. The guard also denies the whole basename words `token`, `secret`, and `secrets` without regard to case. Any character other than an ASCII letter or digit separates words. Only these word patterns exempt a session artifact when both its path and resolved path are inside the active session directory. The exemption excludes `.state/worktrees/` checkouts and resolved checkout directories. Supported sandboxes default on. An unsupported sandbox fails the slot; configured sandbox false is an explicit opt-out.
- Platform delegates run headless with read and write access and no approval prompt; `sandbox` is their optional OS containment. Codex `true` limits writes to the workspace; Claude, Copilot and OpenCode `true` run inside an OS sandbox that allows working-directory writes; Antigravity has no sandbox mode. Under `bypassDisabled`, Copilot ignores `--allow-all-tools` and its LLM approval judge decides each shell command.
- Work briefs set the limits: the review prompt and the `delegate run` analysis prompt each say to edit no files and launch no subagents; the inspection prompt keeps its work-based line. For OpenCode resolution details see [runtime](../scripts/platforms/opencode-runtime.ts).

Configured model and mode combinations cascade on failure, including `refusal` and `blocked`; exhausted voices use reserves as available, then save `failed`. MUST rejection requests retain the original logical source slot through each fallback. The physical responder and explicit reply remain in the result; only assigned requests can establish confirmation. See [rejection confirmation](review-rules.md#rejections-and-confirmation). Preserve actual failure and coverage evidence.

Streaming platform delegates with step events (OpenCode) stop after 60 s of silence between steps or 180 s inside a step; other streaming platforms stop after 120 s. Claude and Antigravity are never idle-stopped. A rerun of `review run` resumes an unfinished CLI slot in its saved session. Claude presets need Claude Code CLI 2.1.323 or later; Copilot presets need GitHub Copilot CLI 1.0.106 or later.

## Quota

Quota cooldown applies to the exact platform, model alias/default and launch mode for one hour from its recorded failure bucket. Effort changes share the key; other models/modes remain eligible. Use `session quota-reprobe` for one key under [session commands](toolkit.md#session-commands). Reprobe affects future selection; retain already-issued work and available results.

## OpenCode private launches

Dispatch launches every OpenCode run and settings inspection with `--standalone`, so each starts a private server; settings present only in an already-running managed service are not inherited. Environment filtering still applies. A binary that rejects `--standalone` returns an actionable configuration failure; upgrade to a supported v2 binary. Dispatch never falls back to the shared service. Inline `OPENCODE_CONFIG_CONTENT` is refused because Dispatch cannot verify the effective config. Dispatch never edits global OpenCode settings or stops the shared service.

Teardown is bounded. If required exit evidence or the Windows `taskkill` result is not confirmed, Dispatch reports a lifecycle failure; retain the worktree and inspect the reported blocker before cleanup. Surviving descendants can still lock a worktree: use [partial cleanup recovery](worktree-cleanup.md) to retain and report blocked paths; do not kill shared or unrelated services.

## Child orchestrators

Launch a child orchestrator for each ready design increment on every host. Render the brief with [`brief orchestrator`](toolkit.md#brief-orchestrator); a failed action means no brief and no launch. The brief carries child-orchestrator dispatch rules, host and OS sections. A child that cannot launch agents returns `blocked`, and the parent runs that increment in its session.

Each host file owns how the child gets the parent's model and effort: by inheritance (Claude Code), or by explicit settings (the other hosts; Antigravity maps only `Model`). The host brief (`<session>/.state/briefs/host.md`, written by `session init` and `session reactivate`) carries that rule. If the host cannot apply the settings or reports a mismatch, report the existing launch blocker with evidence.
