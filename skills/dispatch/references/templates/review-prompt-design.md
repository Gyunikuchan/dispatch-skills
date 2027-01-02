# Design review prompt block

Kind block for `review-prompt.md`.

- `<Design Path>` — path to the attached technical design.
- `<Spec Path>` — path to the settled governing spec, or `None`.
- `<Spec Hash>` — settled spec hash, or `None`.
- `<Review Scope>` — preparation-supplied scope string: `Full review` on Round 1; on a later whole-target round, `Full review — changed: <changed sections>; comparison: <sha256>` when the prior snapshot has changed sections, otherwise `Full review — comparison: <sha256>`; `Re-review round <n> (full|narrowed) — changed: <changed sections>; comparison: <prev>..<curr>` on Round <n> > 1 when sections changed, otherwise `Re-review round <n> (full|narrowed) — comparison: <prev>..<curr>`.
- `<Context Map>` — `Context Map:` bullet naming the session context map, or empty when the session has none.

## opener

Review the design: verify its premise, architecture and increment feasibility serve intent; bloat is a defect.

## context

- Design: <Design Path>
- Spec Path: <Spec Path>
- Spec Hash: <Spec Hash><Context Map>

## against

- Every spec REQ/DEC, the design and its per-increment acceptance criteria.
- Prioritize `intent` and `spec` (locus `§ Spec: <heading>`).

## inspection

Read the design and repository contracts needed to verify claims. `Grounding leads:` are advisory: flag only conflicts with binding REQs, DECs or invariants, or known dead ends.

## severity

Feasibility and architectural contract defects are `blocks`. Plan-level mechanics decidable during increment planning are out of altitude.

## locus

§ <Design heading>

## closing

Cite existing code as `path/to/file:L<line>` in `defect`; adjacent findings use the nearest design heading.
