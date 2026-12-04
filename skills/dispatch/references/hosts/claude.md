# Claude Code

<!-- role: host, child-orchestrator, writer, explorer -->
## Launch

Set the Agent tool's `model` and `effort` from the launch line; omit `effort` when the line says `no effort set`. When a launch rejects the model, relaunch with the next `else` model.
<!-- /role: host, child-orchestrator, writer, explorer -->

<!-- role: host -->
## Child orchestrators

A child orchestrator inherits the parent's model and effort. Record parent model and effort from session metadata when exposed, otherwise unreported. Choose a native launch inheriting the main conversation model: a definition with `model: inherit`, or the documented main-conversation default when the definition and applicable overrides leave it in force. Omit invocation model and effort overrides and choose a definition without effort; on the same model Claude Code inherits session effort.

Check launch parameters, definition, environment and host overrides against [documented precedence](https://code.claude.com/docs/en/sub%2Dagents#choose-a-model). Compare parent and child values when both are exposed. If the host cannot apply the settings or reports a mismatch, report the existing launch blocker with evidence. Missing telemetry alone does not block documented inheritance. See [status fields](https://code.claude.com/docs/en/statusline#available-data) and [effort environment](https://code.claude.com/docs/en/env-vars).
<!-- /role: host -->

<!-- role: host, child-orchestrator -->
## Sandbox recovery

`host-sandboxed` means Claude Code's sandbox blocks CLI providers. Rerun the same command with `dangerouslyDisableSandbox: true`; to make it permanent, add the dispatch command to `sandbox.excludedCommands`.
<!-- /role: host, child-orchestrator -->
