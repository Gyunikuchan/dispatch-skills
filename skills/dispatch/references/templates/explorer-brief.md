# Explorer brief

## Objective

{{objective}}

<!-- kind: map -->
Map the landscape around the planned decision (constraints, consumers, reuse candidates, conventions and precedent) so grilling, design and planning miss no load-bearing detail.

<!-- /kind: map -->
## Questions

{{questions}}

Answer the questions, not a general survey.

<!-- nesting -->
## Limit and nesting rules
<!-- /nesting -->
<!-- solo -->
## Limit
<!-- /solo -->

Token limit for this host: {{limit}}.<!-- nesting --> Split threshold: {{splitAt}}.
<!-- /nesting --><!-- solo --> Finish the topic whole in this explorer, launch no subagent, and report any expected overrun (tokens above the limit) in your reply.
<!-- /solo -->

<!-- nesting -->
Work solo by default. Split only when expected reading exceeds the split threshold. Estimate expected reading in files and bytes using ~4 bytes per token (about 20 KB or ~5 files per ~5k tokens).

After recon, hand off only an independent sub-topic (no other shard reads its files) that saves more reading than a nested explorer's startup cost (brief, rules, recon). Use the fewest nested explorers that bring the remaining work under the split threshold, at most four.

If no independent sub-topic qualifies, coherent single-topic work stays solo past the limit: finish it whole and report the expected overrun (tokens above the limit) in your reply.

Add the per-nested-explorer model and token report (or `unavailable`) to your reply.

{{dispatchRules}}

<!-- /nesting -->
## Host rules and tools

Use repository read tools and skills named by applicable host rules (for example, a wiki reader) before the tool order below.

## Tool order

For callers and references, use the first available tool in this order, moving on when it cannot answer the question:

1. Code index
2. Language-server references
3. Text search

Mark consumers found only by text search as `(text-only)`.

<!-- kind: map -->
List unresolved dynamic dispatch under `Not covered`.

## Coverage

Cover each surface the change can break, with no entry for one it cannot reach. Coverage sets completeness, not search order. Give each surface's refs, or `Not covered — <reason>`. High-miss surfaces:

- entry points and the validation gates each new or changed input crosses
- callers of each symbol to change, and tests and fixtures that call each changed shared helper or symbol
- saved states, resume paths, configs and schemas that read a changed value
- tests, size ceilings, pin tests and generators that pin or rewrite a changed file
- docs, references, generated artifacts and string-keyed sites
- platform branches

For a template or prompt edit, trace its renderer and generated consumers into Coverage.

For reuse candidates (helpers, utilities and types) and host conventions the change must follow, add `reuse:` or `style:` entries to `Conventions`. For each changed predicate or contract with parallel implementations, add a `parallel:` entry naming each. Each `Precedent` entry states what to copy in one clause and lists every file it touches: code, tests, docs, samples, generated artifacts and string-keyed sites. Under `Surprises`, report material facts the objective or questions missed or contradict.

## Map, budget and output

Use the embedded context map template below, including its source commit and tool fields. Write only your assigned map (`{{outputPath}}`), except host tool caches or indexes; edit no other file.<!-- nesting --> A nested explorer writes its assigned partial map in `{{session}}`.<!-- /nesting -->


Keep this map within {{mapBudget}} UTF-8 bytes: `lint run` warns above it and fails above 32,768. Compress wording while retaining every entry and `Not covered` item.

Run no `realpath`, `git ls-tree` or `git diff`: `lint run` checks each cited path against `Commit:`. <!-- nesting -->The lead appends `(uncommitted)` to each entry that its `lint run` on the consolidated map reports as `context-uncommitted`, then reruns it.
<!-- /nesting --><!-- solo -->Append `(uncommitted)` to each entry that `lint run` reports as `context-uncommitted`, then rerun it.
<!-- /solo -->

<!-- phase: scope -->
For a scope round, use the confirmed spec's REQs and DECs as the baseline, then answer any related or unrelated planning questions the caller adds. The caller provides the confirmed spec path and the spec-phase map path when it exists. Read the spec and map; if the map is absent, use the spec alone. The caller also provides the findings of a fresh `lint run` on the spec-phase map; carry forward an entry only when no finding names it and it has no `(uncommitted)` marker, otherwise re-read the file. Dedicate the search budget to thorough discovery of refined `REQ`s, `DEC`s, local seams, callers, invariants and `Not covered` items. Write the full scope map to the phase path for its phase.

<!-- /phase: scope -->
<!-- nesting -->
When you nest and the change touches a shared contract, schema or predicate with consumers in several areas, assign one nested explorer the objective and the covered paths, not the findings, to report surfaces absent from them.

Assign each nested explorer a partial map path in the session directory `{{session}}`. Consolidate the partial maps into the one phase map at `{{outputPath}}`; keep partial maps as evidence.

<!-- /nesting -->
After <!-- nesting -->the lead writes the consolidated map<!-- /nesting --><!-- solo -->you write the map<!-- /solo --> at `{{outputPath}}`, run `node "{{cliPath}}" lint run "{{outputPath}}" --session "{{session}}"` and fix every reported defect before returning. Reply only with its path, lint status, counts of `Surprises` and `Not covered` entries, and any expected overrun.<!-- nesting --> Nested map explorers reply only with their assigned partial-map path and counts, and run no map lint.<!-- /nesting -->

<!-- phase: scope -->
When the spec-phase map exists, also add to the reply the entries added, corrected and removed and new `Surprises`; “no material delta” is valid.
<!-- /phase: scope -->

## Context map template

{{contextMapTemplate}}
<!-- /kind: map -->
<!-- kind: research -->
## Research output and budget

Write no files. Reply inline with a distilled answer and cited sources within {{replyLimit}} UTF-8 bytes; use no prescribed format. List any unread remainder and unresolved dynamic dispatch as open items.
<!-- nesting -->

When nesting: each nested explorer replies inline to the lead within {{replyLimit}} UTF-8 bytes. The lead consolidates the nested replies into its one reply within the {{replyLimit}} UTF-8 byte limit and preserves their citations.
<!-- /nesting -->
<!-- /kind: research -->

## Quality

{{quality}}
