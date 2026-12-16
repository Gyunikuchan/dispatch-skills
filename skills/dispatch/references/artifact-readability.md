# Visual-aid & readability guide

Read this when you author or review a visual in a canonical document (`spec`, `design`, `plan`, `walkthrough` or `diagnostics`). The [authoring rules](templates/quality-bar.md#spec) state the principle; this guide gives the method and worked examples.

## Decide

A visual aid is a diagram, table, code, pseudo-code or data block. Include one when it explains content that prose explains poorly, gives a skimmable map of three or more related items, or lets a reader grasp collapsed `<details>` content (file changes, criteria, flow) without expanding it. Choose the smallest view that answers the reader's question. Prefer a lightweight visual when the reader must compare, count or locate: a compact status table over a paragraph of statuses, a before/after table over a described change, a diff sketch over described structure, a focused flow or state diagram over a described sequence. Omit the visual when prose already answers it: a spelling fix needs none.

## One visual or several

Add no fixed count. Any document may hold zero, one or several visuals when each adds a view the others lack:

- **Orientation:** one view in At a Glance that shows where the change sits.
- **Section or task-local:** a view beside the prose it explains, such as a design component's boundary, a plan task's flow or a walkthrough's before/after.
- **Repeat:** a second view of the same content must reveal new structure, such as parallel lanes or a critical path. Otherwise cut it.

Reject decorative, stale and duplicate visuals. A visual that repeats visible prose, a table or another visual is duplicate; one that disagrees with governed or collapsed content is stale.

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

## Pair visuals with collapsed detail

Readers skip `<details>`, so a visible visual may summarize collapsed content, such as a task's file changes or a spec's options. That is not duplication. Place the visual before the block it summarizes and keep both consistent; update the visual when the collapsed content changes.

## Disclose progressively

Every canonical document runs one progression: visible orientation and verdict, visible substance, then collapsed agent or audit detail. Open a fold only for what needs a human decision (a round with an open finding, a `failed` claim) and fold passing detail. Write `<details>`, `<summary>` and `</details>` each on its own line with a blank line before and after the body; the parsers read whole lines. In a plan, put one `- [SC<n>]` entry per criterion in the `Verification fields` fold and indent its fields two spaces.

| Document    | Visible first                                                                 | Collapsed behind it                                                          |
| ----------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Spec        | Outcome, orientation visual, REQs, each DEC's Choice and Rationale            | `Spec constraints`, DEC `Options & audit`, `Discussion log`                  |
| Design      | Boundary view, each AD's **Decision** and **Rationale**                       | AD `Trade-offs & rejected alternatives`, `Increment contract`                |
| Plan        | Task Map, task behaviour and view, one-line `[SC<n>]` outcomes                | `Worker spec & file changes`, `Verification fields (<n>)`, `Agent Details`   |
| Walkthrough | Merge risk, task outcome table, verdict, how it was tested, failed claims     | `Changed files (<n>)`, `Claims (<n>)`, `Evidence screenshots (<n>)`, `Appendix` |
| Diagnostics | `Summary`, spend and turn tables, findings table                              | `Glossary & metric definitions`, `Finding details (<n>)`, Tier-2 and Tier-3    |

## Worked examples

### Spec: orientation in At a Glance

A spec adds a read cache. `Outcome` states the visible result (repeat reads return from the cache; writes show at once); the visual shows the changed path against the unchanged one:

```mermaid
flowchart LR
  Client --> API
  API -->|"read (new)"| Cache
  API -->|write| Store
  Cache -.->|miss| Store
```

Text summary: Reads try the cache first and fall back to the store on a miss; writes go straight to the store.

### Design: focused against cluttered

A cluttered view hides the one boundary that matters behind three nesting levels, raw symbols such as `handler.ts getUser()` and internal helpers such as `lru.ts evict()`. A focused view uses plain labels in Architecture & Boundaries, with identifiers in a table:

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

A diff sketch shows changed structure in context without assigning unchanged parts to a writer:

```diff
 Client (unchanged)
   -> API (existing; read path changes)
+    -> Cache (proposed)
       -> Store (existing, unchanged)
```

For a risk section, explain the boundary in words: "API readers use the new cache. Reverting the API restores direct reads; cached entries persist until expiry and must be cleared if stale."

### Plan: task-local view and before/after

Keep the task's behaviour bullets and its view visible, and fold the worker spec into `<details>`. Show each criterion as one line above a single `Verification fields` fold: `- [SC1] Repeat reads hit the cache (REQ-1 · check)`. For a behaviour change, the view is a before/after table:

| Behaviour   | Before                   | After                         |
| ----------- | ------------------------ | ----------------------------- |
| Repeat read | Store query on each call | Cache hit; store only on miss |
| Write       | Store write              | Store write, then evict entry |

State stage honestly: "Proposed: repeated reads use the cache. Planned verification: run the read-path test."

### Walkthrough: observed evidence

Report observed results with their evidence in a table, and state unrun checks:

| Check          | Observed            | Evidence   |
| -------------- | ------------------- | ---------- |
| Read-path test | Passed              | `test.log` |
| Load test      | Unrun (no baseline) | None       |

Open the `Claims` fold only for a `failed` claim and keep screenshots in their own fold. Cite a measured before/after only when both observations exist. Keep proposals and missing baselines distinct from verified results. A walkthrough links plan visuals; replace a stale one through `focus.visual` with a view of the delivered state, such as the diff sketch above marked `(delivered)`.

### Diagnostics: tables first, vocabulary folded

A fresh reader needs the numbers before the vocabulary. Open `## Findings` with a compact table, fold each finding's `Source`, `Evidence` and `Proposed fix` under `Finding details`, and end Tier-1 with one `Glossary & metric definitions` fold:

| # | Category | Component   | Impact             |
| --- | -------- | ----------- | ------------------ |
| 1 | Waste    | Review loop | Three extra rounds |
