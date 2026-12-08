# Visual-aid & readability guide

Read this when you author or review a visual in a spec, design, plan or walkthrough. The [authoring rules](templates/quality-bar.md#spec) state the principle; this guide gives the method and worked examples.

## Decide

A visual aid is a diagram, table, code, pseudo-code or data block. Include one when it explains content that prose explains poorly, gives a skimmable map of three or more related items, or lets a reader grasp collapsed `<details>` content (file changes, criteria, flow) without expanding it. Choose the smallest view that answers the reader's question. Omit the visual when prose already answers it: a spelling fix needs none.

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

- Keep a Mermaid diagram to about 8 to 10 nodes and 2 nesting levels. Split a denser graph into focused views, each with its own summary.
- Label nodes in plain language (`Cache`, `Read path`), not raw paths, symbols or hashes. Put exact identifiers in an adjacent table or code block.
- Include relevant unchanged ownership, boundaries and flow. Mark current context against proposed change with labels or diff notation, not color alone.
- Prefer a table or diff to a dense graph when the content is attributes or a before/after.

## Write valid Mermaid

- Quote a label that holds parentheses, brackets, colons or quotes: `Cache["Cache (new)"]`. Leave HTML tags out of labels.
- Use one direction (`flowchart LR` or `TD`) and let layout carry order; no styling that carries meaning alone.
- Put a `Text summary:` line on the next non-blank line after each `mermaid` block. `lint run` warns `diagram-missing-summary` when it is missing. Tables and code or data blocks need none.
- Keep explanatory text adjacent to the visual.

## Pair visuals with collapsed detail

Readers skip `<details>`, so a visible visual may summarize collapsed content, such as a task's file changes or a spec's options. That is not duplication. Place the visual before the block it summarizes and keep both consistent; update the visual when the collapsed content changes.

## Worked examples

### Spec: orientation in At a Glance

A spec adds a read cache. `Outcome` states the visible result; the visual shows the changed path against the unchanged one:

```markdown
- **What:** Reads of account data get faster because the API caches them.
- **Outcome:** Repeat reads return from the cache; writes show at once.
```

```mermaid
flowchart LR
  Client --> API
  API -->|"read (new)"| Cache
  API -->|write| Store
  Cache -.->|miss| Store
```

Text summary: Reads try the cache first and fall back to the store on a miss; writes go straight to the store.

### Design: focused against cluttered

Cluttered: three nesting levels, raw symbols and internal helpers hide the one boundary that matters.

```mermaid
flowchart TD
  subgraph src
    subgraph api
      subgraph handlers
        H1["handler.ts getUser()"]
      end
      V["validate.ts check(req)"]
    end
    subgraph cache
      L["lru.ts get(k)"]
      M["lru.ts evict()"]
    end
  end
  H1 --> V --> L
  L -->|miss| S["store.ts read()"]
  L --> M
```

Text summary: Cluttered view of one read path through handler, validation, cache and store.

Focused: plain labels in Architecture & Boundaries, with identifiers in a table.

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

Keep the task's behaviour bullets and its view visible; fold the worker spec:

```markdown
### T2 — Add read-through cache

- Repeat reads of an account return from the cache; a write evicts its entry.

| Behaviour   | Before                   | After                         |
| ----------- | ------------------------ | ----------------------------- |
| Repeat read | Store query on each call | Cache hit; store only on miss |
| Write       | Store write              | Store write, then evict entry |

<details>
<summary>Worker spec & file changes</summary>

- #### [NEW] src/cache.ts

</details>
```

State stage honestly: "Proposed: repeated reads use the cache. Planned verification: run the read-path test."

### Walkthrough: observed evidence

Report observed results with their evidence in a table, and state unrun checks:

| Check          | Observed            | Evidence   |
| -------------- | ------------------- | ---------- |
| Read-path test | Passed              | `test.log` |
| Load test      | Unrun (no baseline) | None       |

Cite a measured before/after only when both observations exist. Keep proposals and missing baselines distinct from verified results. A walkthrough links plan visuals; replace a stale one through `focus.visual` with a view of the delivered state, such as the diff sketch above marked `(delivered)`.
