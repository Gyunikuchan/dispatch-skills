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

- Backticks mark repository refs only. In every section, including `Invariants`, `Surprises` and `Not covered`, the linter reads a backticked token as a repository path when it holds a slash, a dot, a backslash or a line ref; in `Coverage` and `Precedent` it reads every backticked token as one. Write symbols, dotted names and commands as plain text.
- A ref is a repository-relative file path with forward slashes and optional `:line` or `:start-end`; never a bare filename, bare `:line`, directory or non-path token. Map, Flow, Invariant, Surprise and Conventions entries need line refs. Coverage and Precedent may use path-only refs.
- An entry that lists consumers cites the changed path beside them, because a writer brief quotes only entries that cite a path of its task.
- Quote invariant source text verbatim inside double quotes. Lint compares whitespace-normalised text within the cited range.
- Commit is required: a bare 7–64-character hexadecimal SHA of a commit in this repository; `lint run` checks each cited path against it, so do not check paths by hand.
- Append `(uncommitted)` to each entry that `lint run` reports as `context-uncommitted` (a path not committed and clean at Commit), then rerun it; the mark stops only that finding, not `context-ref-missing`.
- Conventions is optional and does not produce plan-coverage warnings.
- Mark consumers found only by text search with `(text-only)`.
