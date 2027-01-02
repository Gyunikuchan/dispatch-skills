# ADR 0028: Design increments run in the orchestrator

- **Status**: Accepted
- **Date**: 2027-01-02
- **Updated**: 2027-01-02
- **Audience**: Maintainers

## Context

The orchestrator delivered each design increment through a child orchestrator: a subagent that planned, built, verified and landed the increment. Seven design runs with 26 children cost $1,279 at list price: the children $704, other subagents $428 and the parent orchestrator $147.

Cache rewrites after waits cost the children $273. On Claude Code the prompt cache of a subagent lasts 5 minutes and that of the main conversation 1 hour, so a child that waited for longer wrote its whole context again. No two children of these runs ever overlapped, so the one thing that a child added, parallel work, was never used.

## Decision

- **One orchestrator:** On every platform the orchestrator runs the increments itself, one at a time in dependency order ([design implement](../../skills/dispatch/references/verbs/design-implement.md)).
- **Sessions stay:** Each increment keeps its own session, because plans, reviews, commits, cost and recovery are recorded per session.
- **No parallel relation:** The fields that declared which increments could run together are gone, because nothing reads them.
- **Recovery:** A resumed increment session names its design session, which before only the parent orchestrator held, and a landed increment leads back to it.

Rejected:

- **Removal on Claude Code only:** it keeps two ways to run an increment.
- **An agent file with a longer cache for children:** the user wants no agent files.
- **A 1-hour cache for every subagent:** it saves 12% on design runs and is 8% dearer on other runs.
- **A timer that wakes the child:** a live test on 2 January 2027 showed that an agent launched by a child blocks that child, so the timer cannot wake it.
- **Record the findings only:** it leaves the cost.

## Consequences

- The saving of about 16% on a design run is an estimate at equal turns. Other platforms have no cost data.
- **What the next design run must show:** on Claude Code, an orchestrator cost per completed increment near $25 at list price (before, children and parent together cost about $33). The change then stands. Otherwise measure again how much context grows from one increment to the next, because one conversation now carries it across increments.
- That run also notes its accepted `MUST` findings of code review per increment, because no earlier count exists to judge the effect on quality.
