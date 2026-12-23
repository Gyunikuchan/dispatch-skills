# ADR 0023: Terminology and platform alignment

- **Status**: Accepted
- **Date**: 2026-12-06
- **Updated**: 2026-12-23
- **Audience**: Maintainers

## Context

One word for two concepts misleads agents and maintainers. "Delegate" can mean any offload or an external agent. "Provider" can mean an agent harness or the upstream model provider inside a harness. "Platform" can mean a harness or an operating system. The words spread across instructions, human docs, CLI flags, JSON payloads and modules, and drift back without a check.

## Decision

- **Vocabulary:** [`glossary.md`](../../skills/dispatch/references/glossary.md) owns the meanings of `dispatch`, `subagent`, `platform delegate`, `delegate run`, `voice`, `platform` and `model provider`. Keep "CLI" only for CLI transport mechanics.
- **Rejected: `CLI delegate`.** It couples the concept to one transport before other transports such as ACP.
- **`delegate run` keeps its name:** The action, flags, `.state/delegates/` layout and `delegate` diagnostics stage stay open for later platform-delegate work that is not question and answer. Native launch rules are "dispatch rules", so the `delegate` root does not name them.
- **`platform` boundary:** Agent-harness surfaces (docs, scripts, symbols, flags, JSON fields, quota keys, labels) use `platform`, with no legacy shims. User `config.jsonc` keys and ledger schemas do not depend on the term. `provider` means only an upstream model provider, as in OpenCode `provider/model`.
- **`OsEnv`:** Operating-system facts are typed `OsEnv` / `OsId` in fields named `osEnv`, never `platform`.
- **Maintainer-only glossary:** `SKILL.md` and the verb references do not link it, so normal runs do not load it. [`AGENTS.md`](../../AGENTS.md) links it, and `SKILL.md` states the split between native subagents and external platform delegates inline.
- **Two-layer term gate:** [`check-terms.ts`](../../scripts/check-terms.ts) scans the skill Markdown, the root `README.md` and `AGENTS.md`. One layer matches the glossary's banned synonyms; the other allows word families such as `provider` and `delegate` only in listed uses.
- **ADRs are exempt from the gate:** They record the terms they replaced. They are living records, merged and corrected when the code changes, and the markdown-link test checks every ADR.

## Consequences

- Agent, maintainer and human documents, CLI surfaces, JSON schemas and platform modules share one transport-neutral vocabulary with no added runtime context.
- `npm run check:terms` and `tests/tooling/tooling.test.ts` detect drift.
