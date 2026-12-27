# ADR 0027: Portable HTML walkthrough for human reviewers

- **Status**: Accepted
- **Date**: 2026-12-25
- **Updated**: 2026-12-27
- **Audience**: Maintainers

## Context

A walkthrough must let a reader with no context understand a change and decide whether to trust it. The Markdown walkthrough opened with counts and criterion IDs, did not explain the problem, showed no code and linked to evidence that only existed in the author's session folder. It ran to 1,700 to 5,000 words.

## Decision

- **One HTML file, no Markdown copy.** It is self-contained, so it can be passed on. A second document would need its own upkeep, and only people need this one. Agents read no walkthrough as a source of facts: later increments read the earlier plans and landed commits.
- **The host writes, the toolkit designs.** The host writes a short [story](../../skills/dispatch/references/templates/walkthrough.md#story) with a limit on visible words; the toolkit owns status, proof labels, code, diffs and layout. The host already knows the story, while a cheaper drafter must first reread the spec, plan and diff. The limit covers only visible text, so a large change loses no information to it; expandable detail never holds the only sign of a problem.
- **The word limit is advice.** `report render` and `report complete` name the excess, and delivery goes on, because length is neither a user gate nor work loss. Rejected: a refusal above the limit (a finished change waits for a text edit).
- **Status never says safe.** Fixed rules give `No open blockers` or `Needs your decision`, proof labels come from the records, and no toolkit text calls the change safe to merge, because a verdict invites approval without examination. Proof sits beside each idea, so the reader need not match claims to a separate section.
- **The page prints the recorded evidence.** The verifier words each claim, action and result for a newcomer, and the page prints those words, so the host writes no fact twice and cannot make a result sound better than its record. The story replaces a record's words only where the record is unclear. Rejected: a host-written proof part of up to three tries (it writes the same facts again); a visible table of all claims (up to 23 rows).
- **Limits are replaced, not added to.** Each verification pass states the limits that still hold, so a limit that a later pass disproves cannot linger, and the page does not add up old lists. A pass that omits the list keeps the last one, and a re-check without a verifier only adds, because the host that writes it has not seen the list. Rejected: a union of all lists (it keeps limits that a later pass disproved); one list added per pass (old entries stay after they stop being true).
- **Code lines fold.** Excerpts take much space and often show boilerplate, so each one sits behind its caption and one click shows it. Rejected: one visible excerpt of up to 8 lines per idea (code stays in view, at the cost of a longer page).
- **Cost and time on every page.** A script fills the `Cost and time` section from the measurement that also feeds the [diagnostics report](0019-diagnostics-and-cost-estimates.md), with diagnostics on or off, so no agent spends a token and the two cannot differ. Everyone who gets the page sees it, because the user wants it there and one more setting costs attention. It says nothing beyond cost, time, models and agent roles. A figure that was not measured says so and never reads 0, and a failed measurement leaves a section that says so. Rejected: a setting that hides the section (one more setting without a known need).
- **Reviews on every page.** A `Reviews` section follows `Cost and time`, drawn from the same measurement at no token cost. It shows two bar charts: the kinds of problem that the reviewers raised, then each reviewer's accepted issues, split into those only it reported, those others reported too, and those not accepted. Rejected: a catch map with one column per issue (squares get narrow above about 50 issues) and a grid of reviewers against kinds of problem (most runs have too few issues per cell); the user chose the simplest to read. No combined score, because its weights would be arbitrary.
- **HTML and CSS only.** The section's filter and fold need no script. Rejected: a script for zoom and free filters, which weakens the protection of a file that is passed on and shows source code.
- **Layout: cost against time.** Totals, a one-line takeaway, a filter by who spent it, the stages ranked by cost with time opposite, then a fold with the costliest agents, so a stage that costs much for its time is visible. Rejected: a timeline of the run (it shows when each stage ran and waited, but does not rank them) and a cost map by area (small stages get cramped labels).
- **One cold read** on medium and high risk. After a long run the host cannot judge what a newcomer misses. The read costs about 70,000 utility-tier tokens, mostly startup, so low risk has none and there is no second pass. The read leaves out `Cost and time` and `Reviews`, because the agent would spend tokens on figures that no story can change.
- **Diffs in the file**, folded and size-limited, so a reader can check a claim without the repository. Anyone who receives the file receives that source code.
- **A change after delivery reopens the session.** It takes the late-fix path (checks, a light review and a proof decision) and lands as its own commit, because the page earns trust from its proof labels, so new code needs the same proof as the rest. The cost is a full check run and a light review even for one line. It gets no second cold read.
- **The page is rewritten, with a list of updates.** The same file explains the work as it now stands, so a new reader gets one story, and "Updated since the first version" shows a returning reader what is new. Diffs cover only files that this work touched and mark those that other commits also changed.
- **Outside commits join only by name**, because the user or another agent may already have made the change, while unrelated work must stay out.
- **A squash only on request.** The final report offers it when it is safe; the toolkit does it, because the page and the records cite the commits that it replaces. Separate commits let a returning reviewer read only the new part.
- **Delivered sessions only.** The page covers work that a Dispatch session delivered, because its status and proof labels come from the records of that session.
- **Session data stays out:** chat quotes, hashes, raw records and local paths remain in the session folder, because the file is meant to be passed on. Of the data about the run itself, `Cost and time` adds only costs, times, counts, stage and model names and agent roles, and `Reviews` adds only counts and severities of issues, kinds of problem and the model names of reviewers, with no session or host id.

Rejected: HTML plus a Markdown copy; a cheap model that drafts the story; records with no host wording where a record is unclear (they keep jargon that a reader cannot follow); a "safe to merge" verdict; a link to the commit instead of diffs; a cold read on every run.

Rejected for changes after delivery: a direct edit that only refreshes the page (it mixes proven and unproven code); an update section added at the end each time (a new reader must piece together the final state); every commit since the delivery (it pulls in unrelated work); a squash question after every edit (it interrupts each time, and an early squash is repeated); a squash without asking (it hides what changed and rewrites commits that may be shared); leaving the squash to the code host's merge (it helps only a merge through a pull request).

## Consequences

- Delivery and completion need a valid story at every risk level. The story replaces the `focus` record.
- GitHub and Gmail show HTML as raw code, so a recipient downloads the file and opens it in a browser.
