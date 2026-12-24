# Explorer brief

## Objective

Map the fixture area before planning.

Map the landscape around the request (constraints, consumers, reuse candidates, conventions and precedent) so that no load-bearing detail is missed.

## Questions

Which module owns the fixture state?
Who consumes it?

Answer the questions, not a general survey.

## Limit and nesting rules

Reading budget for this host: 150 KB of file and command output.

Work solo by default. Add up the file and command output that you expect to read, and look for a split only above the budget. The budget only decides whether to split; it never ends coverage early.

After recon, hand off only an independent sub-topic (no other shard reads its files) that saves more reading than an explorer's startup cost (brief, rules, recon). Use the fewest explorers that bring the remaining reading within the budget, at most four.

If no independent sub-topic qualifies, coherent single-topic work stays solo past the budget: finish it whole.

## Launch

Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.

Launch each subagent as its `launchAs` line states, with its model and any effort control (omit effort for `no effort set`), write-capable when it writes; if one fails, continue it or launch the next model it lists; never substitute or inherit.

Utility tier for this host — launch: model claude-haiku-5-5, effort medium.

Launch each research explorer read-only: a write-capable one can edit unreviewed files.

## Await and continue

Await completion notices: polling, rereading or sleep loops only cost.

## Replies and fallback

Treat replies as claims; verify load-bearing ones at source.

If you cannot launch subagents, do the work yourself, one part at a time, and say so, since no other agent checks it.

## Explorer leads

An explorer lead, which the orchestrator or a child orchestrator launches, may launch explorers; an explorer launches nothing.

## Host rules and tools

Use repository read tools and skills named by applicable host rules (for example, a wiki reader) before the tool order below.

## Tool order

For callers and references, use the first available tool in this order, moving on when it cannot answer the question:

1. Code index
2. Language-server references
3. Text search

Mark consumers found only by text search as `(text-only)`.

List unresolved dynamic dispatch under `Not covered`.

## Coverage

Cover each surface the request can reach and no other. Coverage sets completeness, not search order. Give each surface's refs, or `Not covered — <reason>`. High-miss surfaces:

- entry points and the validation gates each new or changed input crosses
- callers of each symbol to change, and tests and fixtures that call each changed shared helper or symbol
- saved states, resume paths, configs and schemas that read a changed value
- tests, limits and generators that pin, measure or rewrite a changed file or its output
- docs, references, generated artifacts and string-keyed sites
- platform branches

For reuse candidates (helpers, utilities and types) and host conventions the change must follow, add `reuse:` or `style:` entries to `Conventions`. For each changed predicate or contract with parallel implementations, add a `parallel:` entry naming each. Each `Precedent` entry states what to copy in one clause and lists every file it touches: code, tests, docs, samples, generated artifacts and string-keyed sites. Under `Surprises`, report material facts the objective or questions missed or contradict.

## Map and budget

Use the embedded context map template below, including its source commit and tool fields. Write only your assigned map (`<repo>/fixture.context.md`), except host tool caches or indexes; edit no other file. An explorer you launch writes its assigned partial map in `<session>`.
Size this map to the request: 16,384 UTF-8 bytes is a limit, not a target (`lint run` warns above it and fails above 32,768). Compress wording, never entries or `Not covered` items.

Run no `realpath`, `git ls-tree` or `git diff`: `lint run` checks each cited path against `Commit:`. Append `(uncommitted)` to each entry that `lint run` reports as `context-uncommitted`, then rerun it.

For a scope round, use the confirmed spec's REQs and DECs as the baseline, then answer any related or unrelated planning questions the caller adds. The caller provides the confirmed spec path and the spec-phase map path when it exists. Read the spec and map; if the map is absent, use the spec alone. The caller also provides the findings of a fresh `lint run` on the spec-phase map; carry forward an entry only when no finding names it and it has no `(uncommitted)` marker, otherwise re-read the file. Dedicate the search budget to thorough discovery of refined `REQ`s, `DEC`s, local seams, callers, invariants and `Not covered` items. Write the full scope map to the phase path for its phase.

When you nest and the change touches a shared contract, schema or predicate with consumers in several areas, assign one explorer the objective and the covered paths, not the findings, to report surfaces absent from them.

Assign each explorer a partial map path in the session directory `<session>`. Consolidate the partial maps into the one phase map at `<repo>/fixture.context.md`; keep partial maps as evidence.

## Reply

After you write the map, run `node "<skill-root>/scripts/dispatch.ts" lint run "<repo>/fixture.context.md" --session "<session>"` and fix every reported defect before returning. Reply with only these fields, in this order, because the caller reads nothing else:

- the map path
- the lint status
- the counts of `Surprises` and `Not covered` entries
- only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines `Dispatch friction: <rule>; <what happened>; <cost>`, with no user source or absolute path
- the model and tokens of each explorer you launched, or `unavailable`
- for a scope round with a spec-phase map: the entries added, corrected and removed and new `Surprises`, or "no material delta"

Each explorer you launch replies with its partial-map path and the same counts, and runs no map lint, because you lint the consolidated map once.

## Context map template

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
- Commit is required: a bare 7–64-character hexadecimal SHA of a commit in this repository; `lint run` checks each cited path against it.
- Append `(uncommitted)` to an entry citing a path not committed and clean at Commit; it stops only `context-uncommitted`, not `context-ref-missing`.
- Conventions is optional and does not produce plan-coverage warnings.
- Mark consumers found only by text search with `(text-only)`.


## Quality

- Precedence: read in-scope host rules (`AGENTS.md`, nearest wins); host-fitted, they govern but never widen scope or write boundaries, or weaken verification or safety. This bar fills gaps.
- Evidence: false claims mislead: limit external-format claims to inspected samples; name limits. Absence needs direct evidence covering blind spots (ignored paths, dynamic dispatch), else `unverified`; unsettled claims are `not proved`.
