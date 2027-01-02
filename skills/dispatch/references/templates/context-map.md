# Context map: <topic>

> **Commit:** <full or short SHA>
>
> **Tool:** code-index | lsp | text | `<host tool>`

This is a claims artifact, not governing authority. Verify each claim you rely on at its source ref. Mark absence claims `not proved` until checked.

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

- Cite full repository-root paths (forward slashes) inside backticks; plain text without backticks for other repos (`context-missing-ref` warning may stay). `lint run` checks paths against Commit.
- Cite lines as `:line`, `:start-end` or `a.ts:3,7-9` (bare `:12-20` reuses prior path); only Coverage and Precedent may omit lines, also for a folder ref.
- Place the changed path beside its consumers so writer briefs can slice by task path. Mark text-search-only consumers `(text-only)`.
