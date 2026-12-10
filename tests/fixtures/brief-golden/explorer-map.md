# Explorer brief

## Objective

Map the fixture area before planning.

Map the landscape around the planned decision (constraints, consumers, reuse candidates, conventions and precedent) so grilling, design and planning do not miss load-bearing details.

## Questions

Which module owns the fixture state?
Who consumes it?

Answer the questions, not a general survey.

## Limit and nesting rules

Token limit for this host: 150,000 tokens. Split threshold: 112,500 tokens.

Work solo by default. Split only when expected reading exceeds the split threshold. Estimate expected reading in files and bytes using ~4 bytes per token (about 20 KB or ~5 files per ~5k tokens).

After recon, hand off only an independent sub-topic (no other shard reads its files) that saves more reading than a nested explorer's startup cost (brief, rules, recon), such as one part of a very large topic. Use the fewest nested explorers that bring the remaining work under the split threshold, at most four.

If no independent sub-topic qualifies, coherent single-topic work stays solo past the limit: finish it whole and report the expected overrun (tokens above the limit) in your reply.

Add the per-nested-explorer model and token report (or `unavailable`) to your reply.

## Launch

Give each subagent a self-contained brief: objective, decisions, constraints, current state, next action and required evidence, with paths resolved and owned paths named for the recipient; never repeat workspace rule files.

Utility tier for this host — launch: model claude-haiku-5-5, effort medium. Launch every subagent exactly this way: if one fails, continue it or launch the next model the user configured for cost and capability; never substitute or inherit.

## Await and continue

Await completion notices; never poll status, reread outputs or sleep-loop while work runs.

## Replies and fallback

Treat replies as claims and verify load-bearing claims at source.

Only when you have no tool to launch a subagent, do the work yourself and say so in your reply.

## Lead explorers

An explorer launched by the orchestrator or a child orchestrator is a lead and may nest one level; a nested explorer launches nothing.

## Claude Code

### Launch

Set the Agent tool's `model` and `effort` from the launch line; omit `effort` when the line says `no effort set`.

## Host rules and tools

Use repository read tools and skills named by applicable host rules (for example, a wiki reader) before the tool order below.

## Tool order

For callers and references, use the first available tool in this order, moving on when it cannot answer the question:

1. Code index
2. Language-server references
3. Text search

Mark consumers found only by text search as `(text-only)`.

List unresolved dynamic dispatch under `Not covered`.

## Coverage checklist

Complete every item; the checklist is the completeness contract, not a search order. For each item, give refs or `Not covered — <reason>`:

- entry points
- validation gates each new or changed input crosses
- callers of each symbol to change
- callers and impacted tests of each changed shared helper
- saved states, resume paths and callers that read a changed value
- tests
- docs and references
- config and schema
- generated artifacts
- string-keyed sites
- platform branches

For a template or prompt edit, trace its renderer and generated consumers; cite them in the `callers` and `generated` coverage entries.

For reuse candidates (helpers, utilities and types) and host conventions the change must follow, add `reuse:` or `style:` entries to `Conventions`. For each changed predicate or contract with parallel implementations, add a `parallel:` entry naming each one. Each `Precedent` entry states what to copy in one clause and lists every file it touches: code, tests, docs, samples, generated artifacts and string-keyed sites. Under `Surprises`, report material facts the objective or questions missed or contradict.

## Map, budget and output

Use the embedded context map template below, including its source commit and tool fields. Write only your assigned map (`<repo>/fixture.context.md`), except host tool caches or indexes; edit no other file. A nested explorer writes its assigned partial map in `<session>`.

Keep this map within 16,384 UTF-8 bytes. If it exceeds the budget, compress wording while retaining every entry and `Not covered` item.

When inspecting a file for a pre-spec map (`Commit: <sha>`), resolve any symlinked path with `realpath` and require the result inside the repository root. Check the cited path and its resolved target path: `git ls-tree <sha> -- <path>` lists the path and `git diff --name-only <sha> -- <path>` is empty. Mark any untracked, ignored, out-of-repository symlink or dirty cited path `(uncommitted)`.

For a scope round, use the confirmed spec's REQs and DECs as the baseline, then answer any related or unrelated planning questions the caller adds. The caller provides the confirmed spec path and the spec-phase map path when it exists. Read the spec and map; if the map is absent, use the spec alone. Carry forward an entry from the spec-phase map only when its recorded `Commit: <sha>` is present and every cited and resolved target path passes the cited-path check above; otherwise re-read the file. Dedicate the search budget to thorough discovery of refined `REQ`s, `DEC`s, local seams, callers, invariants and `Not covered` items. Write the full scope map to the phase path for its phase.

When you nest and the change touches a shared contract, schema or predicate with consumers in several areas, assign one nested explorer the objective and the covered paths, not the findings, to report surfaces absent from them.

Assign each nested explorer a partial map path in the session directory `<session>`. Consolidate the partial maps into the one phase map at `<repo>/fixture.context.md` within 16,384 UTF-8 bytes; keep partial maps as evidence.

After the lead writes the consolidated map at `<repo>/fixture.context.md`, run `node <skill-root>/scripts/dispatch.ts lint run <repo>/fixture.context.md --session <session>` and fix every reported defect before returning. Reply only with its path, lint status, counts of `Surprises` and `Not covered` entries, and any expected overrun. Nested map explorers reply only with their assigned partial-map path and counts, and run no map lint.
When the spec-phase map exists, also add to the reply the entries added, corrected and removed and new `Surprises`; “no material delta” is valid.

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

- entry-points: `path:line`[, …] | not covered — <reason>
- validation-gates | callers | helper-callers | saved-states | tests | docs | config | generated | string-keys | platform-branches: (same form)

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

- Every backticked ref is a repository-relative file path with forward slashes and optional `:line` or `:start-end`; never a bare filename, bare `:line`, directory or non-path token. Map, Flow, Invariant, Surprise and Conventions entries need line refs. Coverage and Precedent may use path-only refs.
- Quote invariant source text verbatim inside double quotes. Lint compares whitespace-normalised text within the cited range.
- Commit is optional; when present, use a bare 7–64-character hexadecimal SHA.
- Use plain text before the — separator in Precedent and Conventions entries, including symbol names and dotted helpers; reserve backticks for repository refs.
- Conventions is optional and does not produce plan-coverage warnings.
- Mark consumers found only by text search with `(text-only)`.


## Quality

- Host rule files: before judging or editing, find every file that sets conventions for in-scope paths (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`, linked style guides, nested copies in scope; nearest wins); read applicable rules, skipping linter/formatter/type-checker-enforced checks.
- Precedence: Applicable host rule files govern first; this bar supplements them where they are silent and yields where they conflict, and preference applies only where both are silent. Host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, exhaustive listing); else mark it unverified.
