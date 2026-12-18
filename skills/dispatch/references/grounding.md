# Grounding

The [base layer](../SKILL.md#base-orchestrator-layer) owns when to ground and when grounding ends. This file owns how.

## Phases

Each phase uses one map explorer. Its linted map survives compaction, shows staleness through its `Commit:` and feeds the next phase. Research explorers may run beside it on independent topics and reply inline. Earlier grounding can replace the request phase, or narrow it to the missing or stale questions; the other phases always run before the authoring they serve.

| Phase | When | Questions from | Map in `<session>/` |
| --- | --- | --- | --- |
| Request | Every run, unless earlier grounding replaces it | The request | `<slug>.spec.context.md` |
| Scope round | After `confirm`, before authoring any plan or design except an increment plan | The confirmed spec's REQs and DECs, then planning needs | `<slug>.plan.context.md` or `<slug>.design.context.md` |
| Increment | Before authoring each increment plan, because earlier increments change repository facts | The increment's objective, its local seams, consumers and invariants, and any `Grounding leads:` to verify | `<increment-slug>.plan.context.md` |

## Launch

Render the [explorer brief](templates/explorer-brief.md) with `brief explorer` at its [phase](#phases) map path and launch it on the `utility` entry of the session doctor. Rerun `doctor run` only after a config change, because the level never changes that entry. The explorer scopes in reconnaissance and decides there whether to nest, so a map brief omits `--solo` unless named files below the split threshold already bound its topic. Name in the objective the spec and any earlier map with its fresh `lint run` findings, and tell a narrowed request phase to keep each map entry that still holds. Continue the retained explorer for a later phase unless it exceeded its limit.

Relaunch a failed, timed-out or lint-failing explorer once with its error and lint result; for a size error, ask it to compress wording and keep every entry. With no map after the retry, write it yourself to the same brief and path.

## Check and recover

A map needs a passing `lint run` on its current bytes before you rely on it; run it unless the explorer reported that pass. The map's `Commit:` already shows staleness, so add no `git status` check. Treat maps as claims, not authority:

- Read only the needed map sections, each once; `Surprises` and `Not covered` are always needed. Plan and design authors read the current phase map directly.
- Verify each load-bearing claim and `Surprise` at its cited range before reporting or relying on it; read a whole file only when a decision hinges on wording the map omits. For a changed contract, sweep its callers (code-graph index if present, else search), then text-search each site that prints, parses or documents its output.
- Resolve a verified `Surprise` before planning, cite it in a spec, or add it to the governing spec's `## Open Questions`.
- Close each gap that could change the answer, a REQ, a DEC, the scope or the blast radius (`Not covered` items, `(text-only)` or unresolved-dispatch consumers of a changed contract, a map size warning): inline, or, when [routing](../SKILL.md#routing) favors a launch, as a follow-up to the explorer lead or to a research explorer for a new topic. Leave other gaps in `Not covered` or Open Questions.
- When you verify that a map claim is wrong, whoever reported it, rule on it and correct and re-lint every map still read downstream before the next launch; when [routing](../SKILL.md#routing) favors a launch, assign a utility worker to do so from your verified list.
