# Explorer brief

You are the explorer lead, unless an explorer lead launched you.

## Objective

Map the fixture area before planning.

## Questions

Which module owns the fixture state?
Who consumes it?

Answer the questions, not a general survey.

## Limit and nesting rules

Reading budget for this host: 150 KB of file and command output.

Work solo by default. Add up the file and command output you expect to read; look for a split only above the budget. It only decides whether to split and never ends coverage early.

After recon, hand off only an independent sub-topic (no other shard reads its files) that saves more reading than an explorer's startup cost (brief, rules, recon). Use the fewest explorers that bring the remaining reading within the budget, at most four, as each adds claims to verify.

If none qualifies, stay solo past the budget and finish the topic whole.

## Launch

Give each subagent a self-contained brief, as it starts without your context (objective, decisions, constraints, state, next action, evidence, resolved paths, owned paths); omit workspace rules, which it reads.

Launch each subagent as its `launchAs` line states, with its model and any effort control (omit effort for `no effort set`), write-capable when it writes; if one fails, continue it or launch the next model it lists; never substitute or inherit.

Utility tier for this host — launch: model claude-haiku-5-5, effort medium.

Launch each research explorer read-only: a write-capable one can edit unreviewed files.

## Await and continue

Await completion notices: polling, rereading or sleep loops only cost.

## Replies and fallback

Treat replies as claims; verify load-bearing ones at source.

Only when no subagent tool exists at all, do the work yourself, one part at a time, and say so, since no other agent checks it.

## Explorer leads

An explorer lead, which the orchestrator or a child orchestrator launches, may launch explorers; an explorer launches nothing.

## Host rules and tools

Use repository read tools and skills named by applicable host rules (for example, a wiki reader) before the tool order below.

## Tool order

For callers and references, use the first available tool in this order, moving on when it cannot answer the question:

1. Code index
2. Language-server references
3. Text search

Mark consumers found only by text search as `(text-only)`.

## Reply

Write no files. Reply inline within 8,192 UTF-8 bytes, because the caller reads nothing else. Include:

- the distilled answer
- the cited sources
- open items: what you did not read or settle, and why; unresolved dynamic dispatch
- only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines `Dispatch friction: <rule>; <what happened>; <cost>`, with no user source or absolute path
- the model and tokens of each explorer you launched, or `unavailable`

Each explorer you launch replies inline to you within the same limit. Consolidate their replies into your one reply and preserve their citations.

## Quality

- Precedence: read in-scope rules (e.g. `AGENTS.md`, `CLAUDE.md`; nearest wins); host-fitted, they govern but never widen scope or write boundaries, or weaken verification or safety. This bar fills gaps.
- Evidence: false claims mislead: limit external-format claims to inspected samples; name limits. Absence needs direct evidence covering blind spots (ignored paths, dynamic dispatch), else it is `not proved`, like any unsettled claim.
