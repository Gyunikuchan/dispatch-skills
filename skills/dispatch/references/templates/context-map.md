# Context map: <topic>

> **Commit:** <full or short SHA>
>
> **Tool:** code-index | lsp | text | `<host tool>`

This is a claims artifact, not governing authority. Verify each claim you rely on at its source ref. Mark absence claims as unverified until checked.

## Map

- <component> — `path/to/file.ts:12-40`

## Flows

- <flow>: `a.ts:10` → `b.ts:22`

## Invariants

- <claim> — `path.ts:5-9` — "<verbatim quote from the cited range>"

## Coverage

- <surface the request can reach>: `path:line`[, …] | not covered — <reason>

## Precedent

- <analogue in plain text>: <what to copy in plain text, one clause> — `path`[, `path:line`, …]

## Conventions

- reuse: <helper/utility/type and when to use it, plain text> — `path:line`
- style: <idiom, naming or rule in plain text> — `path:start-end`
- parallel: <changed predicate or contract and its other implementation, plain text> — `path:start-end`

## Surprises

- <finding> — `path:line`

## Not covered

- <item>

### Field notes

- A ref is a repository-relative path (forward slashes); cite a file that matters by full path. Lines: `:line`, `:start-end` or `a.ts:3,7-9`; `:12-20` alone cites the entry's earlier path. Only Coverage and Precedent may omit them, also for a folder; Map, Flow, Invariant, Surprise and Conventions refs need one.
- Outside `Coverage` and `Precedent`, the linter checks only refs with a line. In those two, a path with a slash must exist; symbols and commands may stay backticked.
- An entry that lists consumers cites the changed path beside them, because a writer brief quotes only entries that cite a path of its task.
- Quote invariant source text verbatim inside double quotes. Lint compares whitespace-normalised text within the cited range.
- Commit is required: a bare 7–64-character hexadecimal SHA of a commit in this repository; `lint run` checks each cited path against it, so do not check paths by hand.
- Append `(uncommitted)` to each entry that `lint run` warns as `context-uncommitted` (a path not committed and clean at Commit); the mark clears that warning, not `context-ref-missing`.
- Conventions is optional and does not produce plan-coverage warnings.
- Mark consumers found only by text search with `(text-only)`.
