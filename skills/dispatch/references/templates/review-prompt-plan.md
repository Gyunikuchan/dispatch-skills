# Plan review prompt block

Kind block for `review-prompt.md`.

- `<Plan Path>` — path to the attached plan.
- `<Spec Path>` — path to the settled governing spec, or `None`.
- `<Spec Hash>` — settled spec hash, or `None`.
- `<Review Scope>` — preparation-supplied scope string: `Full review` on Round 1; on a later whole-target round, `Full review — changed: <changed sections>; comparison: <sha256>` when the prior snapshot has changed sections, otherwise `Full review — comparison: <sha256>`; `Re-review round <n> (full|narrowed) — changed: <changed sections>; comparison: <prev>..<curr>` on Round <n> > 1 when sections changed, otherwise `Re-review round <n> (full|narrowed) — comparison: <prev>..<curr>`.
- `<Context Map>` — `Context Map:` bullet naming the session context map, or empty when the session has none.

## opener

Review this unimplemented plan rigorously and in proportion: verify its premise and that it delivers the user's intent and requested features or design increment through concrete files and symbols, step order, error behavior, prerequisite evidence, exact checks and bounded blast radius. Over-specification and speculative guards are defects.

## context

- Plan: <Plan Path>
- Spec Path: <Spec Path>
- Spec Hash: <Spec Hash><Context Map>

## against

- Governing targets: every spec REQ and DEC for a standalone plan; inherited acceptance criteria and applicable REQs for an increment plan, using the approved design's increment mapping to check remaining coverage.
- Judge those targets with the quality criteria below; a user quote that states intent outranks the spec's paraphrase. Report unmet or contradicted intent as `intent` and a governing-spec text defect as `spec` (locus `§ Spec: <heading>`), before other tags.
- The plan summary, success criteria and task graph.

## inspection

Read the authoritative plan, its named files and the tests needed to verify a claim. Check task constraints (with rationale for non-obvious prerequisites), nested file ownership and the plan's checks, and judge the plan against its Plan standard. Report a missing decision that prevents safe implementation, and a routine writer choice only with a concrete consequence (failed criterion, broken invariant or ownership conflict).

## severity

`blocks`: the plan as written cannot deliver its outcome or breaks a binding constraint. A gap that the plan's checks would surface deterministically in implementation (a fixture update, a test assertion) is `degrades`.

## locus

§ <Plan heading>

## closing

Cite existing code as `path/to/file:L<line>` inside `defect`; an adjacent finding uses the nearest plan heading as locus.
