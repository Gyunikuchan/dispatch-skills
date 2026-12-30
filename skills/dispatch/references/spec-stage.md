# Governing spec operation

## Scope

Use for design, plan, implement and every review kind.

## Approval

Confirm new-spec intent first ([spec authoring](spec-authoring.md#resolve-and-author)).

- Implementation requires the [approval tuple](decision-frame.md#user-gate-boundaries) unless the level's `plan-review` targets are `0`; then the report shows the governing artifacts.
- Ask for plan approval in the turn that calls `review run`, so the waits overlap. Say that review is running only when the call started one; when it was skipped, say that the level has no plan review.
- Finish review first for a design (increments are planned from it), an increment plan (the parent rules on its settled review) and a host without background commands.
- Writers wait until review settles.
- Approval covers the shown version plus later non-intent edits: their edit records carry it to the new hash, so append no new tuple. Report accepted review fixes as [ruling reports](decision-frame.md#ruling-report) without waiting. Any other edit needs fresh approval.
- Record a design-only approval, never inside a plan's tuple, before seeding any increment session, so that increment plans start from an approved design.
- The user approves each plan, unless they opt into `approval.data.allIncrements: true` with a quote at design approval, for plan approvals only. The orchestrator then records each child plan's tuple as `by: "orchestrator"` with `delegatedFrom` and that quote, once the plan lints clean, no escalation is open and plan review settles.

## Run level

Keep an explicit level. Otherwise propose one after binding, giving the user its reason ([level rubric](readme/configuration.md#understand-levels-and-pins)), and record only the level as an orchestrator `level` ledger entry before the first review. The user confirms or overrides it once: in the approval Decision Frame or, with `plan-review` targets `0`, in the report's.

Raise the ledger level, up to `high`, when the work shows more complexity. Never lower it mid-run, because the work ahead would get less review than the user saw. `xhigh` and `max` need user selection. `delegate run` and standalone review use the explicit level, else the ledger, else `medium`.

## Artifact lifecycle

Use for a design or plan. Run `lint run` on it and fix errors, then append its `bind` record and weigh `lintWarnings`. Set the [run level](#run-level), then run `review run <artifact>` against the governing spec; adjudicate findings under [adjudication](review-rules.md#adjudicate), fix accepted ones, and revise under the [revision protocol](#revision-protocol) until the review settles. End with the reviewed artifact and unresolved concerns, presenting any approval through the [approval frame](decision-frame.md#plan-or-design-approval).

## Readers and document layers

<!-- slot:document-layers -->
Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.
<!-- /slot:document-layers -->

Authors and reviewers read the whole governing spec; writers read what their brief names: the whole spec when it is small, else its sections, plus the plan context, task, criteria and checks it names.

## Revision protocol

An intent edit is a [user gate](decision-frame.md#user-gate-boundaries): record the change in the spec by [whose words](spec-authoring.md#resolve-and-author), a new `confirm` and, where applicable, a new approval tuple. For a revision before the first bind, see `help edit`.

- A revision of a reviewed plan or design, a user-requested one included, gets the [edit checks](review-rules.md#fix) first.
- Bind the spec or design before you record design revisions; when a plan exists, bind the complete spec, plan and design set.
- Edit canonical artifacts in place. Record each revision of a bound artifact with `lint run <artifact> --edit <fields.json>`: `class` (`non-intent`, `intent`, `dependency` or `discard`), `affects` (task IDs), `rationale` (names each accepted finding that it fixes) and `diffRef` (text that locates the change). Dropped scope is `intent`; `discard` throws away accepted work.
- A confirmed standalone spec revision that no bound edit chain can record uses the fallback of `help note`, which grants no edit or approval authority.
- Preserve candidates, live handles, evidence and review history, and update dependent intent references and verification obligations before next use.
