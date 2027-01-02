# Spec authoring

Read when a verb needs a new spec.

## Resolve and author

Follow a supplied plan or design's Parent pins to its governing spec (an increment plan follows its design), else reuse the single session spec. An explicit review spec must match settled intent. Investigate ambiguity before choosing a file.

| Verb | Steps |
| --- | --- |
| `plan`, `design`, or an `implement` that authors its plan or design | 1 to 4 |
| Plan or design review | 1, 3 and 4 (`review run` refuses an unconfirmed spec) |
| Other `review`, and `verify` | 1 and 3 (the spec only judges: no critique or gate) |

User attention is scarce: settle open questions in as few exchanges as possible, through `grilling` when available.

1. **Ground** per the [base layer](../SKILL.md#base-orchestrator-layer) before refining intent.
2. **Critique.** Test the premise before details, since questions built on a wrong premise waste an exchange.
   - **`grilling`:** with any open decision after grounding, invoke it by name before showing options or writing the spec (outside options do not replace it). Run premise questions with recommended answers (none for `why`) until settled, taking facts from maps or explorers, not grilling subagents. With no open decision, skip the round. Without `grilling` or a round, Confirm carries the critique, check, default, and self-check questions.
   - **Premise:** try to rule out self-proposed work before asking for it by checking the repo, rules, decisions, and history (already covered, rare, minor, symptom of another problem, or simpler path). Verify at source (or via an explorer when [routing](../SKILL.md#routing) favors it) whatever decides a drop. Drop a self-proposed change when that evidence wins; if none survive, say so and leave any draft unconfirmed. Idea requests count as your proposals. Keep user-asked changes (dropping alters intent) and state the strongest objection. When the goal is a saving (cost, time, bytes, or complexity), state the net saving after subtracting the new mechanism and any repeated work it creates. Open with a brief restatement, grounded facts (surface, subsystems, deps, compatibility, user-gate effects), what you dropped and why, and the strongest case against what remains.
   - **Why:** when unstated and not inferable from grounding, ask it first and alone with no recommendation (first question under `grilling`), since trade-offs require it.
   - **Approaches:** when ambiguous or multiple viable paths exist, show two or three grounded ones, simplest first ([simplicity order](quality-bar.md#shared)), each with a short trade-off, limit, risk, and sketch where output differs. Recommend the simplest meeting intent and the simplicity floor unless a heavier one is justified; drop options contradicting the user's why or existing work, with no strawmen or do-nothing option. Under `grilling`, ask when ambiguous or trade-offs were raised; else Confirm states the recommendation as default.
   - **Questions:** ask only about scope, behaviour, or risk grounding cannot settle, stating what each answer changes. Settle routine calls yourself. Material unanswered questions block approval.
3. **Author.** Apply [shared](quality-bar.md#shared) and [spec](quality-bar.md#spec). Write `<session>/<slug>.spec.md` (or keep the canonical path), saving each settled answer in the turn it arrives because compaction drops chat detail. Preserve constraints, alternatives, rejected options, and decisions so rejected work stays rejected; after a critique, state the strongest case against the work and why it does not win.
   - **Whose words:** reviewers never see chat, so open `Intent & Problem` with a short paraphrase and fold under it the user's words worth keeping (asks, reasons, limits, preferences, corrections checkable against the work), trimmed with `[…]`, noting only unclear quotes and dropping assents, process commands, and superseded words. Record every presented option set as a DEC ([spec template](templates/spec.md)); a bare yes adds nothing beyond `(user)`. Tag inferred items (including `why`) with `(assumption)` in their Choice or Constraints. Put material unconfirmed assumptions and open questions under `## Open Questions`.
   - **Self-check** yourself with no launch: read as the plan author would, settle minor gaps from chat/grounding, and queue user decisions for Confirm (most important first). Without step 4, list them in `## Open Questions` and run `lint run`.
4. **Confirm** in one [spec confirmation frame](decision-frame.md#spec-confirmation). Recommend `plan` or `design` from scope; keep explicit `review` or `implement`, and flag scope mismatches. After `grilling`, this closes it.
   - **Scope round:** when proceeding to a plan or design, launch the [scope round](grounding.md#phases) in the same turn so the explorer works while the user reads.
   - **Settled reply:** for settled defaults, self-check answers, corrected assumptions, or wording alone, update the spec and DEC before confirming.
   - **Changed intent:** for new decisions or intent beyond presented options, resume `grilling` (if used), update the spec/DECs, and repeat Confirm without recording `edit` or `confirm`; else follow the [revision protocol](spec-stage.md#revision-protocol) (resuming `grilling` first for new decisions when available).
   - **Record:** unless the revision protocol ran, `lint run <spec> --confirm "<one-line quote>"` lints, stamps `Status`, and records `confirm`. On lint error, repair and rerun with the same quote if meaning is unchanged; else repeat Confirm.
   - **Map:** then wait for the scope round rather than launching another, and update its map per [phases](grounding.md#phases).

Merge stray material (including other planning skills' output) into this spec before removing it; deleting tracked work follows the user gate.
