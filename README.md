# dispatch-skills

[![Version](https://img.shields.io/badge/version-v0.8.7-blue.svg)](package.json) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) [![Node.js](https://img.shields.io/badge/node-%5E22.23.5%20%7C%7C%20%3E%3D24.11-brightgreen.svg)](package.json)

![Dispatch Skills — Orchestrator, Explorers, Reviewers, Writers, Verifiers, and Cleaners](docs/assets/banner.webp)

**Turn your coding agent into an end-to-end orchestrator across native subagents and external platform delegates.** `dispatch-skills` puts your host agent in charge of a specialized team: fast native subagents explore code and run cleanup, independent models across platforms answer dispatched questions and review designs, plans, and code, and native writers build tested changes in isolated worktrees—landing verified code as one local commit, ready to inspect.

## Why dispatch-skills?

Single-agent workflows ask one model to make assumptions, burn its context window reading files, write the code, and grade its own work. Dispatch separates those roles across native subagents and external platform delegates:

| Benefit | How Dispatch delivers it |
| --- | --- |
| **🧭 Host agent as your deputy** | Your current agent orchestrates the workflow—routing tasks to native subagents and external platform delegates while keeping your main context clean. |
| **⚡ Specialized native subagents** | Fast explorers and utility workers map the codebase and prune redundant tests; scoped writers and verifiers build and prove changes in parallel. |
| **🎲 Cross-platform perspectives** | Independent reviewers on other platforms run first and your host platform runs last, catching shared blind spots across model families. |
| **💡 Catch design & plan flaws early** | Designs and plans are reviewed and fixed before a single line is written, surfacing missing edge cases or migrations upfront. |
| **⚖️ Evidence, not votes** | Reviewers must cite `file:L<line>` or plan sections; your host agent checks every claim against real code and rejects unsupported noise. |
| **🔴 Test-first & runtime-verified** | Writers capture failing tests (RED) before code (GREEN), runtime verification proves behavior, and test cleanup removes redundant assertions. |
| **🌿 Isolated worktrees, clean delivery** | Parallel tasks run in isolated internal worktrees and land the verified result as one local commit on your branch—never pushing or opening PRs behind your back. |
| **🛡️ Structural least privilege** | External platform delegates run headless with ambient credentials stripped, inside an optional OS sandbox where the platform supports one; review, analysis, and research briefs forbid edits, and verified changes land only after your approval. |
| **🎚️ Proportional to risk & budget** | Scale model tiers and review depth (`low`–`max`) to the task, mix subscriptions you already own (Claude Code, Antigravity, Copilot, OpenCode, Codex), and track optional token/cost diagnostics. |

## How it works

A bare `/dispatch <request>` runs the **base layer**: your host agent grounds the codebase first, then answers or acts through parallel fresh subagents, with no spec or plan ceremony. Verbs are opt-in. Each work verb starts by grounding the codebase and confirming one **spec**. Large cross-boundary work flows through a **design** and ordered increments; focused changes go straight to a **plan**.

| Tier | Config key | Job |
| --- | --- | --- |
| **Utility** | `utility` | Cheap, diligent grunt work: exploration, research, verification, test cleanup and low-risk mechanical edits |
| **Coding** | `coding` | Substantive code and prose edits, with a model scaled to the run level |
| **Reasoning** | `reasoning` | Independent reasoning for reviews and `delegate run` queries, scaled to the run level |

Outside `implement`, the base layer gives utility workers and writers separate file paths, no Git write commands, and checks their changes on disk after they return.

Work verbs follow this flow:

```mermaid
flowchart TD
    User(["👤 Requirement"]) --> Ground["🔍 Explore codebase<br/>(explorers)"]
    Ground --> Spec["📄 Spec + confirm"]
    Spec --> ScopeCheck{"Multi-increment?"}
    ScopeCheck -->|Yes| Design["🗺️ Design + multi-platform review + approve"]
    ScopeCheck -->|No| Plan
    Design --> Plan["📝 Plan + multi-platform review + approve"]
    Plan --> Tasks["🧩 Isolated worktree tasks<br/>(writers: 🔴 RED → 🟢 GREEN)"]
    Tasks --> Verify["🧪 Checks + runtime verification<br/>(verifier)"]
    Verify --> Cleanup["🧹 Test cleanup<br/>(utility worker)"]
    Cleanup --> Review["⚡ Final checks + multi-platform code review + fixes"]
    Review --> Deliver["📦 Deliver & clean up worktrees"]
    Deliver -.->|Next increment| Plan
    Deliver -->|Done| Handoff(["✅ Local commit + walkthrough"])
```

- **Confirm before authoring:** You confirm the spec before any design or plan is written at every level.
- **Approve before coding:** At `medium` and above, you approve the plan or design before implementation; at `low`, Dispatch proceeds after spec confirmation and shows artifacts at handoff. See [document layers and approvals](skills/dispatch/references/readme/concepts.md#spec-design-and-plan).

## Quick start

```text
/dispatch [level] [(pins)] [design|plan|review|implement|verify]: <argument>
```

Only the argument is required. Without a verb, the base layer handles the request.

- **Level** (`low`, `medium`, `high`, `xhigh`, `max`): sets model tiers and review depth. Omit it and Dispatch proposes one.
- **Pins** (`(claude,agy)`, `(3)`, `(all)`): choose which configured reasoning platforms or how many targets answer.

```text
# Base layer: ground first, then answer with parallel subagents
/dispatch: Trace discount stacking in src/domain/pricing.ts

# Dispatch a question to one platform with a chosen model and effort
/dispatch (codex): Ask gpt-6.1-terra at max effort: does the cache invalidation flow have a race?

# Write and review a plan
/dispatch high (claude,agy) plan: Add webhook idempotency

# Review uncommitted changes, or a Git commit range
/dispatch review code
/dispatch review code: main..HEAD

# Implement from a requirement or an approved plan/design
/dispatch implement: Add CSV export
/dispatch implement: .scratch/dispatch-skills/<folder>/csv.plan.md

# Large change: approve the design, then implement its increments
/dispatch design: Migrate the billing state machine
```

For the `delegate run` example, your host agent runs `delegate run --pins "(codex)" --model gpt-6.1-terra --effort max` and checks each answer against the code. A model override needs exactly one pinned platform, or a single configured reasoning platform; `(all)` with no model asks every configured reasoning platform at the session level.

> [!NOTE]
> Dispatch works in isolated internal worktrees and lands the verified result as **one local commit** on your current branch (see [design delivery](skills/dispatch/references/readme/implement.md#design-delivery) for increments). It never pushes or opens a PR. Delivery waits until a late fix on a required path is covered by verification or ruled `unaffected`, and a medium- or high-risk plan records its review focus (see [Verify](skills/dispatch/references/readme/verify.md) and [Troubleshooting](skills/dispatch/references/readme/troubleshooting.md#common-problems)). Session artifacts live under `.scratch/dispatch-skills/` so interrupted runs can resume.

## Install

Requires Node.js `^22.23.5 || >=24.11`, Git 2.38 or later and at least one supported agent CLI on your `PATH` (Claude Code, Antigravity, GitHub Copilot, OpenCode, or Codex).

```bash
# Latest from main
npx skills add Gyunikuchan/dispatch-skills -s '*'

# Specific branch or tag
npx skills add Gyunikuchan/dispatch-skills#<branch-or-tag> -s '*'
```

Copy `skills/dispatch/config.sample.jsonc` to `config.jsonc` (or `config.local.jsonc`) beside it, keep only the platforms you use, and verify your setup (`<platform>` is `claude`, `agy`, `copilot`, `opencode`, or `codex`):

```bash
node skills/dispatch/scripts/dispatch.ts session init --objective "Check Dispatch setup" --host <platform>
```

One `session init` call returns the session path, the `hostRules` your host agent follows, an `instructions` pointer to the host brief copy and a `doctor` report: skill integrity, configuration problems, coding models for every level, the `utility` entry and the `reasoning` summary. If it shows `doctor.ok: false`, fix the named `reason` with [Troubleshooting](skills/dispatch/references/readme/troubleshooting.md#run-a-configuration-check). To check platform CLIs live, run `doctor run --session <returned-session-path> --host <platform> --probe`. To find an earlier session, ask your host agent to run `session list`; see [Find and resume a retained session](skills/dispatch/references/readme/troubleshooting.md#find-and-resume-a-retained-session).

> [!NOTE]
>
> - Install all skills in the same scope (all project-local or all global `-g`) so aliases can find sibling `dispatch`.
> - Exclude installed skill directories from formatters and linters; Dispatch verifies its own script and reference integrity.

## Skills & docs

Only `dispatch` runs the workflow; the aliases map familiar slash commands to `dispatch`.

| Skill | Purpose |
| --- | --- |
| [`dispatch`](skills/dispatch/README.md) | Full operational user guide (all verbs) |
| [`dispatch-plan`](skills/dispatch/references/readme/plan.md) | Alias for `/dispatch plan:` |
| [`dispatch-implement`](skills/dispatch/references/readme/implement.md) | Alias for `/dispatch implement:` |
| [`dispatch-verify`](skills/dispatch/references/readme/verify.md) | Alias for `/dispatch verify:` |
| [`dispatch-code-review`](skills/dispatch/references/readme/review.md) | Alias for `/dispatch review code:` |

- [Configuration](skills/dispatch/references/readme/configuration.md): levels, pins, model selection, sandboxing, and cost overrides
- [Troubleshooting](skills/dispatch/references/readme/troubleshooting.md): diagnostics, resuming interrupted runs, and common errors

## Maintaining

Each brief type has one generated golden render in [`tests/fixtures/brief-golden/`](tests/fixtures/brief-golden/). After you change a template, host file or renderer, run `npm run maintain` to regenerate the goldens; `npm test` fails on drift and names that command.

## License

MIT © [Gyunikuchan](https://github.com/Gyunikuchan). See [LICENSE](LICENSE).
