# ADR 0009: Shared quality bar, host-rule precedence and per-actor context packs

- **Status**: Accepted
- **Date**: 2026-10-15
- **Updated**: 2027-01-01
- **Audience**: Maintainers
- **Absorbs**: ADR 0017 (per-actor context packs with byte budgets), ADR 0024 (principle-guide contracts)

## Context

Writers and reviewers need the same quality criteria before work starts; reviewer-only rules create avoidable fix rounds. Unclear precedence lets Dispatch defaults conflict with deliberate host conventions.

Each actor also needs a focused context pack with only the rules for its task. Copies of one rule drift, and duplicate context costs tokens.

## Decision

### One quality bar, host rules first

- **One source:** Shared, code, plan and design criteria live in one [quality bar](../../skills/dispatch/references/templates/quality-bar.md). Prompts and authoring guidance point to it or render from it; they keep no copies. The quality bar owns quality criteria, not execution machinery.
- **Generated reader copy:** Agents that read the bar directly load `skills/dispatch/references/quality-bar.md`, which `npm run maintain` generates without HTML comments and without strictly `<!-- for: writer -->`-only blocks, because direct reads would pay for markup and writer-brief duplicates they do not use. The `<!-- for: author -->` block holds the direct-reader Git boundary and orchestrator detached-worktree exception, which the copy keeps and rendered actor packs omit. `domain/quality-bar.ts` reads the markup for both. Maintainers edit only the source.
- **Precedence by kind of rule:** Substance (correctness, robustness, security, the simplicity floor) follows host rules, then the bar. Form (naming, structure, idioms, error-handling pattern) follows host rules, then surrounding or similar code, then the bar. Why: the bar's form defaults would otherwise override local style, which breaks consistency in the host repository and contradicts the reviewer rule that a pattern matching local convention is no finding. A writer follows a defective convention within scope and reports it once.
- **Precedence widens nothing:** It does not expand approved scope or relax write, verification or safety boundaries. Host rules may add verifications, which the verifier lead runs ([ADR 0018](0018-verification-stage-order-and-naming.md)).
- **Conflict reports:** Writers and verifiers report conflicts between host rules and their brief. Reviewers get no such instruction: precedence already makes them judge against host rules, and an instruction to drop conflicts could hide an artifact that contradicts a host rule.
- **Ranked rules with reasons:** User intent, functional correctness and the simplicity floor come first and are never traded for brevity, because dropped or broken behaviour ships a defect. Maintainability and [proportionality](#proportionality) come second. Why: without one order, "be thorough" and "be simple" conflict, and each agent settles the conflict its own way. The review prompts, [review-severity.md](../../skills/dispatch/references/templates/review-severity.md) and [review-rules.md](../../skills/dispatch/references/review-rules.md) follow the same order ([ADR 0005](0005-review-rounds-policy.md)).
- **Writer cleanup:** After the checks pass, the writer cleans its production diff once ([writer brief](../../skills/dispatch/references/templates/writer-brief.md) step 3). Why: the writer holds the context to tell a needless guard from a required one, and an unchecked cleanup edit could break work that already passed.
- **Plain over short:** The simplicity order alone rewards deletion, so an agent could meet it with dense code that is hard to read; the bar therefore ranks plain code above short code. Rejected: a separate simplifier stage, because it repeats the writer cleanup and code review for one more launch; a list of style rules, because it imposes one language's taste on every host repository.
- **Writer test deletion:** The writer deletes each of its own tests that misses the testing bar, because no later stage prunes them ([ADR 0018](0018-verification-stage-order-and-naming.md)).

### Proportionality

- **One home:** The quality bar's [`Proportionality` bullet](../../skills/dispatch/references/templates/quality-bar.md#shared) alone says when defensive work earns its place: reachable trigger and harm above cost, with the simplicity floor always qualifying. No other bullet requires failure handling without this test. Why: each guard is permanent reading and maintenance cost and a new surface for review findings.
- **Fix bar:** A fix removes the cause for every reachable trigger with the smallest change, so it adds no guard for an unreachable state.
- **Rejected: an unconditional "cover reachable failure states, fail closed" rule,** which grows the code that it meant to harden.
- **Evidence:** Across four sessions the orchestrator accepted 25 of about 35 `contrived` findings, and 15 of 16 "unhandled mechanism" claims on fixes were confirmed, so each fix added states that the next round probed.
- **Limits:** The counts come from the ledgers of those four sessions. Reachability stays an agent judgement, so the text names the trigger path to check, not a mechanical test. The bullet adds no check and removes no protection: the simplicity floor, `critical`-is-MUST and rejected-MUST confirmation stay ([ADR 0005](0005-review-rounds-policy.md) records the review side).

### One testing home with a burden on keeping

- **One home:** The quality bar's [`testing` section](../../skills/dispatch/references/templates/quality-bar.md#testing) alone holds test retention and prune rules. A test stays only with a named contract and a regression that only it catches, because each durable test costs run time, tokens and upkeep on every change. [`optimise-tests`](../../.agents/skills/optimise-tests/SKILL.md) points to the bar.
- **Rejected: keep on doubt, with survivor citations required to delete,** which left pruning deleting nothing in 18 of 20 retained runs and contradicted the bar's own prune rule.
- **Each reader gets the bullet that it acts on:** The writer reads one `testing` bullet; code review reads the retention gates and `Prune`; plan review reads its own bullet. Why: the writer's bullet already states what earns a test its place, so the full gates would only add tokens.
- **Rejected: a cue in `Shape` to replace examples with one seeded generated-input test.** In a blind trial, three writers with the cue and three without each fixed both known defects in two small parsers. All three with the cue also fixed two minor edge cases, against one without, but their tests were about 80% longer. Limit: small pure functions that stated their contract.
- **Rating rules go to rating readers:** The coupling and tool-check rules render only for readers that report findings from them. A writer reports no finding and must run its named checks; an explorer judges nothing. A verifier lead derives claims from spec and diff, so it gets the tool-check rule, `Proportionality` (which bounds its probes) and the runtime defect families that tests and review miss.
- **Tests pin the audience:** `prompt.test.ts` asserts that each moved rule renders for exactly the readers that act on it.
- **Review-fix reply protocol:** It stays in the writer brief, because a fix writer gets that brief and its assignment, not `review-rules.md`.

### Principle-based agent guides

Agent guides state principles with their reasons in place of repeated method rules, under [Documentation Standards](../../AGENTS.md#documentation-standards).

- **Why:** A known reason extends to cases that no rule lists, and each method rule dilutes attention on the rest.
- **Hard rows stay imperative:** user gates, safety, data loss, Git constraints and hard limits.
- **Tests pin the kept surface and no sentence:** for example headings, commands, flags, reason codes, anchors and numbers.
- **Toolkit pointers:** No agent guide outside `readme/` links a `toolkit.md` anchor; it uses a `help` pointer.

### Per-actor context packs

- **Audience tags fail closed:** Each actor-facing rule declares its audience in the quality bar. An unknown consumer, unknown tag, count mismatch or untagged bullet in a section that requires tags throws instead of rendering unfiltered text.
- **One orchestrator-side home per rule:** A normative orchestrator rule lives in the reference that its actor loads at the step where it applies (toolkit behaviour in `toolkit.md`, gates in `decision-frame.md`, roles in the `SKILL.md` routing table, verb steps in the verb guide). Other sites link there. A template or quality-bar section that the toolkit renders into a brief is that actor's own home.
- **One source of prior rulings:** Plan and design reviewers read a copy of the artifact with `Review Findings & Resolutions` stripped, so `### Settled in earlier rounds` is the only source. Review tags come from one per-kind allowlist (`REVIEW_TAGS_BY_KIND`).
- **Mode-only brief text:** A brief renders only text that its recipient can apply. For example, the runner that writes the `[DEADLINE]` line also writes the sentence that explains it, so a native slot gets neither.
- **Self-contained briefs:** The toolkit renders a brief only after all required placeholders validate, and refuses a template with a relative link; tests hold the shipped text that fills a slot to the same rule.
- **Writer plan slice:** A writer reads a spec of at most `WHOLE_SPEC_MAX_BYTES` whole, and also a larger one when its task cites no REQ or DEC ID; otherwise it reads the named sections ([spec stage](../../skills/dispatch/references/spec-stage.md#readers-and-document-layers)). Why: a scoped read of a small spec saves fewer bytes than its section lookups cost in tool turns. The [plan template](../../skills/dispatch/references/templates/plan.md) owns which plan parts the brief embeds; planner rationale stays out.
- **Writer excerpts only add:** For a larger spec the brief also quotes each cited ID's section. From the plan's context map it quotes each entry that cites a path in the task's change headings or `Overlap:` lines, so listed consumers come with it; map authors therefore cite the changed path beside its consumers. An entry that also cites a sensitive, unsafe or session-folder path is left out whole, and the brief states only the count. Why: the blocks spare the writer recon lookups, and no other brief content depends on them.
- **Rendered writer quality slice:** The writer brief embeds the `writer` slice of the quality bar and no hand-kept checklist, because a copy drifts and a followed pointer costs a tool turn plus the whole target. It omits `operability`, because a writer owns no runtime surface.
- **Writer pack over its size target:** It stays above the original target by user decision, because every writer rule stays: the shorter rewrite had weakened rules, and each was restored. `PACK_CEILINGS` holds the current size.
- **Verifier changes no test:** The verifier lead and its verifiers prove and never change the tested tree, because a role that also changes it blurs what it proved ([ADR 0018](0018-verification-stage-order-and-naming.md)). They write only in the session verification directory and in disposable copies outside the checkout, and they name a missing test in a concern for a writer to add ([`verify.md`](../../skills/dispatch/references/verbs/verify.md)).

### Phase reads and byte budgets

- **Read the current phase:** The implement guide has a [build part](../../skills/dispatch/references/verbs/implement.md) and a [finish part](../../skills/dispatch/references/verbs/implement-finish.md), and `status show --resume` names in `guide` the one that the next action needs. Why: a long run compacts several times, and each time it reread the steps of both phases. Each part opens with a run outline, so that an agent knows what came before and what is still owed.
- **Design splits the same way:** The [design guide](../../skills/dispatch/references/verbs/design.md) authors and approves a design, [design implement](../../skills/dispatch/references/verbs/design-implement.md) delivers it, and `resume.guide` names the one that the next action needs. Why: an authoring run does not need the increment loop, and increment execution does not need the authoring steps.
- **Stage-gated pointers:** A guide links a reference at the step that needs it, under its condition where only some runs need it, and its headings name the `resume.action` or `reason` that they serve. Why: a resumed run reads only the links of its current step. A pointer that turns conditional leaves the mandatory figure with no text cut, so read a drop in that figure beside the whole-file figure.
- **Recovery text behind its refusal:** A `help` section holds the normal path. Where the recovery text of a refusal stands in another section alone, the contract's `refusalHelp` makes the refusal name that section, so a normal call does not pay for it and no agent has to search.
- **No step-read tables:** A link or a `help <heading>` pointer stands at its step. A `| Step | Reads |` table repeated those links and served as a size probe, and the reading limits, the help section ceiling and the guide limit now cover size.
- **Stated in both implement parts:** Each part must work without the other, so both state the run outline, the setup command rerun after the integration checkout or its dependencies change, that a writer's reply ends its launch, the repair route for a failure (a failed `utility` task or fix goes to `coding`), plan edits under the revision protocol, when to close a session and the user gate on discarded work, and a conditional pointer to on-demand [`implement-recovery.md`](../../skills/dispatch/references/implement-recovery.md) for interruption recovery (single-word resume actions, live-handle checks, and review resume fields). Change both together. `SKILL.md` § Invariants and recovery alone states that a claim (a red check, concern, conflict or scope overrun too) is verified at source before anyone acts on it, and that a refusal is never bypassed, because every verb reads it.
- **Enforced budgets:** Tests enforce limits on each verb's mandatory reading, on `SKILL.md`, on `SKILL.md` plus any one verb guide file (the guide limit), on `hostRules`, on each `help` section and on each actor pack, each slightly above the size measured when set, so a small fix passes and growth fails. The reading figure counts only what every run of a verb reads: a link that the guide states under a condition is not counted. The figures live only in code ([structural targets test](../../tests/integration/structural-targets.test.ts), [`pack-report.ts`](../../scripts/pack-report.ts), [`reading-size.ts`](../../scripts/reading-size.ts)), because a copy here drifts.
- **Whole-file figure:** [`path-bytes.ts --report`](../../scripts/path-bytes.ts) also prints, per verb, the whole bytes of every distinct file that the verb's reads touch, later-phase guides included. Why: the enforced figure counts sections and unconditional links, so it cannot show what an agent pays when it reads a file whole. The figure is informational and has no limit, because a second ceiling on the same text adds upkeep and no protection.
- **Cut before raising:** First cut or merge in the text that the change touches. When that is not enough, raise the limit to 3 to 5% above the new size rather than reword a sentence that the change does not touch, and lower the limit after a large cut. Why: forced trims reworded 20 to 40 unrelated sentences and once inverted a rule, while about 500 spare bytes cost less. Duplicates never justify a raise.

## Consequences

- Authors, writers and reviewers share one standard while host repositories keep their conventions. Applicable criteria add reading cost; fewer fix rounds are an intended benefit, not a measured result.
- `maintain --check`, which `npm test` runs, fails while the generated copy is stale or missing, so a source edit cannot ship without it.
- Packs render deterministically from one rule source under byte budgets that fail closed, and reviewers re-read a duplicate finding only as one row, which carries the defect only for a `MUST`.
