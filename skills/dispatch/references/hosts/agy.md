# Antigravity

<!-- role: host, child-orchestrator -->
Launch map explorers, writers, verifiers and reviewers that write a reply file as `TypeName: self`, the only verified type that can write, and research explorers as `TypeName: research` (read-only).
<!-- /role: host, child-orchestrator -->

<!-- role: explorer -->
Launch each nested map explorer as `TypeName: self` and each nested research explorer as `TypeName: research` (read-only).
<!-- /role: explorer -->

<!-- role: host, child-orchestrator, explorer -->
Antigravity subagents map only `Model`, with no effort control: set `Model` to the closest available model to each configured model and ignore its effort.
<!-- /role: host, child-orchestrator, explorer -->

<!-- role: host -->
A child orchestrator has no documented model inheritance: launch it with the parent's model set explicitly (no effort control).
<!-- /role: host -->
