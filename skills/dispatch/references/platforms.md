# Platforms

Authenticate outside Dispatch.

## Native slots

A review or `delegate run` voice on the host's own platform runs as a native subagent, returning per-slot `slot`, `attempt`, `cwd`, `launchAs`, `promptPath`, and `replyPath`.

On `native-pending`:

1. **Launch:** For each configured native slot without a retained handle, launch an agent and retain its handle ([await and continue](templates/dispatch-rules.md#await-and-continue)). Apply `launchAs` via host controls (never inside the prompt or reply). Pass `promptPath` by path (read it only when answering a voice yourself), instructing the agent to work in `cwd` with read-only Git and follow the prompt's `Native reply` section.
2. **Overlap the CLI wave:** When `cliWave` is `"pending"`, CLI voices have not started. Rerun the exact same call in the background right after launching all native slots so both waves run concurrently (if launches block until completion, start that rerun first). That background rerun consumes only replies already written when its CLI voices end; if it returns the round result, stop, else step 5 consumes the rest.
3. **Wait and bound:** Await retained handles and stop any exceeding 30 minutes before reporting. Record any unconfirmed stop or late write in a `note`, since a stopped handle may still write after checkout comparison.
4. **Capture without fabricating:** Write complete inline replies to `replyPath` (never fabricate output). Report launch failures as `--native-failed '<attempt>=<reason>'` (overrides `replyPath`), and inline `BLOCKED: <reason>` without a written `replyPath` as `--native-failed '<attempt>=BLOCKED: <reason>'` so fallback or `failed` triggers.
5. **Consume and repair syntax:** If step 2's background rerun already settled with the round result, stop there—it consumed the native replies, and calling again starts an extra round. Only when no background rerun is in flight (or it did not consume the replies), after every retained handle finishes or is reported and every complete reply is at `replyPath`, rerun consume directly without a shell JSON check. On `native-pending` with a validation `error`, open the quarantined `.invalid-N` file beside `replyPath`, repair only JSON syntax without altering findings, write the corrected reply to `replyPath`, and rerun consume (or report `--native-failed` if content is missing).

Native subagents may run host read tools writing only their own cache or index (e.g. a code index) unless a stricter host rule forbids it; otherwise keep their [write scope](../SKILL.md#invariants-and-recovery) and [Git-write boundary](quality-bar.md#shared).

## Shared platform controls

- Headless platform delegates can edit their checkout without approval prompts; inspect the diff after any write-capable `delegate run`. `sandbox` is OS containment (on by default where supported; unsupported fails the slot unless user config disables it).
- The sensitive-file guard hides credential files from platform delegates and review packets, so reviews skip them. Check each yourself by path, change size, and key names (never printing values) and mark it unreviewed in the final report; read normally if these show no credential (e.g. `design-token.json`).
- Native voices run under host controls, so guard and write boundaries bind them only via their prompt.

Failed models fall back through their array, then a reserve, then save `failed`. A MUST rejection request stays on its source slot through every fallback; only that assigned request confirms it ([rejection confirmation](review-rules.md#rejections-and-confirmation)). Keep failure and coverage evidence, and flag each `fallbacks` model needing config or sign-in repair so it does not keep failing.

A platform delegate that falls silent is stopped (OpenCode after 60 s between steps or 180 s inside a step, other streaming platforms after 120 s, Claude and Antigravity never); a rerun of `review run` resumes an unfinished CLI slot in its saved session.

## Quota

Quota failures cool the platform, model, and launch mode down for one hour. `session quota-reprobe` reopens one key for later selection; keep issued work and available results.

For OpenCode private-launch or teardown errors, follow [OpenCode troubleshooting](opencode-troubleshooting.md#opencode-private-launches).
