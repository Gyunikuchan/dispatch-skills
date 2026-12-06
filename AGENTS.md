# Dispatch Skills Agent Guide

## Product Objective and Principles

Dispatch turns the host agent into an end-to-end orchestrator across native subagents and external platform delegates—catching flawed assumptions early and verifying delivery with minimal routine human coordination.

- **AX / DX / UX balance:** Evaluate changes across **AX** (agent reliability, context, and tool-call cost), **DX** (maintainer ergonomics), and **UX** (user outcomes). Protect **UX** and **AX** first; use **DX** to serve both without runtime friction.
- **Proportional assurance:** Match workflow depth, cost, and speed to task risk while preserving acceptance and safety boundaries.
- **Native collaboration:** Preserve each platform's native reasoning loop and tools; standardize routing, evidence, and handoffs.
- **Evidence and intent:** Treat platform delegate findings as claims; adjudicate against governing intent, rules, and verified source.
- **Lean context:** Keep always-loaded prose tight; apply progressive disclosure (e.g., pointers, on-demand script output), store evidence in linked artifacts, enforce deterministically over prose, and dispatch multi-file research to native explorers returning distilled, cited replies.
- **Scripts as spine:** Use deterministic scripts to save cost and guide execution. Add checks only for likely, costly faults that instructions and review miss; warn by default, block only to protect a user gate or prevent work loss, and delete checks that impede routine progress or cost more than the fault.
- **Diagnostics:** Zero token overhead when disabled; load instructions and collect metrics only when enabled.
- **Informed handoffs:** State objective, decisions, constraints, state, next action, and verified evidence; link artifacts for detail.
- **Structural least privilege:** Run platform delegates headless and auto-approved with read and write access inside the optional `sandbox`; state no-edit rules in briefs for review, analysis, and research work; scope native writes explicitly ([platforms.md](skills/dispatch/references/platforms.md)); and verify submitted changes independently.
- **Recoverable autonomy:** Automate routine progress in scope, preserve work and durable evidence, recover idempotently, and escalate unresolved blockers.
- **Stack neutrality:** Derive host language, tooling, commands, and paths from the host repo, rules, and plan. This repo's Node tooling is a maintainer choice.
- **Portable composition:** Keep skills standalone and composable across hosts without imposing framework rules on host repos.
- **User deputy:** Equip the host agent to act as the user's deputy; verifying facts, adjudicating claims, and distilling trade-offs autonomously, escalating only material blockers and intent decisions with recommendations and evidence.

## Communication and Ambiguity

Write ASD-STE100: terse prose, exact terms, code, and units; link artifacts/logs with forward-slash relative paths instead of long traces.

Investigate repo facts and intent before consulting the user. When unresolved requirements, constraints, or trade-offs change scope, behavior, or risk, escalate via [Decision Frame](skills/dispatch/references/decision-frame.md) and pause at [user gates](skills/dispatch/references/decision-frame.md#user-gate-boundaries). Continue independent work while a decision is pending; for routine work in scope, state an assumption, proceed, and suggest simpler alternatives. Report adjacent findings while staying in scope.

For breaking changes, adopt the simpler current behavior and drop legacy support unless instructed otherwise. When removing behavior, delete its references, lint checks/overrides, tests, and guards.

## Product Architecture and Key Areas

- **Shipped skills (`skills/`):** `dispatch` owns all runners, drivers, templates, schemas, configs, and references; `dispatch-*` siblings are thin verb aliases that `dispatch` never references (each requires sibling `dispatch` and diagnoses if absent). Reference skills by name or sibling-relative `<skills-dir>` paths. When editing `dispatch` in this checkout, follow [self-build.md](skills/dispatch/references/self-build.md).
- **Maintainer and vendored skills (`.agents/skills/`):** Entries in `skills-lock.json` are external and read-only—adapt them via maintainer-owned files (`AGENTS.md`, root skills, or scripts). Non-symlinked repo entries outside `skills-lock.json` are internal maintainer skills, not shipped in npm.
- **Review and canonical docs:** Read [review-rules.md](skills/dispatch/references/review-rules.md) for review rules, [spec-stage.md](skills/dispatch/references/spec-stage.md#readers-and-document-layers) for Spec/Design/Plan/Walkthrough layers, and [quality-bar.md § spec](skills/dispatch/references/templates/quality-bar.md#spec) for dual-audience layout (human-visible outcomes/visuals, collapsed `<details>` for machine fields and granular detail).

## Documentation Standards

Integrate edits into existing structure—rephrase, reorder, and prune before adding text. Keep each rule in one canonical home; inline in `skills/dispatch/SKILL.md` only when every branch needs it. Cut or consolidate before raising structural ceilings (`SKILL.md` bytes, step budgets, driver LOC); a genuine new rule or behavior may raise a ceiling without user approval if the reason is recorded beside it and reported in handoff (duplicates never justify a raise).

- **Human docs (`README.md`, `references/readme/`):** Structure around user tasks with realistic examples, setups, limits, and recovery, matching the root and `dispatch` READMEs.
- **Agent prose:** Follow [writing-for-agents](.agents/skills/writing-for-agents/SKILL.md) (and `SKILL-MECHANICS.md` for skill frontmatter/routing) across skills, prompts, templates, references, and script-emitted instructions. Prefer principles with concise illustrative examples over prescriptive rules or exhaustive inventories where possible, so skills stay adaptable, succinct, and maintainable; reserve rigid rules for safety, data-loss, and user-gate invariants. Include rationale only when it alters execution.
- **Knowledge base (`docs/`):** Put active ADRs and long-term rationale in `docs/decisions/`; put operational rules in `skills/dispatch/references/`.
- **Terminology:** Use [glossary.md](skills/dispatch/references/glossary.md) as the maintainer source of truth for canonical terms and banned synonyms when editing prose or `scripts/check-terms.ts`.

## Code and Cross-Platform Conventions

Write commands and scripts for macOS, Windows, and Linux (`zsh`, `bash`, PowerShell) across Antigravity, Claude Code, GitHub Copilot, OpenCode, and Codex.

- **CodeGraph:** Query CodeGraph (`codegraph_explore` MCP; fall back to `npx --no codegraph explore "<symbols>"` when MCP is unavailable) before grep/find or reading code and read returned ranges (whole for non-code/small files); if `.codegraph/codegraph.db` is absent, run `npx --no codegraph index` first. Include this in subagent and writer briefs; reasoning voices and platform delegates run it when their brief allows reading.
- **Naming and paths:** Use kebab-case for skill IDs, filenames, and slugs. Use Node `path` in scripts.
- **Shell and TypeScript:** Use universal shell syntax or Node scripts with explicit environment branches. Write native erasable `.ts` with `.ts` relative imports (`tsconfig.json`).
- **Scratch:** Store transient artifacts in `.scratch/`; commit only when instructed.
- **Comments:** Explain non-obvious rationale (quirks, invariants, choices) in one clause; leave mechanics to code. Use `// SECTION:` for major segments or platform/mode branches, `// NOTE:` for workarounds, and preserve active `TODO:` / `FIXME:` markers.

## Verification Details

- **Aggregate suites:** Run plan `Check:` commands and `npm test` (`npm run format` auto-fixes) after the last edit; run `npm run test:e2e` for toolkit, Git, or subprocess changes (CI runs `npm run test:all`). Record evidence per criterion; failed or unrun checks remain open.
- **Focused Node tests:** Run:
  ```text
  node --test --import=./tests/helpers/isolated-temp.ts --import=./tests/helpers/block-spawn.ts --test-reporter=./scripts/test-reporter.ts TEST_FILE
  ```
  Filter a single file with `--test-name-pattern="PATTERN"`. Before aggregate verification, run every modified and impacted test file unfiltered.
- **Brief sizing:** Measure UTF-8 bytes with `node scripts/brief-size.ts <file...>`; save output in `.scratch/` and link in handoff.
- **Test layers:** Keep unit tests in memory; restrict physical FS I/O to byte/storage checks within timing budgets; put real Git/subprocess flows in `tests/e2e/`. Apply [quality-bar.md § testing](skills/dispatch/references/templates/quality-bar.md#testing) for retention, oracles, and naming.
- **Toolkit changes:** List callers with CodeGraph; test every caller family, including failures after each durable boundary.
- **Hash-tracked changes:** Declare `[GENERATED] skills/dispatch/skill-hashes.json` in the plan and run `npm run maintain`.

## Long-Running Work and Handoff

Wait event-driven: start commands or dispatched agents once, reuse handles across waits, and await completion, blockers, or user input (30m fallback) without polling or intermediate reads. Instruct dispatched agents to report only completion or material blockers.

Report completed edit tasks as:

1. **Delivered behaviour** — concise structural, logic, or doc changes.
2. **Verification status** — commands, results, evidence per criterion, and any failed/unrun checks.
3. **Remaining concerns and artifacts** — unresolved decisions, ADR updates, blockers, and artifact links.

For read-only tasks, report findings and evidence only.
