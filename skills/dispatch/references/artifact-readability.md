# Visual-aid & readability guide

Read this when you author or review a visual in a canonical document (`spec`, `design`, `plan`, `walkthrough` or `diagnostics`). The [authoring rules](quality-bar.md#spec) state the principle; this guide gives the method and worked examples.

## Decide

A visual aid is a diagram, table, code, pseudo-code or data block. Include one when it explains content that prose explains poorly, gives a skimmable map of three or more related items, or lets a reader grasp collapsed `<details>` content (file changes, criteria, flow) without expanding it. Choose the smallest view that answers the reader's question, and omit it when prose already does: a spelling fix needs none. Prefer a lightweight visual when the reader must compare, count or locate: a compact status table over a paragraph of statuses, a before/after table over a described change, a focused flow or state diagram over a described sequence.

Set no count. Each visual adds a view that the others lack, such as one orientation view in At a Glance and one beside the prose it explains; cut a second view of the same content unless it reveals new structure, such as parallel lanes or a critical path.

## Choose the form

| Content                      | Form                          |
| ---------------------------- | ----------------------------- |
| Components and boundaries    | Architecture diagram          |
| Ownership and call context   | Shallow tree or call tree     |
| Runtime order                | Flow or sequence diagram      |
| Lifecycle                    | State diagram                 |
| Items with attributes        | Table                         |
| Interfaces and data shapes   | Code or data block            |
| Algorithm                    | Pseudo-code                   |
| Behaviour change             | Before/after table or snippet |
| Changed structure in context | Diff sketch                   |

## Keep a diagram light

A reader should see the one boundary that matters at a glance.

- Keep a Mermaid diagram to about 8 to 10 nodes and 2 nesting levels. Split a denser graph into focused views, each with its own summary. Prefer a table or diff to a dense graph when the content is attributes or a before/after.
- Label nodes in plain language (`Cache`, `Read path`), not raw paths, symbols or hashes. Put exact identifiers in an adjacent table or code block.
- Include relevant unchanged ownership, boundaries and flow. Mark current context against proposed change with labels or diff notation, not color alone.

## Write valid Mermaid

- Quote a label that holds parentheses, brackets, colons or quotes: `Cache["Cache (new)"]`. Leave HTML tags out of labels.
- Use one direction (`flowchart LR` or `TD`) and let layout carry order.
- Let no styling carry meaning alone, and put a `Text summary:` line on the next non-blank line after each `mermaid` block. Tables and code or data blocks need none. Keep explanatory text adjacent to the visual.

## Disclose progressively

Readers skip `<details>`, so a visible visual may summarize collapsed content, such as a task's file changes or a spec's options; that is not duplication. Place it before the block it summarizes and update it when that content changes.

Every canonical document runs one progression: visible orientation and verdict, visible substance, then collapsed agent or audit detail. Open a fold only for what needs a human decision (a round with an open finding, a `failed` claim) and fold passing detail. Write `<details>`, `<summary>` and `</details>` each on its own line with a blank line before and after the body; the parsers read whole lines.

| Document    | Visible first                                                                 | Collapsed behind it                                                          |
| ----------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Spec        | Outcome, orientation visual, REQs, each DEC's Choice and Rationale            | `Spec constraints`, DEC `Options & audit`, `Discussion log`                  |
| Design      | Boundary view, each AD's **Decision** and **Rationale**                       | AD `Trade-offs & rejected alternatives`, `Increment contract`                |
| Plan        | Task Map, task behaviour and view, one-line `[SC<n>]` outcomes                | `Worker spec & file changes`, `Agent Details`                                 |
| Walkthrough | Merge risk, task outcome table, verdict, how it was tested, failed claims     | `Changed files (<n>)`, `Claims (<n>)`, `Evidence screenshots (<n>)`, `Appendix` |
| Diagnostics | `Summary`, spend and turn tables, findings table                              | `Glossary & metric definitions`, `Finding details (<n>)`, Tier-2 and Tier-3    |

## Worked examples

### Focused against cluttered

A cluttered view hides the one boundary that matters behind three nesting levels, raw symbols such as `handler.ts getUser()` and internal helpers such as `lru.ts evict()`. A focused view uses plain labels, with identifiers in a table:

```mermaid
flowchart LR
  Request --> Validation --> Cache
  Cache -->|miss| Store
```

Text summary: A request passes validation, then the cache, and reaches the store only on a miss.

| Step       | Owner                |
| ---------- | -------------------- |
| Validation | `validate.ts`        |
| Cache      | `cache/lru.ts` (new) |

### Before/after

| Behaviour   | Before                   | After                         |
| ----------- | ------------------------ | ----------------------------- |
| Repeat read | Store query on each call | Cache hit; store only on miss |
| Write       | Store write              | Store write, then evict entry |

Label a proposal as proposed, an unrun check as planned or unrun and a missing baseline as missing, so no reader takes one for a verified result.
