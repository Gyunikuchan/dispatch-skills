# ADR 0001: Strict dispatch config format

- **Status**: Accepted
- **Date**: 2026-09-24
- **Updated**: 2026-12-24
- **Audience**: Maintainers

## Context

Permissive configuration shapes (flat `model`/`effort` fields, bare provider arrays, nested sandbox flags) leave it unclear whether an array means independent review voices or model fallbacks within one voice, and they force `effort` onto models that reject it.

## Decision

Use one strict schema. `doctor run` validates it (`--probe` adds live readiness and sandbox capability) and points an invalid shape to `config.sample.jsonc`. The [configuration guide](../../skills/dispatch/references/readme/configuration.md) owns the tables, keys, level resolution and pins. Capability-tier names follow [ADR 0015](0015-subagent-routing-and-dispatch-rules.md).

- **An array has one meaning:** A `model` array inside one target is a fallback list for that one voice. Each entry of `targets` is a separate voice. Structurally identical targets are rejected.
- **A failed model cascades to the next one of its voice:** Auth and quota failures cascade too, because models hold independent quotas. The next model resumes the failed one's session when one exists, so its work is kept; a mode change or a reserve starts fresh.
- **Voice identity is positional:** A target is `<provider>[<index>]`. The phase's `order` arranges the voices for counts, `all` and reserves, while each identity stays positional, so completion and review affinity ([review rules](../../skills/dispatch/references/review-rules.md#rejections-and-confirmation)) hold under every order. `only` and platform pins select providers, not single targets.
- **The config decides reviewer order:** `order` defaults to `config-order`, so the written config means what it says. `delegate run` reads no phase policy and keeps the host last, because it asks one target by default and a host listed first would otherwise answer its own question.
- **Each level entry stands alone:** An entry never inherits a field from another level, so an inherited `effort` cannot reach a model that rejects it. An omitted `effort` passes no effort flag; a `null` or blank value is rejected.
- **Native-only providers:** A `reasoning` provider also accepts `nativeSubagentsOnly` (a boolean). When it is `true`, each level entry needs `effort`, because a native subagent launch has no CLI default effort.
- **The sandbox fails closed:** `sandbox` sits on the provider wrapper, defaults to `true` and is rejected for a platform without a sandbox mode. A provider that cannot activate its sandbox fails the slot as `sandbox-unsupported` and cascades to reserves. It never runs unsandboxed without an explicit `sandbox: false`, because delegates run read-write and auto-approved and the sandbox is their only OS containment.
- **The coding tier is a bare level map:** `coding` has no `targets` or `sandbox`, because native writers need workspace writes and are not several review voices.
- **Two review policies:** `phases` accepts only `plan-review` and `code-review`. Design reviews keep their own records and identities and share the `plan-review` policy ([ADR 0005](0005-review-rounds-policy.md)).

## Consequences

Validation, selection, retries, sandbox reports and `doctor` output enforce one unambiguous shape. A host where a provider cannot sandbox (for example Claude on native Windows, or OpenCode without Linux Bubblewrap) needs an explicit `sandbox: false`.
