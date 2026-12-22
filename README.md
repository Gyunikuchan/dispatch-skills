# dispatch-skills

[![Version](https://img.shields.io/badge/version-v0.9.2-blue.svg)](package.json) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) [![Node.js](https://img.shields.io/badge/node-%5E22.23.5%20%7C%7C%20%3E%3D24.11-brightgreen.svg)](package.json)

![Dispatch Skills — Orchestrator, Explorers, Reviewers, Writers, Verifiers, and Cleaners](docs/assets/banner.webp)

**Dispatch makes your coding agent your deputy:** it orchestrates native subagents and external platform delegates to deliver verified work at proportional cost and minimal routine coordination. Type `/dispatch`, confirm what you want, and get back **one local commit** with a walkthrough of the evidence. Your agent settles everything evidence can settle and asks you only for the decisions that are yours.

## Why Dispatch?

One agent doing everything means one model makes the assumptions, fills its context reading files, writes the code and grades its own work. Dispatch splits those jobs:

| You get | Because |
| --- | --- |
| **🧭 Fewer interruptions** | Your agent acts as your deputy: it verifies facts and rules on findings itself, and asks you only for intent decisions and approvals. |
| **🎲 Reviews from other model families** | Plans, designs and code go to independent reviewers on Claude Code, Antigravity, Copilot, OpenCode or Codex, so one model's blind spots get caught by another. |
| **⚖️ Evidence, not votes** | Every finding must cite a file and line or a plan section; your agent checks each claim against the real code and drops the noise. |
| **💡 Flaws caught before code** | You confirm a short spec, then reviewers attack the plan or design before a writer starts. |
| **🧪 Checked, runtime-proved** | Writers work to the plan's checks; a cleanup pass removes redundant tests, then a fresh verifier lead proves the behaviour by running it beside code review and reports missed tests and static checks for a writer to add. |
| **🌿 Your branch stays clean** | Work happens in internal worktrees and lands as one local commit. Dispatch never pushes or opens a PR. |
| **🛡️ Contained platform delegates** | External agents run headless with ambient credentials stripped, inside an OS sandbox where the platform has one. |
| **🎚️ Cost that fits the task** | Pick a level from `low` to `max`; it scales models and review depth. Use the subscriptions you already pay for, and turn on cost diagnostics when you want numbers. |

## How it works

`implement` runs the full workflow; the other verbs run part of it. ✋ marks where Dispatch waits for you.

```mermaid
flowchart TD
    Request(["👤 /dispatch implement"]) --> Ground["🔍 Ground the codebase<br/>(explorers)"]
    Ground --> Spec["📄 Spec<br/>✋ you confirm"]
    Spec --> Scope{"Multi-increment?"}
    Scope -->|Yes| Design["🗺️ Design + multi-platform review<br/>✋ you approve (unless config skips it)"]
    Scope -->|No| Plan
    Design --> Plan["📝 Plan + multi-platform review<br/>✋ you approve (unless config skips it)"]
    Plan --> Tasks["🧩 Writers in isolated worktrees<br/>(🟢 checks pass)"]
    Tasks --> Checks["✅ Plan checks"]
    Checks --> Cleanup["🧹 Test cleanup<br/>(utility workers, parallel on a large diff)"]
    Cleanup --> Verify["🧪 Runtime verification<br/>(verifier lead proves behaviour)"]
    Cleanup --> Review["⚡ Multi-platform code review"]
    Verify --> Fixes["🛠️ One batch of accepted fixes"]
    Review --> Fixes
    Fixes --> SignOff["🔁 Review sign-off, then verification sign-off"]
    SignOff --> Manual["✋ You inspect review-only criteria<br/>(when the plan has any)"]
    Manual --> Deliver["📦 One local commit<br/>+ worktree cleanup"]
    Deliver -.->|Next increment| Plan
    Deliver --> Handoff(["✅ Walkthrough"])
```

- `design` and `plan` stop once the reviewed artifact is approved.
- `review` and `verify` run one stage on work that already exists, with no approval gate.
- With no verb, Dispatch first grounds the request with an explorer, then does what you asked, using subagents as needed. It may suggest a verb but starts one only when you name it.

## Try it

```text
# Ask a question: explorers read the code, and your agent answers with checked, cited facts
/dispatch: Why do expired sessions sometimes survive a restart?

# Plan a change: you confirm a spec, then reviewers attack the plan at high depth; stops at the approved plan
/dispatch high plan: Add idempotency keys to webhook delivery

# Build a change: the full workflow, ending in one local commit
/dispatch implement: Add CSV export to the reports page

# Prove behaviour by running it: a verifier lead exercises the feature and reports graded evidence and its limits
/dispatch verify: CSV export includes every row the reports page shows

# Review your branch's commits: your agent rules on each finding and fixes the accepted ones
/dispatch review code: main..HEAD

# Ask one platform and model directly, then check its answer against your code
/dispatch (codex): Ask gpt-6.1-terra at max effort: does the cache invalidation have a race?
```

## Install

You need Node.js `^22.23.5 || >=24.11`, Git 2.38 or later and at least one agent CLI: Claude Code, Antigravity, GitHub Copilot, OpenCode or Codex.

```bash
# Latest from main: newest features and fixes, not yet released
npx skills add Gyunikuchan/dispatch-skills -s '*'

# A release tag (or branch): a fixed version that only changes when you reinstall
npx skills add Gyunikuchan/dispatch-skills#v0.9.2 -s '*'
```

`-s '*'` installs `dispatch` and its alias skills. Install them all in the same scope (all project or all global `-g`) so the aliases can find `dispatch`.

Then copy `config.sample.jsonc` in the installed `dispatch` folder to `config.local.jsonc`, keep the platforms you use, and run any `/dispatch` command: every run starts with a setup check and tells you what to fix. The [Dispatch guide](skills/dispatch/README.md#set-up) walks through it.

## Learn more

- [Dispatch guide](skills/dispatch/README.md): commands, verbs, approvals, safety and recovery
- [Configuration](skills/dispatch/references/readme/configuration.md): models per tier, levels, pins, sandboxing and cost rates
- [Troubleshooting](skills/dispatch/references/readme/troubleshooting.md): setup errors, resuming sessions and diagnostics
- Aliases: `dispatch-plan`, `dispatch-implement`, `dispatch-verify` and `dispatch-code-review` map familiar slash commands to `/dispatch`
- Contributing: see [AGENTS.md](AGENTS.md) and [CHANGELOG.md](CHANGELOG.md)

## License

MIT © [Gyunikuchan](https://github.com/Gyunikuchan). See [LICENSE](LICENSE).
