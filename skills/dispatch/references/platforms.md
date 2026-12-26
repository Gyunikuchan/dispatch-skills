# Platforms

Authenticate outside Dispatch.

## Native slots

A review or `delegate run` voice whose platform equals the session host runs as a native subagent instead of a platform delegate. The first call launches no CLI for these slots and returns one descriptor per slot with `slot` (logical target), `state: "native"`, `platform`, `promptPath`, `replyPath`, `attempt` (`<physical slot>#<nonce>`), `cwd`, `launchAs` and, when configured, `model` and `effort`.

On `native-pending`:

1. Launch each configured native slot that has no retained handle, on any agent, and retain its handle under [await and continue](templates/dispatch-rules.md#await-and-continue). Set the launch controls from `launchAs`, which enters neither the prompt nor the reply. Tell the agent to read and execute its `promptPath`, work in `cwd` for reads with read-only Git commands, and follow the prompt's `Native reply` section with its permitted attachments. Pass the prompt by path; read it yourself only when you answer a native voice yourself.
2. When the result carries `cliWave: "pending"`, the rerun of the same call starts the CLI wave while native voices run and settles each valid native reply already on disk, so a round whose replies all landed finishes there. Where a launch returns at once, launch every native slot, then rerun at once. Where a launch blocks until the agent ends, start the rerun in the background first, because the CLI wave would otherwise wait for every native voice.
3. Wait on the retained handles. Stop a handle that passes the 30-minute wait before reporting it. The handle may still write after the checkout comparison, so record in a `note` each stop that cannot be confirmed and each late write that lands after the comparison.
4. Save a complete reply that arrives inline to `replyPath`, whether the host required it or the agent returned it unasked. Fabricate no reply or capture, because a review counts only what a voice answered: report a launch failure as `--native-failed '<attempt>=<reason>'`, which wins over any file at `replyPath`. A same-platform voice that returns `BLOCKED: <reason>` inline without writing `replyPath` is reported as `--native-failed '<attempt>=BLOCKED: <reason>'` with the prefix retained; the voice then takes its reserve or saves `failed`.
5. An unreadable reply loses the whole review, so first test by command that each review reply ends with JSON that parses, bare or fenced, on its own line; text on the lines before it is fine. Open only one that fails: repair its syntax and no finding, or, if content is missing, ask its voice for the whole reply inline. Then rerun the consume call, which serves replies not yet on disk, only after every retained handle finished or was reported and each complete reply is in `replyPath`.

Native subagents may run host read tools that create or update only the tool's own cache or index, such as a code index, unless a stricter host rule forbids it; otherwise each keeps its [routing](../SKILL.md#routing) write boundary and [the Git-write boundary](quality-bar.md#shared).

## Shared platform controls

- Platform delegates run headless and can write their checkout without an approval prompt, so review the diff after a `delegate run` that could write. `sandbox` is their OS containment, on by default where supported; an unsupported sandbox fails the slot, and only the user's configuration turns it off.
- The sensitive-file guard keeps credential files from platform delegates and review packets, so check a change to such a file yourself.
- Native voices run under the host's own agent controls, not these: the guard and the write boundary bind them only through their prompt.

A failed model falls back to the next in its array, then to a reserve, then saves `failed`. A MUST rejection request stays on its source slot through each fallback, and only the assigned request can confirm it ([rejection confirmation](review-rules.md#rejections-and-confirmation)). Keep the failure and coverage evidence, and tell the user about each `fallbacks` model that needs a config or sign-in fix, because it fails again every round until they act.

A platform delegate that falls silent is stopped (OpenCode after 60 s between steps or 180 s inside a step, other streaming platforms after 120 s, Claude and Antigravity never); a rerun of `review run` resumes an unfinished CLI slot in its saved session.

## Quota

A quota failure cools its platform, model and launch mode down for one hour. `session quota-reprobe` reopens one key for later selection; keep already-issued work and available results.

## OpenCode private launches

Each OpenCode run starts a private server, so settings that only a running managed service holds are not inherited. When a launch refuses `--standalone` or inline `OPENCODE_CONFIG_CONTENT`, report it: the user upgrades OpenCode or chooses how to supply the config. Never edit global OpenCode settings, and never fall back to or stop the shared service.

When teardown is not confirmed, Dispatch reports a lifecycle failure: retain the worktree and inspect the blocker before cleanup. Surviving descendants can still lock a worktree, so report blocked paths under [worktree cleanup](worktree-cleanup.md) and kill no shared or unrelated service.
