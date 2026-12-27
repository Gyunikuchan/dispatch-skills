# Grounding

The [base layer](../SKILL.md#base-orchestrator-layer) owns when to ground and when grounding ends. This file owns how.

## Phases

Each phase uses one map explorer. Its linted map survives compaction, shows staleness through `Commit:` and feeds the next phase. Research explorers may run beside it on independent topics, replying inline. Earlier grounding can replace the request phase or narrow it to missing or stale questions; later phases always run before the authoring they serve. `<slug>` is a short kebab-case name that you choose once for all the request's artifacts.

| Phase | When | Questions from | Map in `<session>/` |
| --- | --- | --- | --- |
| Request | Every run, unless replaced | The request | `<slug>.spec.context.md` |
| Scope round | After `confirm`, before any plan or design except an increment plan | The confirmed spec's REQs and DECs, then planning needs | `<slug>.plan.context.md` or `<slug>.design.context.md` |
| Increment | Before each increment plan, because earlier increments change repo facts | Objective, local seams, consumers, invariants, and `Grounding leads:`; for `I01`, pass the fresh design map so the explorer drills into task seams instead of repeating broad discovery | `<increment-slug>.plan.context.md` |

## Launch

- **Brief and tier:** Render the [explorer brief](templates/explorer-brief.md) with `brief explorer` at the [phase](#phases) map path and launch it on `doctor run`'s `utility` entry (rerun `doctor run` only after a config change, because level never changes `utility`).
- **Scope and questions:** Omit `--solo` so the explorer decides whether to nest, unless named files within `readingBudget` already bound the topic. Frame each question around the decision it changes so the explorer knows when to stop.
- **Carry context forward:** Name the spec and any prior map (with fresh `lint run` findings) in the objective, and tell a narrowed request phase to keep valid entries. Start each later phase fresh because the prior map already carries its findings; continue a retained explorer only for same-phase follow-ups within `context-limit` tokens.
- **Retry:** Relaunch a failed, timed-out, or lint-failing explorer once with its error and lint output; if no map lands after the retry, write it yourself to the same brief and path.

## Check and recover

A map is a lead, not evidence, so verify at source whatever a decision rests on.

- Rely on a map only after `lint run` passes on its current bytes; run it unless the explorer reported that pass. Its `Commit:` already shows staleness, so add no `git status` check.
- Read `Surprises` and `Not covered` first, then the sections you need. Plan and design authors read the current phase map directly.
- Verify each load-bearing claim and `Surprise` at its cited range before reporting or relying on it. For a changed contract, sweep its callers (code-graph index if present, else search) and text-search each site that prints, parses or documents its output, since a map's list can be partial.
- Resolve a verified `Surprise` before planning, cite it in a spec, or add it to the governing spec's `## Open Questions`.
- Close each gap that could change the answer, a REQ, a DEC, the scope or the blast radius (`Not covered` items, `(text-only)` or unresolved-dispatch consumers of a changed contract, a map size warning): inline, or, when [routing](../SKILL.md#routing) favors a launch, as a follow-up to the explorer lead or to a research explorer for a new topic. Leave other gaps in `Not covered` or Open Questions.
- When you verify that a map claim is wrong, whoever reported it, rule on it and correct and re-lint every map still read downstream before the next launch, keeping the changed path cited in each entry that lists consumers ([field notes](templates/context-map.md#field-notes)); when [routing](../SKILL.md#routing) favors a launch, assign a utility worker to do so from your verified list.
