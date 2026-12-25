# ADR 0027: Portable HTML walkthrough for human reviewers

- **Status**: Accepted
- **Date**: 2026-12-25
- **Audience**: Maintainers

## Context

A walkthrough must let a reader with no context understand a change and decide whether to trust it. The Markdown walkthrough opened with counts and criterion IDs, did not explain the problem, showed no code and linked to evidence that only existed in the author's session folder. It ran to 1,700 to 5,000 words.

## Decision

- **One HTML file, no Markdown copy.** It is self-contained, so it can be passed on. A second document would need its own upkeep, and only people need this one. Agents read no walkthrough as a source of facts: later increments read the earlier plans and landed commits.
- **The host writes, the toolkit designs.** The host writes a short [story](../../skills/dispatch/references/templates/walkthrough.md#story) with a limit on visible words; the toolkit owns status, proof labels, code, diffs and layout. The host already knows the story, while a cheaper drafter must first reread the spec, plan and diff. The limit covers only visible text, so a large change loses no information to it; expandable detail never holds the only sign of a problem.
- **Status never says safe.** Fixed rules give `No open blockers` or `Needs your decision`, proof labels come from the records, and no toolkit text calls the change safe to merge, because a verdict invites approval without examination. Proof sits beside each idea, so the reader need not match claims to a separate section.
- **One cold read** on medium and high risk. After a long run the host cannot judge what a newcomer misses. The read costs about 70,000 utility-tier tokens, mostly startup, so low risk has none and there is no second pass.
- **Diffs in the file**, folded and size-limited, so a reader can check a claim without the repository. Anyone who receives the file receives that source code.
- **A change after delivery reopens the session.** It takes the late-fix path (checks, a light review and a proof decision) and lands as its own commit, because the page earns trust from its proof labels, so new code needs the same proof as the rest. The cost is a full check run and a light review even for one line. It gets no second cold read.
- **The page is rewritten, with a list of updates.** The same file explains the work as it now stands, so a new reader gets one story, and "Updated since the first version" shows a returning reader what is new. Diffs cover only files that this work touched and mark those that other commits also changed.
- **Outside commits join only by name**, because the user or another agent may already have made the change, while unrelated work must stay out.
- **A squash only on request.** The final report offers it when it is safe; the toolkit does it, because the page and the records cite the commits that it replaces. Separate commits let a returning reviewer read only the new part.
- **Delivered sessions only.** The page covers work that a Dispatch session delivered, because its status and proof labels come from the records of that session.
- **Session data stays out:** chat quotes, hashes, raw records and local paths remain in the session folder, because the file is meant to be passed on.

Rejected: HTML plus a Markdown copy; a cheap model that drafts the story; records with no authored text (they keep jargon that a reader cannot follow); a "safe to merge" verdict; a link to the commit instead of diffs; a cold read on every run.

Rejected for changes after delivery: a direct edit that only refreshes the page (it mixes proven and unproven code); an update section added at the end each time (a new reader must piece together the final state); every commit since the delivery (it pulls in unrelated work); a squash question after every edit (it interrupts each time, and an early squash is repeated); a squash without asking (it hides what changed and rewrites commits that may be shared); leaving the squash to the code host's merge (it helps only a merge through a pull request).

## Consequences

- Delivery and completion need a valid story at every risk level. The story replaces the `focus` record.
- GitHub and Gmail show HTML as raw code, so a recipient downloads the file and opens it in a browser.
