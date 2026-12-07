# Antigravity

<!-- role: host, child-orchestrator, explorer -->
Launch each subagent as `TypeName: self`, the only verified type that can write. Antigravity subagents map only `Model`, with no effort control: set `Model` to the closest available model to the launch line's model and ignore its effort; when a launch rejects it, retry with the closest model to the next `else` model.
<!-- /role: host, child-orchestrator, explorer -->

<!-- role: host -->
A child orchestrator has no documented model inheritance: launch it with the parent's model set explicitly (no effort control).
<!-- /role: host -->
