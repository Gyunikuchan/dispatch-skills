# ADR 0021: Provider runner lifecycle

- **Status**: Accepted
- **Date**: 2026-12-03
- **Updated**: 2026-12-28
- **Audience**: Maintainers

## Context

CLI delegates stall, run out of capacity, end without a report or run out of time; the runner resumes the session or fails over. OpenCode launches also need a defined server lifecycle, config source and teardown.

The orchestrator needs only the rules that it acts on, and the [platforms reference](../../skills/dispatch/references/platforms.md) holds them. This record keeps the runner mechanics and the reasons.

## Decision

### Resume and wrap-up

- **Resume before failover:** When the runner has the attempt's session id and deadline time remains, it resumes that session with a continue prompt after an idle stop, an empty output or a provider capacity failure whose retry delay it can wait out. Otherwise it fails over. A next model in the same launch mode takes over the session, so the work already paid for is kept, except where the confirmation resume below ends it.
- **Resume limits:** Each model attempt gets `MAX_RESUMES` resumes, but a resume that ends in an empty output again gets no further one, because a session id alone does not prove that an empty stall is recoverable.
- **Capacity wait:** A capacity resume first waits the provider retry delay (default `CAPACITY_WAIT_MS`). A delay above `CAPACITY_WAIT_CAP_MS` ends the attempt at once, so the next model or the reserve starts, because a resume before the delay ends fails again: a delay of about an hour, cut to the cap, cost four attempts on one refused model in each review round. Rejected: cut the delay to the cap and resume.
- **Wrap-up:** A run stops its session once and resumes it once with a wrap-up prompt, only when the session is nameable (its id appeared in output or the provider presets it). The stop comes `WRAP_UP_LEAD_MS` before the deadline when the run budget is at least `WRAP_UP_FLOOR_MS`, or earlier at a time that the caller arms (`softWrapUp`), whatever the budget.
- **Early wrap-up:** Only a fresh launch takes an armed time, and only a review round arms one ([ADR 0005](0005-review-rounds-policy.md#review-latency)), which gives each voice at least 15 minutes, so the early stop only trims stragglers. The resumed launch gets at most `WRAP_UP_LEAD_MS`, so an early stop shortens the wait. An armed time for a session that cannot be named is recorded as skipped, and the launch keeps its deadline.
- **Wrap-up records:** `fanout.json` and `findings.json` list each triggered or skipped stop per logical slot under `wrapUps`. Diagnostics shows the triggered ones as `wrapUp` launch rows and omits the skips.
- **No breaker trip:** A voice whose early wrap-up fails trips neither dead-CLI breaker, because the cut says nothing about the CLI or model.
- **Rerun resume:** A rerun of `review run` resumes an unfinished CLI slot in its saved session within the same resume limit. Resumed launches record usage where provider semantics are known. A launch whose toolkit process ended before it returned gets its own row when a rerun resumes its session.
- **Confirmation resume:** A confirmation-only voice seeds its launch with the previous round's session and, where the provider reports cumulative totals, with the usage baseline, so the earlier round is not counted twice. It starts at the first model of the list, as every round does, because a refused free launch costs seconds and no money. Up to the model that answered before, a failure passes the session to the next model with the whole prompt, since a refused launch may not have stored it, and a continued session saves that model the first reading. No model after the one that answered gets the session. [ADR 0005](0005-review-rounds-policy.md#review-latency) holds eligibility, the quota cooldown exception and the fresh retry.

### OpenCode private launches

- **Private server per command:** Each run and each settings inspection starts its own server with `--standalone` ([private launches](../../skills/dispatch/references/opencode-troubleshooting.md#opencode-private-launches)); the doctor probe also runs `--standalone debug agents`. Each server uses the filtered environment of its invocation. One run argument builder serves the CLI, Desktop and VS Code adapter modes.
- **No shared-service fallback:** A binary that rejects `--standalone` fails, and Dispatch never falls back to the shared service. Inline `OPENCODE_CONFIG_CONTENT` is refused. Why: Dispatch cannot verify the effective config in either case. Dispatch does not edit global settings or stop the shared service.
- **Bounded teardown:** OpenCode commands use Windows process-tree or POSIX process-group termination and report a lifecycle failure without confirmed exit evidence ([private launches](../../skills/dispatch/references/opencode-troubleshooting.md#opencode-private-launches)). Only OpenCode needs this proof, because each command starts a server that can outlive the CLI. For other platforms, Dispatch stops the process tree and waits for the CLI alone. A launch settles without a slow Windows tree kill, and Dispatch waits at most `TREE_KILL_HOLD_MS` from the start of that kill before it may exit: Windows ends the kill together with Dispatch, so an earlier exit would leave the descendants of a slow one running, and a hung one must not keep Dispatch open.
- **Config output stays off disk:** `opencode debug config` (which can print API keys) and `taskkill` omit the log file path so resolved configuration never lands in a temporary file.
- **Dead-holder GPU lock takeover:** A dead lock holder no longer blocks the OpenCode GPU lock (older and newer Dispatch versions do not coordinate takeover, so do not run them side by side).

## Consequences

- Private startup can repeat server and MCP initialization, latency and resource use; the cost is unmeasured.
- Standalone separates the CLI and server lifecycle, not filesystem or security isolation. Environment filtering still applies.
- The common argument builder covers all adapter modes, but binary support and descendant shutdown depend on the installed build; argument coverage alone does not prove runtime behaviour.
- A normal CLI exit does not prove that all descendants are gone. Children can detach, escape the owned process group or start through another service. Node-only Windows `taskkill` cannot prove orphan exit after the parent exits, and POSIX bounded checks cover only the owned group. Dispatch adds no Job Object, native helper or PowerShell prerequisite, so surviving descendants can still lock a worktree; partial cleanup recovery retains and reports the blocked paths.
