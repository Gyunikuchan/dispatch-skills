# ADR 0021: Provider runner lifecycle

- **Status**: Accepted
- **Date**: 2026-12-03
- **Updated**: 2026-12-10
- **Audience**: Maintainers

## Context

CLI delegates stall, run out of capacity, end without a report or run out of time; the runner resumes the session or fails over. OpenCode launches also need a defined server lifecycle, config source and teardown.

The orchestrator needs only the rules it acts on: idle timeouts, CLI version floors, the `--standalone` requirement and the teardown obligations. They live in the [platforms reference](../../skills/dispatch/references/platforms.md). This record keeps the runner mechanics and the rationale.

## Decision

### Resume and wrap-up

- **Resume before failover:** When the runner has the attempt's session id and time remains in the deadline, it resumes the same session with a continue prompt: up to three times per model attempt (`MAX_RESUMES`) for an idle stop (stall), a provider capacity failure or a missing report, but only once after consecutive empty outputs (`MAX_EMPTY_OUTPUT_RESUMES`), because a session id alone does not prove an empty stall is recoverable. A capacity resume first waits the provider retry delay, at most 120 s. Otherwise the runner fails over without a resume.
- **Wrap-up:** When the run budget is at least 10 minutes and the active session is nameable (its session id appeared in output or the provider presets it), the runner stops the session once at deadline − 5 min and resumes it once with a wrap-up prompt.
- **Rerun resume:** A rerun of `review run` resumes an unfinished CLI slot in its saved session within the same resume limit. Resumed launches record usage where provider semantics are known. With diagnostics enabled, a launch whose toolkit process ended before it returned is recorded as its own row when a rerun resumes its session.

### OpenCode private launches

- **Private server per command:** Dispatch launches runs with `--standalone run` and inspects effective settings with a separate `--standalone debug config` command; the doctor probe also runs `--standalone debug agents`. Each command starts a private server and uses the filtered environment passed to that invocation. Settings present only in an already-running managed service are not inherited. The same run argument builder serves the CLI, Desktop and VS Code adapter modes.
- **No shared-service fallback:** A binary that rejects `--standalone` fails with a configuration error; Dispatch never falls back to the shared service. Inline `OPENCODE_CONFIG_CONTENT` is refused because Dispatch cannot verify the effective config. Dispatch does not edit global OpenCode settings or stop the shared service.
- **Bounded teardown:** OpenCode runs and inspection use Windows process-tree termination or POSIX process-group termination and check exit evidence. If required exit evidence or the Windows `taskkill` result is not confirmed, Dispatch reports a lifecycle failure.

## Consequences

- Private startup can repeat server and MCP initialization, latency and resource use; the cost is unmeasured.
- Standalone separates the CLI/server lifecycle, not filesystem or security isolation. Environment filtering still applies.
- The common argument builder covers all adapter modes, but binary support and descendant shutdown depend on the installed build; argument coverage alone does not prove runtime behaviour.
- Normal CLI exit does not prove that all descendants are gone. Children can detach, escape the owned process group or start through another service. Node-only Windows `taskkill` cannot prove orphan exit after the parent exits, and POSIX bounded checks cover only the owned group. Dispatch adds no Job Object, native helper or PowerShell prerequisite, so surviving descendants can still lock a worktree; partial cleanup recovery retains and reports the blocked paths.
