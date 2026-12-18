# Antigravity

<!-- role: host, child-orchestrator, verifier-lead -->
Launch map explorers, writers, verifier leads, verifiers and reviewers that write a reply file as `TypeName: self`, the only verified type that can write, and research explorers as `TypeName: research` (read-only).
<!-- /role: host, child-orchestrator, verifier-lead -->

<!-- role: explorer -->
Launch each map explorer as `TypeName: self` and each research explorer as `TypeName: research` (read-only).
<!-- /role: explorer -->

<!-- role: host, child-orchestrator, explorer, verifier-lead -->
Antigravity subagents map only `Model` and have no effort control: set `Model` to the closest available model to the one the launch names.
<!-- /role: host, child-orchestrator, explorer, verifier-lead -->
