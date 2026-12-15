# Grounding

Initial grounding is required for every new spec, regardless of question size.

Grounding maps the landscape around the planned decision (constraints, consumers, reuse candidates, parallel implementations, conventions and precedent) so grilling, design and planning miss no load-bearing details.

## Launch

Dispatch defines two explorer kinds: the map explorer (outputs a linted map file) and the research explorer (returns an inline cited reply within the size limit).

Launch every map explorer on the session doctor's `utility` entry (from `session init` or `session reactivate`, or `doctor run` without `--level` after a config or level change), including scope round, design increment, retry and replacement. General explorer use follows [routing](../SKILL.md#routing). Send the question-driven [explorer brief](templates/explorer-brief.md), whose per-map budget the toolkit renders from `DEFAULT_MAP_BUDGET`. Render it with the [`brief explorer`](toolkit.md#brief-explorer) action from a values file holding `objective`, `questions` and `outputPath`, or from the direct `--objective`, `--questions` and `--output-path` flags.

Launch one map explorer per grounding phase, without `--solo`: the explorer finds each phase's scope in reconnaissance and decides there whether to nest. Pass `--solo` only for a research or map topic you bounded before launch to named files below the split threshold. You may launch research explorers alongside the map explorer under routing. Follow [native slot rules](platforms.md#native-slots) and [launch](templates/dispatch-rules.md#launch).

## Scope round

After `confirm` and before authoring a standalone plan or any design, ground the confirmed scope with the same launch and explorer brief. Start with questions from the confirmed spec's REQs and DECs, then any other question the orchestrator needs to plan or design. Give the explorer the governing spec path, its `<session>/<slug>.spec.context.md` map path and that map's fresh `lint run` findings. A later phase launches a fresh map explorer when the earlier one exceeded the limit; otherwise (including an unknown token count) the host continues the retained live explorer when it can. If the spec-phase map does not exist, ground from the spec alone.

The Scope Round explorer carries forward an entry from `<session>/<slug>.spec.context.md` without re-reading it only when it meets the [explorer brief's scope-round rule](templates/explorer-brief.md#map-budget-and-output); otherwise it must re-read and re-verify the source or record it under `Not covered`. Spend the exploration budget on code-level discovery of refined `REQ`s, `DEC`s, planning-altitude test seams, callers and parallel implementations.

Write the full scope map to the plan or design path defined under [Publish](#publish). Use the [explorer brief's reply rules](templates/explorer-brief.md#map-budget-and-output). Read any delta and apply [map checks](#check-and-recover).

## Design increments

Before authoring each design increment plan, ground that increment with the same launch, using the increment's objective and questions. If the increment has `Grounding leads:`, add them as candidate questions for the explorer to verify. Earlier increments can change repository facts. Save the increment map as `<session>/<increment-slug>.plan.context.md`. Before authoring, check local seams, consumers and invariants under [map checks](#check-and-recover).

## Check and recover

Before spec bind or downstream authoring, every context map needs a passing `lint run` on its current bytes: run it unless the explorer reported a pass on those bytes. Lint checks each cited path against `Commit:` (the lead marks each `context-uncommitted` entry `(uncommitted)`), so explorers run no `realpath` or Git. Relaunch a failed, timed-out or lint-failing explorer once with the error and any lint result. For a size error, ask it to compress wording while retaining every entry and `Not covered` item. If no map survives the retry, self-ground under [Publish](#publish).

Plan and design authors whose verb guide takes context-map items take them from the spec-phase map and scope delta (the current phase map when either is absent) and apply these checks.

Treat maps as claims, not authority:

- Read only needed map sections once, never the whole scope map. Keep `Not covered` items open until checked.
- Read a checked claim's cited range; read a whole file only when a decision hinges on wording the map omits.
- Verify each load-bearing claim at source before relying on it. For a changed contract, sweep its callers (code-graph index if present, else search), then text-search each site that prints, parses or documents its output.
- Verify each `Surprise` at its ref before reporting it; resolve a verified one before planning, cite it in a spec, or add it to the governing spec's `## Open Questions`.
- When the orchestrator verifies at source that a map claim is wrong, including errors reported by reviewers, writers or explorers, it rules in every case. Before the next downstream launch, it corrects and re-lints small corrections itself in every map still read downstream, and when re-verification reading exceeds the routing offload threshold assigns a utility worker to edit and re-lint each affected map from its verified list.

After the first map of a phase, check it once for gaps: `Not covered` items, verified `Surprises`, `(text-only)` or unresolved-dispatch consumers of a changed contract, and a map size warning. A gap that could change a REQ, DEC, scope or blast radius goes to the lead explorer as a follow-up question (a research explorer when the topic is new) when its reading exceeds the routing offload threshold; read smaller gaps inline. Remaining gaps stay in `Not covered` or the spec's Open Questions.

## Publish

An explorer keeps its [write boundary](templates/dispatch-rules.md#write-boundaries) (`outputPath` or assigned partial maps), plus host tool caches under [native slots](platforms.md#native-slots); do not run a `git status` check. Reply under the [explorer brief's output rule](templates/explorer-brief.md#map-budget-and-output). The orchestrator reads `Surprises` and `Not covered` from the map file. Context-map lint is the deterministic check.

Save the initial map as `<session>/<slug>.spec.context.md`. Save a scope-round map as `<session>/<slug>.plan.context.md` or `<session>/<slug>.design.context.md`, matching the artifact it grounds.

When no map survives recovery or the host has no launch tool, self-ground with the same questions, coverage, source refs, load-bearing checks and Surprise handling; save the result at the path for its phase.
