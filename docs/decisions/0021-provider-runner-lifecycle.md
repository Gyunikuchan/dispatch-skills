# ADR 0021: Provider runner lifecycle

- **Status**: Accepted
- **Date**: 2026-12-03
- **Updated**: 2026-12-22
- **Audience**: Maintainers

## Context

CLI delegates stall, run out of capacity, end without a report or run out of time; the runner resumes the session or fails over. OpenCode launches also need a defined server lifecycle, config source and teardown.

The orchestrator needs only the rules it acts on: idle timeouts, CLI version floors, the `--standalone` requirement and the teardown obligations. They live in the [platforms reference](../../skills/dispatch/references/platforms.md). This record keeps the runner mechanics and the rationale.

## Decision

### Resume and wrap-up

- **Resume before failover:** When the runner has the attempt's session id and time remains in the deadline, it resumes the same session with a continue prompt: up to three times per model attempt (`MAX_RESUMES`) for an idle stop (stall), a provider capacity failure or a missing report, but only once after consecutive empty outputs (`MAX_EMPTY_OUTPUT_RESUMES`), because a session id alone does not prove an empty stall is recoverable. A capacity resume first waits the provider retry delay, at most 120 s. Otherwise the runner fails over without a resume.
- **Wrap-up:** A run stops its session once and resumes it once with a wrap-up prompt, only when the session is nameable (its session id appeared in output or the provider presets it). The stop comes at deadline − 5 min when the run budget is at least 10 minutes, or earlier at a time that the caller arms (`softWrapUp`), whatever the budget.
- **Early wrap-up:** Only a fresh launch takes an armed time, and only a review round arms one ([ADR 0005](0005-review-rounds-policy.md#review-latency)). The resumed launch gets at most 5 minutes, so an early stop shortens the wait. An armed time for a session that cannot be named is recorded as skipped and the launch keeps its deadline. `fanout.json` and `findings.json` list each triggered or skipped stop per logical slot under `wrapUps`; diagnostics shows the triggered ones as `wrapUp` launch rows and omits the skips. A voice whose early wrap-up fails trips neither dead-CLI breaker, because the cut says nothing about the CLI or model.
- **Rerun resume:** A rerun of `review run` resumes an unfinished CLI slot in its saved session within the same resume limit. Resumed launches record usage where provider semantics are known. With diagnostics enabled, a launch whose toolkit process ended before it returned is recorded as its own row when a rerun resumes its session.
- **Confirmation resume:** A confirmation-only voice seeds its launch with the previous round's session, with the cumulative usage baseline where the provider reports cumulative totals, so the earlier round is not counted twice. It never hands that session to another model; [ADR 0005](0005-review-rounds-policy.md#review-latency) holds the eligibility and the fresh retry.

### OpenCode private launches

- **Private server per command:** Dispatch launches runs with `--standalone run` and inspects effective settings with a separate `--standalone debug config` command; the doctor probe also runs `--standalone debug agents`. Each command starts a private server and uses the filtered environment passed to that invocation. Settings present only in an already-running managed service are not inherited. The same run argument builder serves the CLI, Desktop and VS Code adapter modes.
- **No shared-service fallback:** A binary that rejects `--standalone` fails with a configuration error; Dispatch never falls back to the shared service. Inline `OPENCODE_CONFIG_CONTENT` is refused because Dispatch cannot verify the effective config. Dispatch does not edit global OpenCode settings or stop the shared service.
- **Bounded teardown:** OpenCode runs and inspection use Windows process-tree termination or POSIX process-group termination and check exit evidence. If required exit evidence or the Windows `taskkill` result is not confirmed, Dispatch reports a lifecycle failure. Only OpenCode needs this proof, because each command starts a private server that can outlive the CLI. On the other platforms, Dispatch stops the process tree and then waits for the CLI alone.

## Consequences

- Private startup can repeat server and MCP initialization, latency and resource use; the cost is unmeasured.
- Standalone separates the CLI/server lifecycle, not filesystem or security isolation. Environment filtering still applies.
- The common argument builder covers all adapter modes, but binary support and descendant shutdown depend on the installed build; argument coverage alone does not prove runtime behaviour.
- Normal CLI exit does not prove that all descendants are gone. Children can detach, escape the owned process group or start through another service. Node-only Windows `taskkill` cannot prove orphan exit after the parent exits, and POSIX bounded checks cover only the owned group. Dispatch adds no Job Object, native helper or PowerShell prerequisite, so surviving descendants can still lock a worktree; partial cleanup recovery retains and reports the blocked paths.
