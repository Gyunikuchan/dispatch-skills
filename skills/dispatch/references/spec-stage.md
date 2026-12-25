# Governing spec operation

## Scope

Use for design, plan, implement and every review kind. The [spec template](templates/spec.md) owns format; [review rules](review-rules.md#adjudicate) owns intent adjudication.

## Approval

Confirm new-spec intent first ([spec authoring](spec-authoring.md#resolve-and-author)). The [approval tuple](decision-frame.md#user-gate-boundaries) gates implementation unless the level's `plan-review` targets are `0`; then the report shows governing artifacts. Record design approval as a design-only approval before any increment session is seeded, never inside a plan's tuple, so increment plans start from an approved design. The user may approve all plans at design approval with `approval.data.allIncrements: true` and their quote; it covers plan approvals only. The orchestrator then appends each child plan's tuple as `by: "orchestrator"` with `delegatedFrom` and that quote once the plan lints without errors, no escalation is open and plan review is settled. Otherwise the user supplies each. `help approval` gives the record fields.

Ask for a plan's approval in the turn that starts its review, so the two waits overlap, and say that review still runs. Review comes first for a design, an increment plan or a host without background commands. An approval covers the version shown and later non-intent edits, so report accepted review fixes as [ruling reports](decision-frame.md#ruling-report) without waiting; any other edit needs a new approval. Writers wait until the review settles.

## Run level

Keep an explicit level. Otherwise propose one after binding, giving the user its reason ([level rubric](readme/configuration.md#understand-levels-and-pins)), and record only the level as an orchestrator `level` ledger entry before the first review, so `review run` uses it. The user confirms or overrides it once: in the approval Decision Frame or, with `plan-review` targets `0` (no approval frame), in the report's Decision Frame.

Raise the ledger level, up to `high`, when the work shows more complexity; never lower it mid-run. `xhigh` and `max` need user selection. `delegate run` and standalone review use the explicit level, else the ledger, else `medium`.

## Artifact lifecycle

Use for a design or plan. Append its `bind` record, which lints it: fix errors and append again, and weigh `lintWarnings`. Then set the [run level](#run-level) and review it with `review run` against the governing spec under [review rules](review-rules.md) and [review adjudication](verbs/review.md), resolving findings and revising under the [revision protocol](#revision-protocol). End with the reviewed artifact and unresolved concerns, and present any approval through the [Decision Frame](decision-frame.md), timed by [approval](#approval).

## Readers and document layers

<!-- slot:document-layers -->
Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.
<!-- /slot:document-layers -->

Authors and reviewers read the whole governing spec; writers read what their brief names: the whole spec when it is small, else its sections, plus the plan context, task, criteria and checks it names. Walkthroughs are HTML for people. Diagnostics (when enabled) is the fifth canonical document.

## Revision protocol

Record an intent edit ([user gate](decision-frame.md#user-gate-boundaries)) with the user's quote in the spec, a new `confirm` for the revised spec hash and, where applicable, a new approval tuple. `help edit` gives hashes, diffs, rationale and pre-bind revision order.

Bind spec/design before recording design revisions; when a plan exists, bind the complete spec/plan/design set. Edit canonical artifacts in place and append an `edit` ledger record for each revision that admits a validated bound edit chain; a confirmed standalone spec revision that cannot uses the fallback of `help note`, which grants no edit or approval authority. Preserve candidates, live handles, evidence and review history. A revision of a reviewed plan or design, a user-requested one included, gets the [edit checks](review-rules.md#fix) first. Update dependent intent references and verification obligations before next use.
