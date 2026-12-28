# Spec authoring

Read when a verb needs a new spec.

## Resolve and author

Follow a supplied plan or design's Parent pins to the governing spec (an increment plan follows its design), else reuse the single session spec. An explicit review spec must agree with settled governing intent. Investigate ambiguity before selecting a file.

| Verb | Steps |
| --- | --- |
| `plan`, `design`, or an `implement` that authors its plan or design | 1 to 4 |
| Plan or design review | 1, 3 and 4, because `review run` refuses an unconfirmed spec |
| Other `review`, and `verify` | 1 and 3: the spec only judges, so no critique or gate |

Because the user's attention is scarce, ask all open questions in as few exchanges as possible, through `grilling` when the host has it, and record each answer with its quote.

1. **Ground** as the [base layer](../SKILL.md#base-orchestrator-layer) rules, before you refine intent.
2. **Critique.** Test the request before its details, because detailed questions built on a wrong premise are wasted.
   - **`grilling`:** when a decision is open after grounding, invoke it by name, at any level, before you show an option or write the spec; options shown outside it do not replace it. Run the critique through it as premise questions, each with a recommended answer unless it asks the why, until they settle. Take facts from maps or explorers, not grilling subagents, and put its output in the spec. With no open decision there is no round. Without the skill, or with no round, Confirm carries the critique, grounded check, approach default and self-check questions; the user can still opt into `grilling`.
   - **Premise:** check it against grounded facts: current behaviour, touched surface, verified Surprises (right problem or symptom), observed fault cost and how often it recurs, a simpler path or existing mechanism, independent subsystems to trim or split, dependencies, compatibility and user-gate effects. Open the first exchange with a brief restatement and those facts, stating in one line that the premise holds, and why, unless a materially better path exists.
   - **Why:** when the request states none and grounding cannot infer it, ask it first and alone, as one open question with no recommendation (under `grilling`, its first question), because no trade-off is judgeable without it.
   - **Approaches:** when the request is ambiguous (its words fit outcomes or methods that would give the user different results) or more than one real approach exists, present two or three grounded ones, simplest viable first ([simplicity order](quality-bar.md#shared)); otherwise state the viable one and why. Recommend the simplest that meets intent and the simplicity floor, unless you justify a heavier one. Give each its trade-off, limitation and risk in a short clause, plus a text sketch when user-visible output (CLI, files, UI) differs. Drop, saying why, options that work against the user's why or existing work, and offer no strawman or do-nothing option. Under `grilling`, ask the choice there when the request is ambiguous, as only the user can say which result they meant, or when they raised the trade-off; otherwise Confirm shows the recommendation as a stated default.
   - **Questions:** ask only about scope, behaviour or risk that grounding cannot settle, and state what each answer changes. Settle routine calls (paths, layout, recon) yourself. A material unanswered question blocks approval.
3. **Author.** Apply the [shared](quality-bar.md#shared) and [spec](quality-bar.md#spec) criteria. Write `<session>/<slug>.spec.md`, or keep the existing canonical path, from chat, grounding and grilling output. Keep constraints, alternatives, rejected options and actual user decisions, so that rejected work is not proposed again.
   - **Whose words:** tag each inferred or self-settled item, an inferred why included, with `(assumption)` under Constraints. Record every presented approach or alternative set as a DEC ([spec template](templates/spec.md)) with the user's verbatim quote; an assumed choice is an `(assumption)` Choice with no quote. Material unconfirmed assumptions and unanswered questions go under `## Open Questions`.
   - **Self-check** yourself, with no launch: read the spec as its plan author would, fill gaps that chat or grounding answers, settle minor ones and queue user decisions for Confirm, most important first. A run without step 4 lists them in `## Open Questions` and runs `lint run` on the spec.
4. **Confirm** in one [spec confirmation frame](decision-frame.md#spec-confirmation). Recommend `plan` or `design` from scope; keep an explicit `review` or `implement`, and when scope contradicts an explicit `plan` or `design`, explain and recommend the other. After `grilling`, this exchange is its closing confirmation.
   - **Scope round:** for a verb that goes on to a plan or design, launch the [scope round](grounding.md#phases) in the same turn as this request, so that the explorer works while the user reads.
   - **Settled reply:** when the user settles a presented default, self-check question or corrected assumption, or changes wording alone, update the spec and its DEC with their verbatim quote before recording confirmation.
   - **Changed intent:** a reply may open a new decision or change intent beyond the presented options. After `grilling`, resume it for that branch, update the spec and DECs with quotes and repeat Confirm, recording neither `edit` nor `confirm` until accepted. Otherwise follow the [revision protocol](spec-stage.md#revision-protocol), which records the new confirmation, resuming `grilling` first for a new decision when available.
   - **Record:** unless the revision protocol ran, `lint run <spec> --confirm "<one-line quote>"` lints, stamps `Status` (excluded from the hash) and records `confirm` once. A lint error stamps and records nothing: repair and rerun with the same quote if the meaning is unchanged, else repeat Confirm, because the user confirmed different content.
   - **Map:** then wait for that round rather than starting another, and bring its map up to date under [phases](grounding.md#phases).

Merge stray material, another planning skill's output included, into this spec before you remove it, since it may hold unmerged work; deleting tracked work follows the user gate.
