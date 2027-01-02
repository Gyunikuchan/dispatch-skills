# Plan review prompt block

Kind block for `review-prompt.md`.

- `<Plan Path>` — path to the attached plan.
- `<Spec Path>` — path to the settled governing spec, or `None`.
- `<Spec Hash>` — settled spec hash, or `None`.
- `<Review Scope>` — preparation-supplied scope string: `Full review` on Round 1; on a later whole-target round, `Full review — changed: <changed sections>; comparison: <sha256>` when the prior snapshot has changed sections, otherwise `Full review — comparison: <sha256>`; `Re-review round <n> (full|narrowed) — changed: <changed sections>; comparison: <prev>..<curr>` on Round <n> > 1 when sections changed, otherwise `Re-review round <n> (full|narrowed) — comparison: <prev>..<curr>`.
- `<Context Map>` — `Context Map:` bullet naming the session context map, or empty when the session has none.

## opener

Review this unimplemented plan: verify it is needed and delivers intent/design through concrete files, symbols, error behaviour, prerequisites and checks. Over-specification and speculative guards are defects.

## context

- Plan: <Plan Path>
- Spec Path: <Spec Path>
- Spec Hash: <Spec Hash><Context Map>

## against

- Standalone: every spec REQ/DEC. Increment: inherited acceptance criteria and applicable REQs (design mapping covers the rest), plus summary, criteria and task graph.
- Prioritize `intent` and `spec` (locus `§ Spec: <heading>`).

## inspection

Read the plan, named files and needed tests. Flag needless work (`intent`) when existing code/rules cover it or need is absent. Check task constraints (with rationale for non-obvious prerequisites), nested ownership, checks and the Plan standard. Flag missing decisions blocking safe implementation; flag routine writer choices only with concrete consequence.

## severity

Gaps a plan check catches deterministically (e.g. fixture updates) are `degrades`.

## locus

§ <Plan heading>

## closing

Cite existing code as `path/to/file:L<line>` in `defect`; adjacent findings use the nearest plan heading.
