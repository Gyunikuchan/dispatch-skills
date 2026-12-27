# Governing spec operation

## Scope

Use for design, plan, implement and every review kind. The [spec template](templates/spec.md) owns format; [review rules](review-rules.md#adjudicate) owns intent adjudication.

## Approval

Confirm new-spec intent first ([spec authoring](spec-authoring.md#resolve-and-author)). Implementation requires the [approval tuple](decision-frame.md#user-gate-boundaries) unless the level's `plan-review` targets are `0` (then the report shows governing artifacts). Record a design-only approval before seeding any increment session, never inside a plan's tuple, so increment plans start from an approved design. When the user opts into `approval.data.allIncrements: true` with a quote at design approval, it covers plan approvals only: the orchestrator records each child plan's tuple as `by: "orchestrator"` with `delegatedFrom` and that quote once the plan lints clean, no escalation is open, and plan review settles (`help approval` defines `allIncrements` and `delegatedFrom`). Otherwise the user approves each plan.

Ask for plan approval in the turn that calls `review run`, so the waits overlap; say that review is running only when the call started one, and when it was skipped, say that the level has no plan review. Finish review first for a design, an increment plan, or a host without background commands. Approval covers the shown version plus later non-intent edits, so report accepted review fixes as [ruling reports](decision-frame.md#ruling-report) without waiting; any other edit needs fresh approval. Writers wait until review settles.

## Run level

Keep an explicit level. Otherwise propose one after binding, giving the user its reason ([level rubric](readme/configuration.md#understand-levels-and-pins)), and record only the level as an orchestrator `level` ledger entry before the first review, so `review run` uses it. The user confirms or overrides it once: in the approval Decision Frame or, with `plan-review` targets `0` (no approval frame), in the report's Decision Frame.

Raise the ledger level, up to `high`, when the work shows more complexity; never lower it mid-run. `xhigh` and `max` need user selection. `delegate run` and standalone review use the explicit level, else the ledger, else `medium`.

## Artifact lifecycle

Use for a design or plan. Run `lint run` on it and fix errors, then append its `bind` record (a clean reply returns it) and weigh `lintWarnings`. Set the [run level](#run-level), then run `review run` against the governing spec; adjudicate findings under [adjudication](review-rules.md#adjudicate), fix accepted ones, and revise under the [revision protocol](#revision-protocol) until the review settles. End with the reviewed artifact and unresolved concerns, presenting any approval through the [approval frame](decision-frame.md#plan-or-design-approval), timed by [approval](#approval).

## Readers and document layers

<!-- slot:document-layers -->
Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.
<!-- /slot:document-layers -->

Authors and reviewers read the whole governing spec; writers read what their brief names: the whole spec when it is small, else its sections, plus the plan context, task, criteria and checks it names. Walkthroughs are HTML for people.

## Revision protocol

Record an intent edit ([user gate](decision-frame.md#user-gate-boundaries)) with the user's quote in the spec, a new `confirm` for the revised spec hash and, where applicable, a new approval tuple. For a revision before the first bind, or a refused edit, see `help edit`.

Bind spec/design before recording design revisions; when a plan exists, bind the complete spec/plan/design set. Edit canonical artifacts in place and record each revision that admits a validated bound edit chain with `lint run <artifact> --edit <fields.json>`: `class` (`non-intent`, `intent`, `dependency` or `discard`), `affects` (task IDs), `rationale` (names each accepted finding that it fixes) and `diffRef`; a confirmed standalone spec revision that cannot uses the fallback of `help note`, which grants no edit or approval authority. Preserve candidates, live handles, evidence and review history. A revision of a reviewed plan or design, a user-requested one included, gets the [edit checks](review-rules.md#fix) first. Update dependent intent references and verification obligations before next use.
