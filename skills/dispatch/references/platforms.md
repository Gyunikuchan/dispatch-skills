# Platforms

Authenticate outside Dispatch.

## Native slots

A review or `delegate run` voice on the session host's own platform runs as a native subagent, not a platform delegate. The call returns a descriptor per slot with `slot` (logical target), `attempt`, `cwd`, `launchAs`, `promptPath` and `replyPath`.

On `native-pending`:

1. **Launch:** For each configured native slot without a retained handle, launch an agent and retain its handle under [await and continue](templates/dispatch-rules.md#await-and-continue). Apply `launchAs` via host controls (never inside the prompt or reply). Pass `promptPath` by path—read it yourself only when answering a voice yourself—and instruct the agent to work in `cwd` with read-only Git commands and follow the prompt's `Native reply` section.
2. **Overlap the CLI wave:** When `cliWave` is `"pending"`, the CLI voices have not started. Rerun the same call in the background immediately after you launch all native slots, while they still run: both waves run in parallel, and waiting for the native replies first only adds their time to the round. If launches block until completion, start that rerun first. This rerun leaves unfinished native attempts open; step 5 consumes them.
3. **Wait and bound:** Await retained handles and stop any that exceed the 30-minute limit before reporting. Because a stopped handle may still write after checkout comparison, record any unconfirmed stop or late write in a `note`.
4. **Capture without fabricating:** Write any complete inline reply to `replyPath`, whether expected or unasked. Never fabricate replies—reviews count only actual voice output. Report launch failures as `--native-failed '<attempt>=<reason>'` (which overrides `replyPath`); report an inline `BLOCKED: <reason>` without a written `replyPath` as `--native-failed '<attempt>=BLOCKED: <reason>'` with the prefix intact so the slot falls back to its reserve or saves `failed`.
5. **Consume and repair syntax:** When the background rerun of step 2 already returned the finished result, it consumed the native replies: do not rerun, because one more call starts a new round. Otherwise, once every retained handle has finished or been reported and every complete reply sits at `replyPath`, rerun the consume call directly without a pre-consume shell JSON check. When `review run` returns `native-pending` with a validation `error`, open the quarantined `.invalid-N` file beside `replyPath`, repair only its JSON syntax without altering findings, write the complete corrected reply back to `replyPath`, and rerun consume—or report `--native-failed` when content is missing.

Native subagents may run host read tools that create or update only the tool's own cache or index, such as a code index, unless a stricter host rule forbids it; otherwise each keeps its [write scope](../SKILL.md#invariants-and-recovery) and [the Git-write boundary](quality-bar.md#shared).

## Shared platform controls

- Platform delegates run headless and can write their checkout without an approval prompt, so review the diff after a `delegate run` that could write. `sandbox` is their OS containment, on by default where supported; an unsupported sandbox fails the slot, and only the user's configuration turns it off.
- The sensitive-file guard keeps credential files from platform delegates and review packets, so no review covers a change to one. Check it yourself by path, change size and key names, never printing a value, and name it in the final report as unreviewed. Read it as usual when these show no credential (e.g. `design-token.json`).
- Native voices run under the host's own agent controls, not these: the guard and the write boundary bind them only through their prompt.

A failed model falls back to the next in its array, then to a reserve, then saves `failed`. A MUST rejection request stays on its source slot through each fallback, and only the assigned request can confirm it ([rejection confirmation](review-rules.md#rejections-and-confirmation)). Keep the failure and coverage evidence, and tell the user about each `fallbacks` model that needs a config or sign-in fix, because it fails again every round until they act.

A platform delegate that falls silent is stopped (OpenCode after 60 s between steps or 180 s inside a step, other streaming platforms after 120 s, Claude and Antigravity never); a rerun of `review run` resumes an unfinished CLI slot in its saved session.

## Quota

A quota failure cools its platform, model and launch mode down for one hour. `session quota-reprobe` reopens one key for later selection; keep already-issued work and available results.

When OpenCode private-launch or teardown errors occur, follow [OpenCode troubleshooting](opencode-troubleshooting.md#opencode-private-launches).
