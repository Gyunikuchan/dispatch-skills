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
- **Session data stays out:** chat quotes, hashes, raw records and local paths remain in the session folder, because the file is meant to be passed on.

Rejected: HTML plus a Markdown copy; a cheap model that drafts the story; records with no authored text (they keep jargon that a reader cannot follow); a "safe to merge" verdict; a link to the commit instead of diffs; a cold read on every run. An `explain` verb that writes the page for work with no plan is left for a separate change.

## Consequences

- Delivery and completion need a valid story at every risk level. The story replaces the `focus` record.
- GitHub and Gmail show HTML as raw code, so a recipient downloads the file and opens it in a browser.
