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

Render the [explorer brief](templates/explorer-brief.md) with `brief explorer` and launch it on the `utility` entry of the session doctor (`doctor run` without `--level` after a config or level change). Omit `--solo` for a map unless you bounded its topic to named files below the split threshold: the explorer finds the scope in reconnaissance and decides there whether to nest. Name in the objective the spec and any earlier map with its fresh `lint run` findings, and tell a narrowed request phase to keep each map entry that still holds. Continue the retained explorer for a later phase unless it exceeded its limit.

Relaunch a failed, timed-out or lint-failing explorer once with the error and any lint result; for a size error, ask it to compress wording and keep every entry. With no launch tool, or no map after the retry, ground yourself to the same brief and save the map at its phase path.

## Check and recover

A map needs a passing `lint run` on its current bytes before you rely on it; run it unless the explorer reported that pass, and add no `git status` check. Treat maps as claims, not authority:

- Read only needed map sections once, never the whole scope map; `Surprises` and `Not covered` are always needed. Plan and design authors take items from the request map and the scope delta, or from the current phase map when either is absent.
- Verify each load-bearing claim and `Surprise` at its cited range before reporting or relying on it; read a whole file only when a decision hinges on wording the map omits. For a changed contract, sweep its callers (code-graph index if present, else search), then text-search each site that prints, parses or documents its output.
- Resolve a verified `Surprise` before planning, cite it in a spec, or add it to the governing spec's `## Open Questions`.
- Close each gap that could change the answer, a REQ, a DEC, the scope or the blast radius (`Not covered` items, `(text-only)` or unresolved-dispatch consumers of a changed contract, a map size warning): inline, or above the [routing](../SKILL.md#routing) threshold as a follow-up to the lead explorer, or to a research explorer for a new topic. Leave other gaps in `Not covered` or Open Questions.
- When you verify that a map claim is wrong, whoever reported it, rule on it and correct and re-lint every map still read downstream before the next launch; above the routing threshold, assign a utility worker to do so from your verified list.
