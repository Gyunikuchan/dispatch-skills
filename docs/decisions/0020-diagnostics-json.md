# ADR 0020: diagnostics.json, a machine-readable copy of the report

- **Status**: Accepted
- **Date**: 2026-12-01
- **Audience**: Maintainers

## Context

`diagnostics.md` is the only diagnostics output. Agents that analyse a run parse its Markdown tables, and a finding cannot name the agent or review that caused it. Agent rows show `subagent-<n>` with no role, so an explorer, a utility agent and a writer cannot be told apart. [ADR 0019](0019-estimated-dollar-cost.md) fixes the pricing that both outputs use and stays unchanged.

## Decision

### One compacted model, two formatters

`renderDiagnostics` builds one compacted report model. The Markdown text and `diagnostics.json` are two formatters of that model. The JSON serialiser reads no run facts, so a number in the JSON is the model value that the table cell formats.

### Schema version 1

Schema version 1 holds the Summary, role, stage, cost-driver, review-health and agent sections, the findings and the invocation rows. The other report sections stay in the Markdown only. Version 1 makes no compatibility promise across versions. A reader checks `schemaVersion` and `truncated` before it reads any other key.

### Value states

A lower bound, an unavailable value and a not-applicable value are separate explicit states in the JSON. A state value is never a formatted string or a bare `0`.

### Write order and failure rule

Each render removes an earlier `diagnostics.json`, writes the report, then writes the JSON. Each file goes through a temporary file and a rename. A failed JSON write keeps the new report and leaves no JSON; the render returns the warning `diagnostics.json not written (<code>)`, which holds no path. A removal that fails writes nothing, so an earlier report and JSON remain as a pair. A report write that fails after the removal writes nothing more: the earlier report remains with no JSON. No JSON from an earlier render stays beside a newer report.

### Byte cut

The report keeps its byte cut as a guard. Lists that compaction cannot fold have caps that print an omitted count; with those caps the cut does not fire for the measured fixtures. If it fires, the JSON holds only `schemaVersion` and `truncated: true`, and the report is the only source for that render.

### Roles from launch records

With diagnostics enabled, each Dispatch producer of a native launch file stores one record: the role (`explorer`, `writer`, `utility`, `reviewer` or `child-orchestrator`) and a digest of the file's session-relative path. The digest is the first 16 hex characters of the SHA-256 of that path with forward slashes. The record stores no path, because a native prompt directory can hold an artifact slug. The host usage read matches each agent's launch prompt to a record and keeps only the role token. An agent with no match, or with records of two roles, shows `unknown`. A role is never inferred from the model or the host agent type.

Host support:

- Claude Code and Antigravity: proved on real runs.
- OpenCode and Copilot: matched by fixture tests only; not proved on a real run.
- Codex: the task is stored encrypted, so its native agents always show `unknown`.

### Refusal messages

With diagnostics enabled, a counted toolkit refusal stores its summary as `message` beside `tool`, `action` and `cls`. The store keeps a message only when it holds a leading allowlisted word. A word is letters and hyphens, at most 24 characters, with optional leading dashes or a quote and optional trailing quote or punctuation. From the first other token to the end, the text becomes one `<redacted>`, so no word after an echoed path, key, id or credential survives. The result is at most 160 bytes, cut at a word boundary. The sanitizer applies the same rule when it reads a capture, so a hand-edited capture cannot carry other text. The rule is an allowlist because a blocklist needs token boundaries that refusal text does not give.

The message reaches `diagnostics.json` only through the repeated-refusal finding (H8), whose evidence quotes up to three distinct messages with their counts. A refusal below that threshold stays in the raw capture. The JSON schema is unchanged.

Residual: a secret made only of letters and hyphens, at most 24 characters, that a host passes as a key or option name, and the leading plain words of a relative path with spaces, can be stored.

## Consequences

- Agents read the same rows, numbers, value states and findings as data, without parsing Markdown.
- Each finding lists the reviews and attempts it cites, and the JSON holds each source with its run.
- A reader must not use `diagnostics.json` after an unknown `schemaVersion` or when `truncated` is `true`.
- Roles on Codex, and roles of agents that a child orchestrator launched in its own session, show `unknown` in the parent report. The increment session's report shows the role it recorded.
- Older captures hold no launch records, so their agents show `unknown`, and their no-label count is a lower bound.
- `diagnostics.json` is at most 1,048,576 bytes, eight times the report limit. No run-time cap is added.
- The toolkit reference documents the JSON contract, the reader rule and the host limits: [toolkit reference](../../skills/dispatch/references/toolkit.md#diagnostics-render).
