# ADR 0014: Ground-first intent and evidence-based level

- **Status**: Accepted
- **Date**: 2026-10-29
- **Updated**: 2026-12-29
- **Audience**: Maintainers

## Context

A recommendation, a run level or a spec that comes before the problem is understood rests on guesses. Explorers then repeat the research already done to make those choices, and hidden assumptions and open user decisions surface only at planning or review.

## Decision

### When to ground

- **Ground first:** The [base layer](../../skills/dispatch/SKILL.md#base-orchestrator-layer) grounds every run, whatever its verb or size, because a result built on a partial view is wrong in ways that neither the orchestrator nor the user can see. That section owns when grounding ends and when earlier artifacts settle a request.
- **Rejected: exempting standalone review.** It contradicts spec authoring, which grounds a review with no spec, and a review from a partial view judges the wrong change.
- **Rejected: deciding by request size.** The first files never show where tracing leads: a request about a commit was answered from a 30.9 KB inline diff and more inline files, with no explorer.
- **Orientation has an end:** The orchestrator needs some understanding to choose the right explorers, so it reads until it can write their questions, then launches them. An earlier wording, "orient enough to choose the questions", named no next step and was cut on 2026-12-27 to save bytes. A run then did its whole request round inline, about eight turns of raw output, until the user asked for explorers. The end point stands in the base layer and in the `session init` `instructions`.
- **Rejected: a list of forbidden reads.** Which reads serve orientation depends on the request, so the rule states the principle.
- **No toolkit gate:** The session that showed the failure made no later toolkit call to gate. The `session init` `instructions` reach every run before any source is read, and repository rules reserve blocking for user gates and work loss.
- **Maps:** Each grounding's map explorer leaves a linted context map, with or without a spec, so findings survive compaction and show staleness ([grounding](../../skills/dispatch/references/grounding.md)).

### Rounds

[Grounding phases](../../skills/dispatch/references/grounding.md#phases) owns the rounds (request, scope, increment), their maps and their replies. [Spec authoring](../../skills/dispatch/references/spec-authoring.md#resolve-and-author) owns the sequence around them.

- **All rounds stay:** Earlier grounding that still holds can replace or narrow only the request round. The user reviewed a proposal to cut ceremony and kept the multiple rounds because they have proven very useful in use. A later cost cut starts from the rounds and trims only their mechanical overhead.
- **Request and scope rounds stay separate, as do Spec and Plan:** Spec refinement adds requirements and decisions whose repository impact needs code-level verification before planning, so the scope round never collapses into spec authoring.
- **Scope round starts with the confirmation request:** The explorer works while the user reads the spec, so the two waits overlap. Plan and design authoring still wait for the user's confirmation and for a checked map of the confirmed spec, and [grounding phases](../../skills/dispatch/references/grounding.md#phases) says how the map follows a reply that changes the spec. Rejected: starting it after confirmation. That map never sees a changed spec, but the user's reading time and the explorer's work add up.
- **Scope round reuse:** It carries forward only verified, unchanged baseline entries. This keeps the map complete and frees the explorer budget for new requirements, local seams, callers and `Not covered` items.
- **Coverage without a checklist:** Explorers cover each surface the request can reach and write no entry for an irrelevant one ([explorer brief](../../skills/dispatch/references/templates/explorer-brief.md)).
- **Script-owned Git check:** `lint run` checks cited paths against the map's `Commit:`, so explorers run no Git or path commands, and only a map that passes on its current bytes is relied on.
- **Explorer nesting:** [ADR 0015](0015-subagent-routing-and-dispatch-rules.md) owns it.

### Critique and options

[Spec authoring](../../skills/dispatch/references/spec-authoring.md#resolve-and-author) owns the critique, the approach options, `grilling` and the confirmation exchange.

- **Critique after grounding:** It uses verified facts, so premise flaws surface before intent confirmation. Plan review looks again.
- **Rule out before asking:** The premise step looks for evidence against each proposal instead of stating that the premise holds. From 2026-12-25 to 2026-12-28 the user asked seven times whether proposed work was worth doing. Of the five answers in local transcripts, four dropped most or all of the proposal and one shrank it, on evidence that Dispatch could already read. One session had read the earlier wording, which listed recurrence and existing mechanisms, and still proposed two changes that existing rules covered.
- **Only its own proposals:** Dispatch drops what it proposed, never what the user asked for, because that would change their intent. The confirmation frame shows the strongest case against the work and the spec records it, so the user and the reviewers can see a skipped test.
- **Reproduce before the cause:** Two studies skipped this rule because they knew of no such case. But an earlier fix built on a wrong diagnosis had repaired nothing, and a later run told the user twice that a site blocked a loader, when the app's own detector was wrong. The rule asks for no committed test and no launch.
- **Plan review as the second look:** Its reviewers already run and are independent, and about half of the cost of 11 `implement` runs measured on 2026-12-27 and 2026-12-28 came after it. Code review comes too late to save that cost.
- **Rejected: a separate research step with a verdict file.** It adds an agent and about three main-agent turns to every run, while in the past cases the same agent found the evidence once it was asked. Reconsider it if, in the next five runs where Dispatch proposes the work, the user still has to ask whether the work is worth doing.
- **Rejected: a principles skill and a project goals field.** Host rules already carry principles, and no run was found to fail for lack of a goal. In [one study](https://arxiv.org/abs/2602.11988), context files written by developers raised cost by up to 19% with no significant gain in success.
- **Options:** Two or three grounded approaches, simplest viable first, with their costs give the user ideas and sharpen the solution. Two triggers bring them: an ambiguous request (several readings fit) and a real trade-off. Trade-offs alone were the trigger before, and a vague request then reached a spec on one untested approach, so ambiguity was added back. A clear request with one viable approach states that approach and why, with no invented alternative, so the critique adds no padding.
- **Grilling before options:** When a decision is open, `grilling` is the first action of the critique, before any option is shown or a spec is written, because none of 11 measured runs invoked it while the rule named it last. Options shown first do not count as it.
- **Few rounds:** Only decisions that grounding cannot answer go to the user. The other calls are stated assumptions, and the closing confirmation adds no separate round trip.
- **Rejected: the `brainstorming` skill as a whole.** It repeats grounding, writes a foreign spec and hands off to another planning flow. Dispatch adopts its upstream elements as spec-stage rules: approach options with a recommendation, text sketches, question admission, the open why question, the short path, grounded playback and the self-check. `grilling` adds clarification while Dispatch keeps canonical artifact ownership.

### Reading budget

- **Decides only the split:** An explorer splits its topic only when the expected reading exceeds the budget that `brief explorer` and the doctor's `readingBudget` render. The budget never ends coverage early.
- **Called a split threshold in the brief:** 5 of 31 map explorers in local transcripts skipped questions and gave the "reading budget" as the reason, although the brief told them to finish past it. That the name caused this is an assumption, so count such stops again before adding a rule.
- **Close gaps before listing them:** At least 13 of 63 explorer replies from 2026-12-28 to 2026-12-31 left repository or session files unread or untraced, and none gave the threshold as the reason. That is a text-search count, and not every item mattered. The median run already made 30 tool calls over 142 KB of output, so asking for more depth in general was rejected: it gives no end to check. The brief instead lets an explorer leave open only what is out of scope or reading cannot settle. The benefit is not measured, so count such replies again before strengthening or dropping the rule.
- **Unit:** The platform token limit converts at one byte of file and command output per token, because an agent can add up file sizes but cannot see its own token count.
- **Basis:** 330 explorer launches on the Claude host, where startup plus about 0.66 tokens per byte of tool output (r² 0.66) put a 150 KB launch near 147,000 tokens. Only that host is measured, so the conversion is an assumption for other hosts until grounding diagnostics show otherwise.
- **Sample limit back to 150,000:** The sample raised the Claude limit to 200,000, then returned it to 150,000. In 1,552 Haiku agents of this repository from 2026-11-26 to 2026-12-25, 1,242 passed the 100,000-token price step, and the higher rate was about $294 of $396 at list prices. 100,000 was not chosen for the sample: a replay of 352 explorers gives $55 instead of $73, but it is a best case, needs about 40% more explorers, and its effect on missed links between files is not measured.

### Level

- **After the artifact:** An explicit level stays. Otherwise the level follows the authored and linted plan or design, the artifact that needs reviews, so grounding informs it. [Run level](../../skills/dispatch/references/spec-stage.md#run-level) owns proposal, confirmation, raising and resolution, and the [configuration guide](../../skills/dispatch/references/readme/configuration.md#understand-levels-and-pins) owns the rubric.

## Consequences

- Every standalone review and every small request pays for explorers before it starts.
- Only the rule and the `session init` text enforce grounding, so compliance rests on the orchestrator.
- A walkthrough is for people and settles no request ([ADR 0027](0027-portable-html-walkthrough.md)). A plan carries no commit pin, so its currency rests on the check at source, not on `lint run`.
- A reply that changes a requirement, a decision or the scope makes part of the early map stale, so it costs a follow-up to the explorer or a new scope round.
- Explorer configuration does not depend on the level, and the spec template does not vary by level.
