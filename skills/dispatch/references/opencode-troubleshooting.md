# OpenCode troubleshooting

On-demand guide for OpenCode private-launch and teardown errors; load only when those errors occur.

## OpenCode private launches

Each OpenCode run starts a private server so settings held only by a running managed service are not inherited. When a launch refuses `--standalone` or inline `OPENCODE_CONFIG_CONTENT`, report the failure so the user can upgrade OpenCode or choose how to supply config. Never edit global OpenCode settings, and never fall back to or stop the shared service.

When teardown is not confirmed, Dispatch reports a lifecycle failure: keep the worktree and inspect the blocker before cleaning up. Surviving descendant processes can still lock files, so report blocked paths under [worktree cleanup](worktree-cleanup.md) and never kill a shared or unrelated service.
