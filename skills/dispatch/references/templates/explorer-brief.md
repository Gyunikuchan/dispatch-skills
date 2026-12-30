# Explorer brief

<!-- nesting -->
You are the explorer lead, unless an explorer lead launched you.

<!-- /nesting -->
## Objective

{{objective}}

<!-- kind: map -->
Map what surrounds the request (constraints, consumers, reuse candidates, conventions and precedent) so that no load-bearing detail is missed.

<!-- /kind: map -->
## Questions

{{questions}}

<!-- kind: map -->
Answer them in the map. They set the scope, and the Coverage section adds the surfaces that the request can reach.
<!-- /kind: map -->
<!-- kind: research -->
Answer the questions, not a general survey.
<!-- /kind: research -->

<!-- nesting -->
## Limit and nesting rules
<!-- /nesting -->
<!-- solo -->
## Limit
<!-- /solo -->

<!-- solo -->
Finish the topic whole in this explorer, however much you read, and launch no subagent.
<!-- /solo -->

<!-- nesting -->
Split threshold for this host: {{budget}}. It is no reading limit: finish the topic whole, even past it.

Work solo by default. Add up the file and command output you expect to read; look for a split only above the threshold.

After recon, hand off only an independent sub-topic (no other shard reads its files) that saves more reading than an explorer's startup cost (brief, rules, recon). Use the fewest explorers that bring the remaining reading below the threshold, at most four, as each adds claims to verify.

If none qualifies, stay solo.

{{dispatchRules}}

<!-- /nesting -->
## Host rules and tools

Use repository read tools and skills named by applicable host rules (for example, a wiki reader) before the tool order below.

## Tool order

For callers and references, use the first available tool in this order, moving on when it cannot answer the question:

1. Code index
2. Language-server references
3. Text search

<!-- kind: research -->
Mark text-search-only consumers `(text-only)`.

<!-- /kind: research -->
<!-- kind: map -->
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

Use the embedded context map template below, including its source commit and tool fields. Write only your assigned map (`{{outputPath}}`), host tool caches or indexes, and tool output that you direct by absolute path to `{{session}}/.state/scratch/`; edit no other file.<!-- nesting --> An explorer you launch writes its assigned partial map in `{{session}}`.<!-- /nesting -->

Size this map to the request: {{mapBudget}} UTF-8 bytes is a budget, not a target (`lint run` warns above it). Compress wording, never entries or `Not covered` items.

<!-- phase: scope -->
For a scope round, use the REQs and DECs of the spec sent for confirmation as the baseline, then answer any related or unrelated planning questions the caller adds. The caller provides that spec path and the spec-phase map path when it exists. Read the spec and map; if the map is absent, use the spec alone. The caller also provides the findings of a fresh `lint run` on the spec-phase map; carry forward an entry only when no finding names it and it has no `(uncommitted)` marker, otherwise re-read the file. Dedicate the search budget to thorough discovery of refined `REQ`s, `DEC`s, local seams, callers, invariants and `Not covered` items. Write the full scope map to your assigned path. When the caller later sends changed spec items, correct the map for them and lint it again.

<!-- /phase: scope -->
<!-- nesting -->
When you nest and the change touches a shared contract, schema or predicate with consumers in several areas, assign one explorer the objective and the covered paths, not the findings, to report surfaces absent from them.

Assign each explorer a partial map path in the session directory `{{session}}` and an agent type that can write files. Consolidate the partial maps into the one phase map at `{{outputPath}}`; keep partial maps as evidence.

<!-- /nesting -->
## Reply

After you write the map, run `node "{{cliPath}}" lint run "{{outputPath}}" --session "{{session}}" --fix`. `--fix` completes short file references; fix every defect that is still reported before returning. Reply with only these fields, in this order, because the caller reads nothing else:

- the map path
- the lint status
- the counts of `Surprises` and `Not covered` entries{{friction}}
<!-- nesting -->
- the model and tokens of each explorer you launched, or `unavailable`
<!-- /nesting -->
<!-- phase: scope -->
- for a scope round with a spec-phase map: the entries added, corrected and removed and new `Surprises`, or "no material delta"
<!-- /phase: scope -->
<!-- nesting -->

Each explorer you launch replies with its partial-map path and the same counts, and runs no map lint, because you lint the consolidated map once.
<!-- /nesting -->

## Context map template

{{contextMapTemplate}}
<!-- /kind: map -->
<!-- kind: research -->
## Reply

Write no files. Reply inline within {{replyLimit}} UTF-8 bytes, because the caller reads nothing else. Include:

- the distilled answer
- the cited sources
- open items: what you did not read or settle, and why; for each item reported not found, where you searched; unresolved dynamic dispatch{{friction}}
<!-- nesting -->
- the model and tokens of each explorer you launched, or `unavailable`

Each explorer you launch replies inline to you within the same limit. Consolidate their replies into your one reply and preserve their citations.
<!-- /nesting -->
<!-- /kind: research -->

## Quality

{{quality}}
