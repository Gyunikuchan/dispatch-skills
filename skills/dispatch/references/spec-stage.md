# Governing spec operation

## Scope

Use for design, plan, implement, and every review kind.

## Approval

Confirm new-spec intent first ([spec authoring](spec-authoring.md#resolve-and-author)).

- Implementation needs the [approval tuple](decision-frame.md#user-gate-boundaries) unless the level's `plan-review` targets are `0` (then the report shows governing artifacts).
- Request plan approval in the turn calling `review run` so waits overlap; say review is running only if started, else say the level has no plan review.
- Finish review first for designs (increments plan from them) and hosts without background commands.
- Writers wait until review settles.
- Approval covers the shown version and later non-intent edits (their records carry it forward; append no new tuple). Report accepted review fixes as [ruling reports](decision-frame.md#ruling-report) without waiting. Any other edit needs fresh approval.
- Record a design-only approval (never inside a plan tuple) before seeding increment sessions, so increment plans start from an approved design.
- The user approves each plan unless they opt into `approval.data.allIncrements: true` with a quote at design approval (plans only). Once the plan lints clean with no open escalation and settled review, the orchestrator records its tuple as `by: "orchestrator"` with `delegatedFrom` and that quote.

## Run level

Keep an explicit level. Otherwise propose one after binding with its reason ([level rubric](readme/configuration.md#understand-levels-and-pins)) and record only the level as an orchestrator `level` entry before the first review; the user confirms or overrides it once in the approval Decision Frame (or report when `plan-review` targets are `0`).

Raise the ledger level (up to `high`) as complexity grows; keep it from dropping mid-run so remaining work never gets less review than promised. `xhigh` and `max` require user selection. `delegate run` and standalone review read the explicit level, else ledger, else `medium`.

## Artifact lifecycle

For a design or plan: `lint run` (fix errors), append `bind`, weigh `lintWarnings`, set [run level](#run-level), run `review run <artifact>` against the spec, [adjudicate](review-rules.md#adjudicate), fix accepted findings, and revise via [revision protocol](#revision-protocol) until settled. End with the reviewed artifact, unresolved concerns, and any pending [approval frame](decision-frame.md#plan-or-design-approval) (plans request approval upfront per [Approval](#approval)).

## Readers and document layers

<!-- slot:document-layers -->
Spec: intent, REQ acceptance, constraints, user DECs. Design (optional): strategy, ADs. Plan: tactics, tasks, interfaces, verification. Implementation: routine writer choices. Walkthrough: delivered behavior, evidence, deviations, findings. Cite upstream IDs instead of restating their layer.
<!-- /slot:document-layers -->

Authors and reviewers read the whole spec; writers read what their brief names (whole spec when small, else relevant sections plus plan context, task, criteria, and checks).

## Revision protocol

Until delivery, record later user [words worth keeping](spec-authoring.md#resolve-and-author) as they arrive. Words alone are `non-intent`; an intent edit is a [user gate](decision-frame.md#user-gate-boundaries) needing a new `confirm` and, where applicable, a new approval tuple. Pre-bind revisions: `help edit`.

While a review or verifier reads the spec, hold non-intent words in a `note` keyed `quote:<n>` so edits do not restart the round; apply them once findings settle (and after compaction: `ledger query --kind note`).

- Reviewed plan/design revisions (user-requested included) get [edit checks](review-rules.md#fix) first.
- Bind the spec or design before recording design revisions; when a plan exists, bind the full spec/plan/design set.
- Edit canonical artifacts in place. Record bound revisions with `lint run <artifact> --edit <fields.json>`: `class` (`non-intent`, `intent`, `dependency`, `discard`), `affects` (task IDs), `rationale` (accepted findings fixed), and `diffRef` (change locator). Dropped scope is `intent`; `discard` drops accepted work.
- Confirmed standalone spec revisions with no bound edit chain use `help note`'s fallback (grants no edit or approval authority).
- Preserve candidates, live handles, evidence, and review history; update dependent intent references and verification obligations before next use.
