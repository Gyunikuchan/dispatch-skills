# Plan review prompt block

Kind block for `review-prompt.md`.

- `<Plan Path>` — path to the attached plan.
- `<Spec Path>` — path to the settled governing spec, or `None`.
- `<Spec Hash>` — settled spec hash, or `None`.
- `<Review Scope>` — preparation-supplied scope string: `Full review` on Round 1; on a later whole-target round, `Full review — changed: <changed sections>; comparison: <sha256>` when the prior snapshot has changed sections, otherwise `Full review — comparison: <sha256>`; `Re-review round <n> (full|narrowed) — changed: <changed sections>; comparison: <prev>..<curr>` on Round <n> > 1 when sections changed, otherwise `Re-review round <n> (full|narrowed) — comparison: <prev>..<curr>`.
- `<Context Map>` — `Context Map:` bullet naming the session context map, or empty when the session has none.

## opener

Review this unimplemented plan rigorously and in proportion: verify that it is needed and delivers the user's intent or design increment through concrete files and symbols, error behavior, prerequisite evidence and exact checks. Over-specification and speculative guards are defects.

## context

- Plan: <Plan Path>
- Spec Path: <Spec Path>
- Spec Hash: <Spec Hash><Context Map>

## against

- Governing targets: every spec REQ and DEC for a standalone plan, or inherited acceptance criteria and applicable REQs for an increment plan (using the approved design's increment mapping for remaining coverage), plus the plan summary, success criteria and task graph.
- A user quote stating intent outranks the spec's paraphrase; prioritize `intent` and `spec` (locus `§ Spec: <heading>`) over other tags.

## inspection

Read the plan, its named files and tests needed to verify a claim. Report needless work (`intent`): source evidence unweighed in the spec shows existing code or rules covering it, or no real need. Check task constraints (with rationale for non-obvious prerequisites), nested file ownership and the plan's checks, and judge the plan against its Plan standard. Report a missing decision that prevents safe implementation, and a routine writer choice only with a concrete consequence (failed criterion, broken invariant or ownership conflict).

## severity

A gap that the plan's checks would surface deterministically in implementation (a fixture update, a test assertion) is `degrades`.

## locus

§ <Plan heading>

## closing

Cite existing code as `path/to/file:L<line>` inside `defect`; an adjacent finding uses the nearest plan heading as locus.
