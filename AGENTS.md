# Dispatch Skills Agent Guide

## Principles

Dispatch makes the host agent the user's deputy: it orchestrates native subagents and external platform delegates to deliver verified work at proportional cost and minimal routine user coordination.

- **User deputy:** The user's attention is the scarcest resource, so the host agent settles what evidence can settle (e.g., verifying facts, adjudicating platform delegate findings against source) and escalates only material blockers and intent decisions via the [Decision Frame](skills/dispatch/references/decision-frame.md), pausing at [user gates](skills/dispatch/references/decision-frame.md#user-gate-boundaries).
- **Proportional assurance:** Match workflow depth, cost, and speed to task risk, since over-checking wastes cost and under-checking ships defects; preserve acceptance and safety boundaries.
- **AX / DX / UX balance:** Evaluate changes across **AX** (agent reliability and total run cost), **DX** (maintainer ergonomics), and **UX** (user outcomes). Protect **UX** and **AX** first; improve **DX** only where it costs users and agents nothing at runtime.
- **Lean context:** Context spends tokens and attention on every turn, and an agent rereads its instructions after every compaction, so give each agent only what its current step needs, and split guidance where the work changes stage, each part complete alone. Judge cuts by total run cost (input tokens, thinking tokens, retries and tool turns), not one file's bytes: cryptic prose spends more in reasoning and rework than it saves. Within a stage, inline what most runs read, since each followed pointer costs a tool turn plus the whole target, and point to the narrowest section for what few runs need (e.g., linked artifacts, on-demand script output, distilled explorer replies). Opt-in features such as diagnostics cost zero tokens while off: load their instructions only when enabled. A script may still record, while one is off, what cannot be recovered later, if that costs no tokens and stays in the session folder.
- **File handoffs:** Hand context between agents (orchestrator, subagents, platform delegates) through structured files rather than messages: written once and referenced by path, each receiver gets complete context and no sender pays output tokens to repeat it.
- **Compaction-safe:** A user's run can outlast several compactions, within and across stages, and each leaves the host agent only a summary and the disk. Design every stage so that decisions, rulings and progress reach the disk as they happen, and so that resuming restores the big picture (objective, scope, user decisions, stages done and owed) before the next action; without it, an agent follows steps correctly toward the wrong result.
- **Scripts as spine:** Scripts run deterministic work cheaper and more reliably than prose an agent must follow; a check earns its place only when the fault it catches costs more than its friction (e.g., warn on likely drift, block only to protect a user gate or prevent work loss).
- **Native autonomy:** Each platform's own reasoning loop and tools are its strength, so Dispatch coordinates agents through shared routing, outcomes, constraints, and evidence requirements, and leaves the method to them. It fixes a method only where a script does deterministic work or where a hard limit protects safety, a user gate, or work from loss.
- **Host neutrality:** Dispatch must fit any host repo and platform, so derive language, tooling, commands, and paths from the host's repo, rules, and plan; impose nothing from this repo (e.g., its Node tooling) and keep skills composable with the host's own. An incident here may prompt a shipped rule, but the rule must also help an unrelated repo; a rule that holds only when Dispatch changes itself goes in [self-build.md](skills/dispatch/references/self-build.md).

## Communication and Scope

Write ASD-STE100: clear, terse prose, exact terms, code, and units; link artifacts/logs with forward-slash relative paths instead of long traces.

Report adjacent findings while staying in scope; suggest simpler alternatives.

For breaking changes, adopt the simpler current behaviour and drop legacy support unless instructed otherwise. When removing behaviour, delete its references, lint checks/overrides, tests, and guards.

## Architecture

- **Shipped skills (`skills/`):** `dispatch` owns all logic and references; `dispatch-*` siblings are thin verb aliases that `dispatch` never references. Reference skills by name or sibling-relative `<skills-dir>` paths. When editing `dispatch` in this checkout, follow [self-build.md](skills/dispatch/references/self-build.md).
- **Maintainer and vendored skills (`.agents/skills/`):** Entries in `skills-lock.json` are external and read-only—adapt them via maintainer-owned files (`AGENTS.md`, root skills, or scripts). Non-symlinked repo entries outside `skills-lock.json` are internal maintainer skills, not shipped in npm.

## Documentation Standards

Integrate edits into existing structure—rephrase, reorder, and prune before adding text. Keep each rule in one canonical home; inline in `skills/dispatch/SKILL.md` only when every branch needs it.

- **Human docs (`README.md`, `skills/dispatch/references/readme/`):** Structure around user tasks with realistic examples, setups, limits, and recovery, matching the root and `dispatch` READMEs.
- **Agent prose:** Follow [writing-for-agents](.agents/skills/writing-for-agents/SKILL.md) for all agent-read text, including script output. Before you add or change a rule, check it against the rules it touches (its canonical home, `skills/dispatch/SKILL.md`, and any reference that links to it), quote both sides of any conflict, and resolve each contradiction by rewriting the existing rule rather than adding an exception, because an agent given conflicting rules picks one at random. Prefer principles to method rules, and give each principle, outcome, or constraint its why: the why lets agents handle cases no rule anticipated and outlasts code changes, while each method rule dilutes attention on the rest and can override a better native plan. State only hard requirements (e.g., safety, data-loss, user-gate invariants) as rigid rules, because every other ban also stops the runs where the banned step is right; add examples only where they sharpen a boundary.
- **Quality bar:** Edit only the tagged source `skills/dispatch/references/templates/quality-bar.md`; `npm run maintain` writes its comment-free copy `skills/dispatch/references/quality-bar.md`, which agents read directly and nobody edits, because direct reads pay for no tag bytes.
- **Exported files (walkthrough page, `diagnostics.md`, `diagnostics.json`):** They leave the user's machine, and their reader, a person or a fresh agent, has no session, transcript or repository. So make each stand alone, state once what shaped the run, point to no local file, and add no project content to diagnostics ([ADR 0019](docs/decisions/0019-diagnostics-and-cost-estimates.md), [ADR 0027](docs/decisions/0027-portable-html-walkthrough.md)).
- **Knowledge base (`docs/`):** Put active ADRs and long-term rationale in `docs/decisions/` (indexed in [docs/decisions/README.md](docs/decisions/README.md)); put operational rules in `skills/dispatch/references/`. Name a constant instead of copying its value, because the copy drifts.
- **Terminology:** Use [glossary.md](skills/dispatch/references/glossary.md) for canonical terms; `scripts/check-terms.ts` enforces it.

## Code and Cross-Platform Conventions

Write commands and scripts for macOS, Windows, and Linux (`zsh`, `bash`, PowerShell) across every supported host ([platforms.md](skills/dispatch/references/platforms.md)), using universal shell syntax or Node scripts with explicit environment branches.

- **CodeGraph:** Query CodeGraph (`codegraph_explore` MCP, else `npx --no codegraph explore "<symbols>"`) before grep/find or reading code; read returned ranges (whole for non-code/small files). Run `node scripts/codegraph-index.ts` once per session without MCP, or when CodeGraph reports another worktree's index or none.
- **Naming and paths:** Use kebab-case for skill IDs, filenames, and slugs. Use Node `path` in scripts.
- **Scratch:** Store transient artifacts in `.scratch/`; commit them only when instructed.
- **Comments:** Add a comment only for rationale the code cannot convey, in one clause, or as a readability marker: `// SECTION:` for major segments or platform/mode branches, `// NOTE:` for workarounds. Preserve active `TODO:` / `FIXME:` markers.

## Verification

- **Focused tests:** Run every modified and impacted test file unfiltered with `npm run test:file` before aggregate verification. Before replying, writers also run `npx vp check <changed paths>` and, for changes under `skills/dispatch/`, `npm run test:file -- tests/integration/structural-targets.test.ts tests/integration/path-bytes.test.ts`, because lint, format and size faults otherwise surface only at integration; plan authors list both as fast checks.
- **Aggregate suites:** The full suites prove the tree that is delivered, once: after the last edit of a build or of a follow-up, run the plan's command list, then `npm run maintain` (it ends with `npm test`, the suite the plan's command list uses), then `npm run test:e2e` for a toolkit, Git or subprocess change, included commits too. A commit made directly after a delivery takes only the affected tests, because finalising proves it. Skip a suite that already passed on the same Git tree. Run `npm run test:e2e` in the background after `npm run maintain` ends, never beside it: both suites start processes on every core, and the overlap pushes the e2e wait past the prompt-cache lifetime.
- **Walkthrough page:** Check a change to the walkthrough page on a real delivered session with `node scripts/check-walkthrough.ts <commit> <session folder> <output folder>`.
- **Test layers:** Test each behaviour at the cheapest layer that can observe it, because every layer up costs on every run: in memory by default, physical FS only for byte/storage checks, `tests/e2e/` only when the oracle needs real Git, process, or OS semantics. Keep `npm run test:e2e` within 180s wall and each e2e file within 60s (the reporter warns): test logic through fakes in the unit tier, and keep in `tests/e2e/` the contract tests that prove each fake matches its real dependency. Apply [quality-bar.md § testing](skills/dispatch/references/quality-bar.md#testing) for retention, oracles, and naming.
- **Pack ceilings:** Keep text rendered into actor packs within `PACK_CEILINGS`, which `npm test` enforces through `tests/integration/path-bytes.test.ts`; `node scripts/path-bytes.ts --report` prints them.
- **Pinned files in plans:** The task whose change can exceed a size ceiling or alter a golden owns that file as `[MODIFY]` or `[GENERATED]`, because a raised ceiling or changed golden alters what an actor reads, a decision that the plan makes.
- **Toolkit changes:** Test every caller family, including failures after each durable boundary. Run candidate toolkit code only against disposable repositories that you create and remove, never the real session, because a candidate defect can corrupt its records.
- **Generated files:** Declare every affected `[GENERATED]` output rewritten by `npm run maintain` in the plan: `skills/dispatch/references/quality-bar.md`, `skills/dispatch/references/toolkit.md` contract regions, `skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts`, `skills/dispatch/scripts/toolkit/domain/components.ts`, `tests/fixtures/brief-golden/*.md`, and `skills/dispatch/skill-hashes.json`.
- **Clean implementation:** Verify the finished change against [quality-bar.md § shared](skills/dispatch/references/quality-bar.md#shared) maintainability.

## Long-Running Work and Handoff

Wait event-driven: start commands or dispatched agents once, reuse handles across waits, and await completion, blockers, or user input (30m fallback) without polling or intermediate reads. Instruct dispatched agents to report only completion or material blockers.

An approved `dispatch-implement` run ends in one local caller commit through `worktree deliver`: the user's plan approval is the instruction to commit, so deliver without a further request. Delivery never pushes.

Report completed edit tasks as:

1. **Delivered behaviour** — concise structural, logic, or doc changes.
2. **Verification status** — one-line summary per suite; name failed or unrun checks, which remain open.
3. **Remaining concerns and artifacts** — unresolved decisions, ADR updates, blockers, and artifact links.

For read-only tasks, report findings and evidence only.
