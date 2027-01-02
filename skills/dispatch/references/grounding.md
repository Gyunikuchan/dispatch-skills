# Grounding

The [base layer](../SKILL.md#base-orchestrator-layer) governs when grounding starts and ends.

## Phases

Each phase runs one map explorer whose linted map survives compaction and feeds the next. Earlier grounding can replace or narrow the request phase; later phases always run before their authoring step. `<slug>` is one short kebab-case name across the request's artifacts.

| Phase | When | Questions from | Map in `<session>/` |
| --- | --- | --- | --- |
| Request | Every run, unless replaced | The request | `<slug>.spec.context.md` |
| Scope round | Plan or design (not increment plan): in the spec-confirm turn, or before authoring if confirmed | REQs, DECs, planning needs | `<slug>.plan.context.md` or `<slug>.design.context.md` |
| Increment | Before each increment plan (prior increments shift repo facts) | Objective, local seams, consumers, invariants, `Grounding leads:` (for `I01`, pass the fresh design map to drill into task seams) | `<increment-slug>.plan.context.md` |

The scope explorer runs while the user reads the spec; authoring waits for recorded `confirm` and a map checked against the confirmed spec. If the reply changes a REQ, DEC, or scope, continue that explorer to correct and re-lint the map (relaunch if most questions are moot). Wording edits leave the map valid.

## Launch

- **Brief:** Render [explorer brief](templates/explorer-brief.md) via `brief explorer` at the [phase](#phases) map path; launch on `utility`.
- **Scope and questions:** Omit `--solo` so the explorer decides whether to nest, unless named files within `readingBudget` bound the topic. Frame each question around the decision it changes so the explorer knows when to stop.
- **Independent topics:** When named sources exceed `readingBudget`, launch one research explorer per further topic alongside the map explorer so none is missed.
- **Context:** Name the spec and any prior map (with fresh `lint run` findings) in the objective; narrowed request phases keep valid entries. Start later phases fresh (prior maps carry their findings); continue a retained explorer only for same-phase follow-ups within `context-limit` tokens.
- **Retry:** Relaunch a failed, timed-out, or lint-failing explorer once with its error and lint output; if no map lands, write it yourself to the same brief and path.

## Check and recover

A map is a lead, not evidence.

- Rely on a map only once `lint run` passes on its current bytes (run it unless the explorer reported a pass). `Commit:` shows staleness; skip `git status`.
- Read `Surprises` and `Not covered` first, then needed sections.
- Verify each `Surprise` and decision-bearing claim at its cited range. For changed contracts, sweep all callers (code-graph index if present, else search) and sites printing, parsing, or documenting output.
- Reproduce reported defects on real input before stating a cause; app messages or logs are claims. If unsafe to reproduce, mark the cause unconfirmed and say why.
- Resolve verified `Surprises` before planning (cite in spec or add to `## Open Questions`).
- Close gaps affecting the answer, scope, or blast radius (`Not covered`, `(text-only)` or unresolved-dispatch consumers of changed contracts, size warnings) inline or, when [routing](../SKILL.md#routing) favors it, via the explorer lead or a research explorer. Leave other gaps in `Not covered` or Open Questions.
- Before the next launch, correct and re-lint any downstream map carrying a disproved claim, keeping each consumer entry's changed path ([field notes](templates/context-map.md#field-notes)).
