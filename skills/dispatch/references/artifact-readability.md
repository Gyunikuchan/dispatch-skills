# Visual-aid & readability guide

Layout and syntax rules for visuals in canonical documents (`spec`, `design`, `plan`); principles live in [spec authoring](quality-bar.md#spec).

## Decide

Add a diagram, table, code, or data block when prose falls short, three or more related items need a skimmable map, or collapsed `<details>` need an upfront summary. Pick the smallest view answering the question (tables for comparisons/statuses, focused flows for sequences); omit visuals prose already carries. Each visual adds a distinct view—cut duplicates unless they expose new structure (e.g. parallel lanes or critical path).

## Keep a diagram light

Let readers grasp the boundary at a glance:

- Target ~8–10 nodes and 2 nesting levels; split denser graphs with a summary each. Use tables or diffs for attributes or before/after comparisons.
- Label nodes in plain language (`Cache`, `Read path`); put exact paths, symbols, or hashes in an adjacent table or code block.
- Keep relevant unchanged ownership and boundaries; mark proposed changes with labels or diff notation, never color alone.

## Write valid Mermaid

- Quote labels containing parentheses, brackets, colons, or quotes (`Cache["Cache (new)"]`); omit HTML tags.
- Use one direction (`flowchart LR` or `TD`).
- Keep styling non-semantic, place a `Text summary:` line immediately after each `mermaid` block, and keep explanatory prose adjacent.

## Disclose progressively

Because readers skip `<details>`, place a visible summary visual before the block and keep it synced. Canonical docs progress from visible orientation and substance to collapsed audit detail; open a fold only for human decisions (open findings, `failed` claims). Put `<details>`, `<summary>`, and `</details>` on standalone lines with blank lines framing the body so parsers read them.

| Document | Visible first | Collapsed behind it |
| --- | --- | --- |
| Spec | Outcome, orientation visual, REQs, DEC Choice/Rationale | `Spec constraints`, DEC `Options & audit`, `Discussion log` |
| Design | Boundary view, AD **Decision**/**Rationale** | AD `Trade-offs & rejected alternatives`, `Increment contract` |
| Plan | Task Map, task behaviour/view, `[SC<n>]` outcomes | `Writer spec & file changes`, `Agent Details` |

Mark proposals as proposed, unrun checks as planned/unrun, and missing baselines as missing so none reads as verified.
