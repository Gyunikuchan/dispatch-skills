# Grounding

The [base layer](../SKILL.md#base-orchestrator-layer) owns when to ground and when grounding ends.

## Phases

Each phase uses one map explorer, whose linted map survives compaction and feeds the next. Earlier grounding can replace the request phase or narrow it to open or stale questions; later phases always run before the authoring they serve. `<slug>` is one short kebab-case name for all the request's artifacts.

| Phase | When | Questions from | Map in `<session>/` |
| --- | --- | --- | --- |
| Request | Every run, unless replaced | The request | `<slug>.spec.context.md` |
| Scope round | For a plan or design, not an increment plan: in the turn that asks to confirm the spec, or before authoring when it is already confirmed | The spec's REQs and DECs, then planning needs | `<slug>.plan.context.md` or `<slug>.design.context.md` |
| Increment | Before each increment plan, because earlier increments change repo facts | Objective, local seams, consumers, invariants, and `Grounding leads:`; for `I01`, pass the fresh design map so the explorer drills into task seams without repeating broad discovery | `<increment-slug>.plan.context.md` |

The scope explorer works while the user reads the spec, but plan and design authoring wait for the recorded `confirm` and a map checked against the confirmed spec. When the reply changes a REQ, a DEC or the scope, continue that explorer with the changed items to correct and lint the map; relaunch the round when most of its questions are moot. A wording change leaves the map valid.

## Launch

- **Brief:** Render the [explorer brief](templates/explorer-brief.md) with `brief explorer` at the [phase](#phases) map path and launch it on the `utility` tier.
- **Scope and questions:** Omit `--solo` so the explorer decides whether to nest, unless named files within `readingBudget` bound the topic. Frame each question around the decision it changes, so the explorer can stop.
- **Independent topics:** If their named sources together exceed `readingBudget`, launch with the map explorer one research explorer per further topic, as an overloaded explorer can miss one.
- **Context:** Name the spec and any prior map (with fresh `lint run` findings) in the objective; a narrowed request phase keeps valid entries. Start each later phase fresh, as the prior map carries its findings; continue a retained explorer only for same-phase follow-ups within `context-limit` tokens.
- **Retry:** Relaunch a failed, timed-out or lint-failing explorer once with its error and lint output; if no map lands, write it yourself to the same brief and path.

## Check and recover

A map is a lead, not evidence.

- Rely on a map only after `lint run` passes on its current bytes; run it unless the explorer reported the pass. `Commit:` shows staleness, so skip `git status`.
- Read `Surprises` and `Not covered` first, then the sections you need.
- Verify at its cited range each `Surprise` and each claim you report or decide on. Lists can be partial, so for a changed contract sweep every caller (code-graph index if present, else search) and text-search each site that prints, parses or documents its output.
- Reproduce a reported defect on its real input before stating its cause: an app's own message or log is a claim, not the cause. If you cannot do so safely, call the cause unconfirmed and say why.
- Resolve a verified `Surprise` before planning, cite it in the spec or add it to its `## Open Questions`.
- Close each gap that could change the answer, scope or blast radius (`Not covered` items, `(text-only)` or unresolved-dispatch consumers of a changed contract, a map size warning) inline or, when [routing](../SKILL.md#routing) favors a launch, through the explorer lead or a research explorer. Leave other gaps in `Not covered` or Open Questions.
- Before the next launch, correct and re-lint every map still read downstream that holds a claim you verified as wrong, keeping each consumer entry's changed path ([field notes](templates/context-map.md#field-notes)).
