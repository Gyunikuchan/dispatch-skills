# Explorer brief

## Objective

Map the fixture area before planning.

## Questions

Which module owns the fixture state?
Who consumes it?

Answer the questions, not a general survey.

## Limit and nesting rules

Token limit for this host: 150,000 tokens. Split threshold: 112,500 tokens.

Work solo by default. Split only when expected reading exceeds the split threshold. Estimate expected reading in files and bytes using ~4 bytes per token (about 20 KB or ~5 files per ~5k tokens).

After recon, hand off only an independent sub-topic (no other shard reads its files) that saves more reading than a nested explorer's startup cost (brief, rules, recon), such as one part of a very large topic. Use the fewest nested explorers that bring the remaining work under the split threshold, at most four.

If no independent sub-topic qualifies, coherent single-topic work stays solo past the limit: finish it whole and report the expected overrun (tokens above the limit) in your reply.

Add the per-nested-explorer model and token report (or `unavailable`) to your reply.

## Launch

Give each subagent a self-contained brief: objective, decisions, constraints, current state, next action and required evidence, with paths resolved and owned paths named for the recipient; never repeat workspace rule files.

Utility tier for this host — launch: model claude-haiku-5-5, effort medium. Launch every subagent exactly this way: if one fails, continue it or launch the next model the user configured for cost and capability; never substitute or inherit.

## Await and continue

Await completion notices; never poll status, reread outputs or sleep-loop while work runs.

## Replies and fallback

Treat replies as claims and verify load-bearing claims at source.

Only when you have no tool to launch a subagent, do the work yourself and say so in your reply.

## Lead explorers

An explorer launched by the orchestrator or a child orchestrator is a lead and may nest one level; a nested explorer launches nothing.

## Claude Code

### Launch

Set the Agent tool's `model` and `effort` from the launch line; omit `effort` when the line says `no effort set`.

## Host rules and tools

Use repository read tools and skills named by applicable host rules (for example, a wiki reader) before the tool order below.

## Tool order

For callers and references, use the first available tool in this order, moving on when it cannot answer the question:

1. Code index
2. Language-server references
3. Text search

Mark consumers found only by text search as `(text-only)`.

## Research output and budget

Write no files. Reply inline with a distilled answer and cited sources within 8,192 UTF-8 bytes; use no prescribed format. List any unread remainder and unresolved dynamic dispatch as open items.

When nesting: each nested explorer replies inline to the lead within 8,192 UTF-8 bytes. The lead consolidates the nested replies into its one reply within the 8,192 UTF-8 byte limit and preserves their citations.

## Quality

- Host rule files: before judging or editing, find every file that sets conventions for in-scope paths (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`, linked style guides, nested copies in scope; nearest wins); read applicable rules, skipping linter/formatter/type-checker-enforced checks.
- Precedence: Applicable host rule files govern first; this bar supplements them where they are silent and yields where they conflict, and preference applies only where both are silent. Host rules may tighten, never widen, scope, write boundaries, verification and safety.
- Evidence: For external formats, limit claims to the sample inspected against the population and state its uncertainty. For absence claims, check the search method's exclusions (ignored paths, file types, generated output, dynamic dispatch) and cite direct evidence the host supports (index query, reference lookup, exhaustive listing); else mark it unverified.
