# ADR 0022: Single-sourced delegation brief

- **Status**: Accepted
- **Date**: 2026-12-04
- **Updated**: 2026-12-07
- **Audience**: Maintainers

## Context

Launch rules lived in four homes: `SKILL.md` (`Launch and continue` and the role table), a prose string in the writer brief renderer, nesting and `solo` variants in the explorer brief, and a read pointer to host files in child orchestrator briefs. The copies drifted. Explorer briefs carried rules their recipients cannot apply (map grounding in research briefs, rules named but absent from the brief) and a `solo` flag that the orchestrator set before it had read anything.

## Decision

- **One role-tagged template:** [`delegation.md`](../../skills/dispatch/references/templates/dispatch-rules.md) owns launch mechanics (exact `launchAs` launch, self-contained brief, await without polling, continuation, replies as claims, no-launch-tool fallback), the two-writer rule and the role launch permissions and write boundaries. `<!-- role: ... -->` markers list the roles that keep each block: `host`, `child-orchestrator`, `writer`, `explorer`. A contract test fails on untagged rule text, so no rule drops silently.
- **One renderer:** `renderDelegation(role, platform)` keeps the tagged template blocks, then the same-role blocks of the platform's host file, `windows.md` on `win32` and, for the `host` and `child-orchestrator` roles, the diagnostics rules when enabled. Lead explorer and child orchestrator briefs embed its output; writer briefs omit it, so writers launch under host defaults. Host files carry the same role tags, so no brief tells its recipient to read a host file. `platform: null` renders the template alone.
- **Host brief (DEC-2):** every `session init` and `session reactivate` writes `<session>/.state/briefs/host.md` with the `host` role rendering and returns `instructions` naming only that file. One read replaces the host, OS and diagnostics file reads. `doctor run` drops its `instructions` field because the session commands own the host brief. The brief renders before the host is recorded, so a render fault records no host; `session reactivate` retries both.
- **Host rules in session stdout (amends DEC-2):** `session init` and `session reactivate` print the host-role render of `renderDispatchRules` (formerly `renderDelegation`) as `hostRules` and return `instructions` that say to follow it, so a run starts with no file read. `<session>/.state/briefs/host.md` (`# Host brief` and the same text) stays as a copy for recovery after compaction. The rules render before the host is recorded, so a render fault records no host, and `session reactivate` retries both.
- **Diagnostics for every verb:** With diagnostics enabled, `renderDispatchRules` appends [`diagnostics.md`](../../skills/dispatch/references/diagnostics.md), with absolute links, for the `host` and `child-orchestrator` roles only (`skills/dispatch/scripts/toolkit/dispatch-rules.ts`). So `hostRules`, `host.md` and child orchestrator briefs carry the retro collection instructions from cold start, and every verb (`plan`, `design`, `implement`, `review` and `verify` alike) applies them at its final handoff. Writer, verifier and explorer briefs never carry them, because retro is an orchestrator duty. With diagnostics disabled no diagnostics bytes load; an unreadable or invalid config reads as disabled, and `doctor` reports it as `config-invalid`. `report complete` and `worktree deliver` results carry no `diagnosticsRules` field, so the rule keeps one home and no verb waits for a hand-off result to learn it.
- **Lead explorers (DEC-5):** `solo` is removed. An explorer that the orchestrator or a child orchestrator launches is a lead and may nest one level; a nested explorer launches nothing. The explorer decides after reconnaissance, which is better informed than a flag set before any reading.
- **Routing stays in `SKILL.md` (DEC-6):** the tier table, offload thresholds and orchestrator-owned work stay there. The role table's launch and write-boundary columns and the whole launch mechanics move to the template. `SKILL.md` keeps a `Launch and continue` heading with a pointer to the host brief.
- **Fix bars leave the explorer slice (DEC-4):** `brief fix-review-lite` reads the `code` quality slice, so explorer briefs omit the Fix bar and New-mechanism bar.
- **Goldens:** `npm run maintain` regenerates one golden per brief type in `tests/fixtures/brief-golden/`, rendered from fixed inputs with placeholders for machine paths; `npm test` reports drift and names the command.
- **CLI delegates (DEC-3):** delegates keep "launch no subagents"; the platform argument is the only preparation for later change.

## Consequences

Each rule has one home, and each brief holds only the rules its recipient can apply. Explorer briefs shrink, and writer and child orchestrator briefs grow by the bytes moved from `SKILL.md`, the renderer and the host files. A run starts with one host brief read. A maintainer edits launch text in one file and reads the result in the goldens. Removing `solo` and the `doctor run` `instructions` field breaks callers that pass or read them; the changelog records both. A missing or unreadable host, OS or diagnostics file fails the render closed with a `ToolError` naming the file.
