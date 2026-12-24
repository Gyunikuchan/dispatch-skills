# Claude Code

<!-- role: host -->
## Child orchestrators

A child orchestrator inherits the parent's model and effort: omit both from the launch, and choose a definition with `model: inherit` or the main-conversation default and no effort of its own, with no environment or host override of either ([precedence](https://code.claude.com/docs/en/sub%2Dagents#choose-a-model)). Compare the parent's and child's values when the host shows both: a mismatch, or settings that the host cannot apply, is a launch blocker; missing telemetry is not. Record the parent's model and effort when session metadata shows them, else `unreported`.
<!-- /role: host -->

<!-- role: host, child-orchestrator -->
## Sandbox recovery

`host-sandboxed` means Claude Code's sandbox blocks CLI platforms. Rerun the same command with `dangerouslyDisableSandbox: true`; to make it permanent, the user adds the command to `sandbox.excludedCommands`. A denied rerun is final: try no other way; report the blocked platforms.
<!-- /role: host, child-orchestrator -->
