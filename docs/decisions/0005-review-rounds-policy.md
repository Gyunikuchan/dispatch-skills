# ADR 0005: Review rounds, context, and confirmation policy

- **Status**: Accepted
- **Date**: 2026-09-29
- **Updated**: 2026-12-30
- **Audience**: Maintainers

## Context

Read-only reviewers do not share the orchestrator's chat history, and a diff or commit message alone cannot establish requested outcomes or settled user decisions. A reviewer that treats the artifact's own decisions as settled, or starts from a shared map, makes independent models fail in the same way.

A round cap bounds routine cost but cannot guarantee that a blocking defect is resolved. An unconfirmed orchestrator rejection can repeat the orchestrator's own blind spot. Unbounded MUST rounds mostly chase fix-induced regressions.

The [review rules](../../skills/dispatch/references/review-rules.md) own the procedure. This record keeps the decisions and their reasons.

## Decision

### Intent and context composition

- **Spec-first reading:** Separate governing intent ([ADR 0010](0010-canonical-session-intent.md)) from implementation evidence. Reviewers read the whole governing spec first. The spec's Decisions and Non-goals, and approved decisions in a parent design or plan, are settled. The decisions of the reviewed artifact are never settled.
- **Judge before the author's account:** Reviewers judge from the spec and the code before they read how the artifact explains itself, and they verify callers and interfaces at source, even outside Scope.
- **The context map is a locator:** It describes the tree before the change, so code review omits it as stale. It never claims completeness.
- **Holistic voices:** Each voice reviews the whole target, not a diff slice, so it keeps cross-file architectural context. Quality-family bullet order rotates across slots, so independence comes from model diversity, not from prompt slices.

### Caps and continuation

- **One policy:** Plan, design and code review share the [rounds and convergence](../../skills/dispatch/references/review-rules.md#rounds-and-convergence) rules: an accepted MUST fix or a pending MUST rejection requires another round, up to a ceiling, and no other finding requires one.
- **Cap:** The cap is the last round that the orchestrator may choose to start, and it sets the ceiling. Why: no round runs by routine after the first, so a "limit on routine rounds" named nothing, and the toolkit already admits a round below the cap and warns past it.
- **Rejected: marking every round that nothing requires as optional below the cap,** because a changed plan after a clean round would be reviewed again by all reviewers instead of one.
- **Rejected: removing the cap,** which is user configuration and sets the ceiling.
- **Chosen round:** Below the cap the orchestrator may run a round instead of a lite review, by the risk of the applied fixes. Why: a small finding can need a risky fix and the orchestrator sees that risk, so a question would spend the user's attention on a call that evidence settles, and the cap bounds the cost. Past the cap only the user or the [follow-up guide](../../skills/dispatch/references/follow-up.md) asks. Limit: an orchestrator can still choose a round too often, up to the cap.
- **Rejected: no round without a MUST or the user,** which gives a fix that changes a contract one light check whatever its risk.
- **Rejected: a fixed list of risky subjects,** which the follow-up guide had: it demands a round for a trivial edit in a listed subject and misses a risky edit outside it.
- **Rejected: a free choice without a principle,** because two runs would decide the same case differently.
- **Advisory cap:** `review run` runs a round past the cap with a warning, because more assurance there is the user's choice to pay for. The cap warns instead of refusing because it protects no user gate and no work, and a refusal also stops the runs where another round is right. Such a round is a fresh full review, since a narrowed one has nothing new to read on an unchanged target.
- **The toolkit holds the required round:** A plan or design round with an accepted `MUST` fix stays owed until a later round or the user's decision, whatever lite note exists, and the budget reads `pending-rulings` while findings lack rulings. Code review already held this rule at delivery. Why: a run read `optional` before its rulings, and a lite note then led it to approval with 4 accepted MUST findings.
- **The user's skip:** The user can skip that round at any time, with the existing quoted `close:` or `defer:` escalation, which is refused without a quote. It covers only the findings published before it, because the user can weigh only what they saw; a later accepted `MUST` needs its own round or decision.
- **Rejected: a text-only fix,** which leaves status naming approval as next after a lite note.
- **Rejected: refusing the lite brief for a `MUST` round,** which can leave a half-done `lint run` call, while the gate already protects the round.
- **Rejected: a flag or new record for an early skip,** a second way to state the same decision.
- **Ceiling past optional rounds:** Each optional round that starts past the ceiling raises the ceiling by one, so an accepted MUST in it goes to the user at once under a new ceiling id, and the ceiling stays a user gate.
- **Rejected: a flag on `review run` that records the user's quote,** which adds a flag, a record and admission rules to enforce what a warning and the review rules already state.
- **`extend:` grant:** A converging review needs rounds, not a stronger reviewer, a new authoring or a changed requirement.

### Adjudication and severity

- **Adjudication test:** The orchestrator accepts a finding only when it is real and its harm exceeds the cost of its fix ([Adjudicate](../../skills/dispatch/references/review-rules.md#adjudicate), [Proportionality](0009-quality-bar-and-context-packs.md#proportionality)). Why: without a proportionality standard the orchestrator accepted 25 of about 35 `contrived` findings in four sessions, and each accepted fix gave the next round a new mechanism to probe.
- **Harm first:** The `rationale` of an accepted, rejected or deferred finding starts with the harm, and the head of `findings.md` asks for it where rulings are filled in. Why: the rationale already reaches later reviewers and the walkthrough, while nearly every finding was accepted under prose that asked for harm against cost elsewhere.
- **Rejected: a separate harm field with a warning,** which changes the ledger record, help and tests for a warning that the orchestrator can ignore.
- **Rejected: a required harm field,** because stored rulings are validated on every read, so old sessions would stop opening.
- **`maintainability` may be rejected on cost.** A standing defect costs each later reader or change, so it is never rejected as unlikely or only because its fix adds code; `standards` findings and fixes that delete or narrow are never rejected on cost.
- **Partial acceptance:** A finding that is fixed only in part stays `accepted`, and its `fix` states what is left out and why, then what is fixed. The later round that a `MUST` needs shows that text beside the defect, so a reviewer can report the left-out part again, which blocks delivery.
- **Rejected: ruling a partial fix `rejected`,** which the toolkit reads as not fixed.
- **Every accepted finding is fixed in its round's batch,** `CONSIDER` included.
- **Rejected: deferring a lone `CONSIDER`,** because accepted findings are fixed at once.
- **Review rules as one procedure:** An ordinary round reads in order (rule, fix, check the fix, another round), with rare cases after them.
- **Rejected: patching the old rules now and streamlining them later,** which adds more edits to text that was already convoluted.
- **Rejected: a change to the severity matrix or `severity.ts`,** because the inflation enters through the `trigger` input, not the derivation.
- **Rating by frequency:** `trigger` rates how often expected use meets a defect. Two uncommon conditions at once, a failure at the exact instant of an act or an unsupported environment is `contrived`. A defect that stands in the artifact needs no event, so it is always `realistic`, whatever its tag, and its `impact` alone carries its weight. A defect that a type check, test or planned command shows before delivery rates `degrades` at most.
- **Rejected: a tool that lowers ratings,** because no script can judge how often normal use meets a defect.
- **Baseline:** Six sessions of this repository retained 81 findings, 70 unique. Explorers judged the 70 without ratings or rulings. Rulings found 4 untrue; reviewers rated all 70 `realistic`, while the explorers judged 23 rare, 6 of the 9 `MUST` among them; an existing test or type check would have shown 12. The omission filter removed nothing. Orchestrators chose their own fix for 22 of 64 accepted findings. Reviewers tagged 3 of 17 later findings `fix-induced`; another 11 concerned requirements that the user added during one review.
- **Baseline limits:** One repository that builds Dispatch itself; the frequency verdicts come from a small model that was wrong in 2 checked cases, so the counts show a direction and not a rate. Findings that reviewers withheld are not measurable.
- **Proportional openers:** The review openers ask for a rigorous review in proportion, which verifies intent first and names speculative guards, over-specification and bloat as defects. Standing defects, host-rule, maintainability and simplicity ones among them, stay `realistic` ([rubric](../../skills/dispatch/references/templates/review-severity.md#rubric)), so the findings that counter over-engineering keep their rating. A clean review of sound work is the expected result.
- **Rejected: adversarial openers,** which asked every voice to hunt for faults.
- **Limit:** The effect of the proportional opener on accepted `contrived` findings is not measured.
- **Omission in two places:** Reviewers omit a `contrived` `degrades` or `minor` finding, and [`review run`](../../skills/dispatch/references/toolkit.md#review-run) removes any that still reach it. The prompt rule saves reviewer tokens; the filter saves orchestrator tokens and catches non-compliant reviewers (about 24 such findings leaked in four sessions).
- **`standards` and `maintainability` are exempt from omission:** Reviewers had rated such findings `minor/contrived`, although a finding that needs no fault is `realistic`. A rating-only filter could silently drop the findings that counter over-engineering.
- **Shared grounding block:** The reviewers and `fix-review-lite` judge a claim by the same [grounding](../../skills/dispatch/references/templates/review-severity.md#grounding) text, because two copies would drift. `fix-review-lite` claims stay unrated. Why the reachability and harm-versus-cost gate: 15 of 16 unhandled-mechanism claims were confirmed under a bar that asked for handling of every state.
- **Proposed fix, recorded choice:** The reviewer's remedy is `proposedFix`, a proposal that the author may replace, also by a remedy that adds no mechanism ([Fix](../../skills/dispatch/references/review-rules.md#fix)); `defect` states what must stop being true. Each `accepted` review ruling records `data.fix` as `proposed` or `alternative: <reason>` ([Fix](../../skills/dispatch/references/review-rules.md#fix)). `ledger append` checks presence only, never the reason text.
- **Rejected: a required-change label,** which presented the remedy as an obligation and left no record that the orchestrator chose another fix.

### Confirmation and refutation

- **Rejected MUST confirmation:** A rejected MUST needs explicit agreement from its original source slot, so one orchestrator cannot silence an independent check ([rejections](../../skills/dispatch/references/review-rules.md#rejections-and-confirmation)).
- **Confirmation-only round:** A compact prompt checks pending rejections at low token cost when no other reason needs a fuller round. An accepted SHOULD or CONSIDER does not block it, because an unchanged target gives a full round nothing new to read. Such a round is no reviewed round: its findings join those of the reviewed round before it, which the owed lite review and its note keep naming.
- **Flexible refutation:** The orchestrator may correct any finding detail, with `impact` and `trigger` moved up or down, `critical` included ([Adjudicate](../../skills/dispatch/references/review-rules.md#adjudicate)). Why: reviewers misread code and propose local patches, so the orchestrator rules on the defect, not on their framing. Confirmation and later review read the higher of the original and corrected severity, so one unverified correction cannot drop a blocking defect.
- **Rejected: raise-only ratings,** which remove a legitimate judgement.
- **Rejected: corrections limited to paired dimensions, `accepted` rulings or a literal keyword,** which left no cheap way to correct one dimension and pushed the orchestrator to reject findings that it had only mis-rated.

### Lite review

- **Unread fixes get a lite review:** Every applied fix that no later full round reads gets `fix-review-lite` ([Check the fix](../../skills/dispatch/references/review-rules.md#check-the-fix)). Why: 12 final-round SHOULD fixes in four sessions landed without a further review round.
- **SHOULD fixes owe it at once:** A `SHOULD` or `CONSIDER` finding triggers no round, so below the cap too its fix owes the lite review. Only a round that a MUST requires, or one that has started, holds that debt back. Why: a lite review checks the fixes at a fraction of the cost (a review stage with one full round cost about $1.30 to $2.70, all lite reviews of a session $0.21 to $1.12). A toolkit that waited for a merely admitted round sent a resumed session to a full round and left the debt unnamed at report completion.
- **Evidence:** 11 first rounds in 12 sessions had `SHOULD` as their highest finding below the cap and none ran a second round, so what one would have caught is not measured.
- **Rejected: another round for every accepted `SHOULD` below the cap,** about one more review stage per run with no evidence of a missed defect.
- **Rejected: deferring additive fixes,** which needs a separate rule.
- **Rejected: telling the lite reviewer to check what each added or changed part relies on outside the diff.** The idea came from a gstack test in which a reader that saw only the diff found 0 of 8 real faults. In a replay of one recorded batch of plan fixes with 6 known faults outside the diff, three `utility` readers found 6 of 18 with the current brief and three found 5 of 18 with the wider one, because readers already look outside the diff. Limit: one case, not scored blind, so a small gain can go unseen. Either brief finds about a third of such faults, so a risky fix belongs in a [chosen round](../../skills/dispatch/references/review-rules.md#rounds-and-convergence).
- **Code notes name commits:** A code or sync note clears only the commits it names, and code debt holds delivery before the proof gates, because a lite review can move the tree.
- **Rejected: clearing debt by note key,** which let a later fix reach delivery unread.
- **Tool-proven skip:** A plan or design batch inside a small text allowlist may skip the launch through [`brief fix-review-lite --skip`](../../skills/dispatch/references/toolkit.md#brief-fix-review-lite). The tool proves the allowlist, mints the note and binds it to the artifact hash. Why: an unproven skip note, or an edit after the review, would clear the debt with no one reading the text.
- **Mandatory at every level:** Code and sync gates and MUST-rejection confirmation.

### Step-back

- **Trigger:** From round 2, `review run` saves `stepBack` in `findings.json` when any condition holds. No agent reference states them, because the script computes them (`skills/dispatch/scripts/toolkit/findings.ts`, `skills/dispatch/scripts/toolkit/domain/finding-units.ts`):
  - **Hot streak:** A unit has `hotStreak` of at least 2. A unit is hot in a round when it has a finding and had an accepted finding in the previous round. The `artifact` and `unresolved` units are never hot.
  - **MUST recurrence:** A unit that had an accepted MUST fix in the previous round draws a MUST again. MUST status is the higher of the stored and ruling-corrected severity. An unresolved locus never counts. The marker lists the units of both unit conditions.
  - **Fix-induced share:** At least two findings of the round, and more than half of them, are fix-induced. The marker holds `[count, total]`.
- **Why the `count >= 2` floor:** A round with one fix-induced finding must not fire the share condition.
- **Why MUST recurrence:** It fires in round 2, one round before `hotStreak` can, because a second MUST shows that the fix missed the cause. A first MUST after a SHOULD does not fire it, so polish rounds do not step back too early.
- **Outcome is a ruling:** It is an ordinary `ruling` with subject `step-back:<review>:<round>`, not a new ledger kind, so it changes no findings count, confirmation or admission. `ledger append` refuses an accepted ruling of a marked round without it. An absent or unreadable `findings.json` imposes nothing, so a damaged file never stops rulings. The [step-back procedure](../../skills/dispatch/references/review-fixes.md#step-back-procedure) holds the outcomes.
- **Orchestrator authority:** From round 2 the orchestrator chooses `patch`, `rewrite` or `re-author` without the user. Discarding integrated code stays a user gate. The ceiling stays the last resort. Why: the prose rewrite rules were not followed (1 of 73 accepted plan rulings cited a shared root cause).
- **Rejected: re-authoring offered only at the ceiling,** which leaves a churning review to spend all its rounds first.
- **Evidence:** Two plan reviews with the churn controls still had 13 of 19 and 17 of 27 findings after round 1 tagged fix-induced.
- **Limits:** The trigger was tuned on the saved rounds of one diagnostics-fixes run. The reviewer `origin` tag under-counts fix-induced findings; the hot-unit condition covers the gap. No design review was measured, so a design review is assumed to behave like a plan review. Code-review fix diffs were not retained, so code lineage is unverified.
- **Churn controls before the next round:** The [edit checks](../../skills/dispatch/references/review-rules.md#fix) and the `fix-review-lite` explorer check the consumers and tests of each changed contract. The edit checks cover every revision of a reviewed plan or design, a user-requested one included, and every other statement of a changed rule or fact. They target fix-induced regressions only; the step-back acts on a round that churns for another cause. The quality bar holds no rule about size ceilings, because few host repos have them; [`AGENTS.md`](../../AGENTS.md) owns this repo's rule.

### Delivery predicate and coverage

- **One delivery predicate:** `worktree deliver` and `status show` share one read-only predicate, so status routes to delivery exactly when deliver would pass, and otherwise names the blocking gate. The `worktree deliver` refusals and the code review step of the [implement finish guide](../../skills/dispatch/references/verbs/implement-finish.md) state its review gate. Why: two implementations diverged, and status refused a run that deliver would have passed, which cost a further round and a coverage grant that changed nothing.
- **Rejected: a status-only patch,** which keeps two predicates that can drift again.
- **Rejected: a waiver record with identity checks in deliver,** which adds a delivery gate and a user stop for each generated commit. Generated post-review commits pass on the late-fix rule.
- **Dead slots leave coverage selection:** [Coverage rounds](../../skills/dispatch/references/review-coverage.md#failed-slot-coverage) skip a dead slot that already had its rerun and has no reserve. Why: the breaker is read at launch, so coverage selected dead slots again each round; in one session three coverage rounds ran only a dead slot and left a fix unreviewed.

### Settlement and dedup

- **Inter-round context:** A re-review shows the changes since the previous round and the settled rulings, so the reviewer can tag `origin`. A `MUST` ruled `duplicate` also shows its whole defect, so a reviewer can see a wrong match.
- **Same-call settlement:** The CLI-wave call of `review run` settles each valid native reply already on disk, so a native-plus-CLI round needs no third call ([native slots](../../skills/dispatch/references/platforms.md#native-slots)). A native-only failure that a call reports stays final for that call; the next call retries it with a fresh attempt that keeps its `BLOCKED` evidence.
- **Target capture reuse:** A call reuses its pre-fan-out capture only when the fan-out directory is unchanged, so a mid-round target move still refuses `target-moved`.
- **Rejected: the two-wave flow for every round with a native slot,** which adds wave state to rounds without CLI work.
- **Rejected: capture memoization across a fan-out boundary,** which hides drift.
- **Rejected: polling inside the wave.**
- **Cross-reviewer dedup:** Within one round, two findings merge when their categories share a group (`correctness`, `reliability`, `compatibility`; `maintainability`, `standards`, `operability`; `architecture`, `decomposition`; every other category, `intent` included, stands alone), their loci match (code: the same path within `MERGE_LINE_WINDOW` lines; section: the same heading) and their defects are similar. The first finding keeps the others' sources, fixes and tags, so a `spec` tag is not lost when it folds into `intent`. Reviewer count and depth do not change.
- **Recurrence across rounds:** It uses the narrower `MATCH_LINE_WINDOW` and accepts a category in `alternateTags`.
- **Round cause is measurement only:** Each round after round 1 records why it ran, for [diagnostics](0019-diagnostics-and-cost-estimates.md). It changes no admission, roster, cap, ceiling or round count.

### Review latency

Review waves took most of the toolkit wall time: a round waited for its slowest voice, and each fresh reviewer rebuilt the diff. The roster, every voice and fresh full re-reviews stay.

- **Early wrap-up:** A slow fresh CLI voice of a review round is asked to answer from its work so far, so no voice is dropped. [Configuration](../../skills/dispatch/references/readme/configuration.md#tune-early-wrap-up) owns the stop times, defaults and exclusions. No voice is stopped before 15 minutes, and the peer grace starts only once 75% of all the round's voices, native ones included, have settled with at least one success, because reviewers need proper time and the slowest ones often raise findings that no other voice raises. Rounds of three or fewer voices therefore run to the runner's own stop. [ADR 0021](0021-provider-runner-lifecycle.md#resume-and-wrap-up) holds the runner mechanics.
- **Diff packet:** Each review prompt, except a confirmation-only one, carries a Dispatch-built block of at most `DIFF_PACKET_BYTES`: changed files, whole hunks while they fit and a count of omitted sensitive paths. Code review reads the captured range; plan and design read the inter-round diff from round 2. It is data, never a conclusion, so it does not anchor a fresh reviewer. Every path passes the sensitive-path screen before Git prints content or counts, and a failed build omits the packet instead of refusing the round. Limits: the screen pairs renames at Git's default similarity, and the Scope line still lists changed path names.
- **Confirmation resume:** A confirmation-only voice resumes the previous round's session of its source slot, when that slot answered on its own CLI and its model is still configured. Like every round, it starts at the first model of the list, and it passes the session on until the model that answered before: a refused free launch costs seconds and no money, and a continued session saves the next model the first reading. The exception, which the user chose to keep, is a model in its quota cooldown (`QUOTA_COOLDOWN_MS`, per platform, model and launch mode): it is skipped, and the session ends there if it is the model that answered. From that model on, a `not-found`, `empty-output`, `context-overflow`, `launch-error` or `refusal` failure may only mean that the session is gone, so the slot gets one fresh launch from the first model before the cascade or a reserve.
- **Rejected: a confirmation start at the model that answered,** which never tries the free models again after one fallback.
- **Full re-reviews never resume,** because a resumed reviewer anchors on its earlier verdict and stale file content.
- **Limit:** Early wrap-up yield is unproven for a trigger earlier than the recorded ones: those came after about 25 minutes and still credited about 3.4 findings per round.
- **Idle limits and resume:** Streaming delegates get phase-aware idle limits, and a stopped or unfinished CLI slot resumes its session ([platform controls](../../skills/dispatch/references/platforms.md#shared-platform-controls), [ADR 0021](0021-provider-runner-lifecycle.md#resume-and-wrap-up)). An unclassified output line gets the longer in-step limit. Why: a tight uniform limit caused false stops (up to 137 s observed inside a step versus no silent gaps above 60 s between steps).

## Consequences

Reviewers share durable intent with authors and writers and resist framing bias. Blocking defects and disputed MUST rejections get independent closure or escalate at the ceiling. A slow or repeated reviewer costs less wall time, and phase-aware idle limits reduce false stops inside a step.
