# dispatch-skills

[![Version](https://img.shields.io/badge/version-v0.9.4-blue.svg)](package.json) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) [![Node.js](https://img.shields.io/badge/node-%5E22.23.5%20%7C%7C%20%3E%3D24.11-brightgreen.svg)](package.json)

![Dispatch Skills — Orchestrator, Explorers, Reviewers, Writers, Verifiers, and Cleaners](docs/assets/banner.webp)

**Dispatch makes your coding agent your deputy:** it orchestrates native subagents and external platform delegates to deliver verified work at proportional cost and minimal routine coordination. Type `/dispatch`, confirm what you want, and get back **one local commit** with a walkthrough of the evidence: one HTML page that opens in any browser and that you can pass on. Your agent settles everything evidence can settle and asks you only for the decisions that are yours.

## Why Dispatch?

One agent doing everything means one model makes the assumptions, fills its context reading files, writes the code and grades its own work. Dispatch splits those jobs:

| You get | Because |
| --- | --- |
| **🧭 Fewer interruptions** | Your agent acts as your deputy: it verifies facts and rules on findings itself, and asks you only for intent decisions and approvals. |
| **🎲 Reviews from other model families** | Plans, designs and code go to independent reviewers on Claude Code, Antigravity, Copilot, OpenCode or Codex, so one model's blind spots get caught by another. |
| **⚖️ Evidence, not votes** | Every finding must cite a file and line or a plan section; your agent checks each claim against the real code and drops the noise. |
| **💡 Flaws caught before code** | You confirm a short spec, then reviewers attack the plan or design before a writer starts. |
| **🧪 Checked, runtime-proved** | Writers work to the plan's checks; then a fresh verifier lead proves the behaviour by running it beside code review and reports missed tests and static checks for a writer to add. |
| **🌿 Your branch stays clean** | Work happens in internal worktrees and lands as one local commit, with another for each [change you ask for after delivery](skills/dispatch/references/readme/implement.md#change-something-after-delivery). Dispatch never pushes or opens a PR. |
| **🛡️ Contained platform delegates** | External agents run headless with ambient credentials stripped, inside an OS sandbox where the platform has one. |
| **🎚️ Cost that fits the task** | Pick a level from `low` to `max`; it scales models and review depth. Use the subscriptions you already pay for, and turn on cost diagnostics when you want numbers. |

## How it works

`implement` runs the full workflow; the other verbs run part of it. ✋ marks the planned points where Dispatch waits for you.

```mermaid
flowchart TD
    Request(["👤 /dispatch implement"]) --> Understand

    subgraph Understand["Understand"]
        direction LR
        Ground["🔍 Explorers read<br/>your code"] --> Spec{{"✋ You confirm<br/>the spec"}}
    end

    Understand --> Size{"Large work?"}
    Size -->|"Yes"| DesignPhase
    Size -->|No| PlanPhase

    subgraph DesignPhase["Design"]
        direction LR
        Design["🗺️ Design splits work into<br/>increments; reviewers challenge it"] --> ApproveDesign{{"✋ You approve<br/>the design"}}
    end

    DesignPhase -->|"Repeat Plan to Deliver<br/>for each increment"| PlanPhase

    subgraph PlanPhase["Plan"]
        direction LR
        Plan["📝 Plan"] --> PlanReview["⚡ Independent reviewers<br/>challenge it"]
        Plan --> ApprovePlan{{"✋ You approve the plan<br/>while review runs"}}
    end

    PlanPhase --> Build

    subgraph Build["Build"]
        direction LR
        Tasks["🧩 Writers build tasks in<br/>isolated worktrees"] --> Checks["✅ All plan checks run on<br/>the combined result"]
    end

    Build --> Prove

    subgraph Prove["Prove"]
        direction LR
        Verify["🧪 Verifier runs it to<br/>prove the behaviour"] --> Rule["⚖️ Your agent checks each<br/>finding against the code"]
        Review["⚡ Independent reviewers<br/>review the code"] --> Rule
        Rule --> Fixes["🛠️ Accepted fixes land,<br/>affected tests run"]
        Fixes --> Final["✅ All plan checks again<br/>if the tree changed"]
    end

    Prove --> Deliver

    subgraph Deliver["Deliver"]
        direction LR
        Manual{{"✋ You judge what<br/>checks cannot, if any"}} --> Commit["📦 One local commit<br/>on your branch"] --> Walkthrough["📋 Walkthrough page<br/>of the evidence"]
    end

    classDef you fill:#fff3cd,stroke:#b58900,stroke-width:2px,color:#000
    classDef phase fill:#8881,stroke:#888
    class Spec,ApproveDesign,ApprovePlan,Manual you
    class Understand,DesignPhase,PlanPhase,Build,Prove,Deliver phase
```

- A level can skip plan and design review and approval; the sample config does this for `low`. Dispatch also asks you whenever a decision is yours, such as a change of intent or a risky check.
- `design` and `plan` stop once the reviewed artifact is approved.
- `review` and `verify` run one stage on work that already exists. Only a plan or design review waits for you, to confirm its spec.
- With no verb, Dispatch first grounds the request with an explorer, then does what you asked, using subagents as needed. It may suggest a verb but starts one only when you name it or ask it to apply the result of an open plan or design run.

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
npx skills add Gyunikuchan/dispatch-skills#v0.9.4 -s '*'
```

`-s '*'` installs `dispatch` and its alias skills. Install them all in the same scope (all project or all global `-g`) so the aliases can find `dispatch`.

Then copy `config.sample.jsonc` in the installed `dispatch` folder to `config.local.jsonc`, keep the platforms you use, and run any `/dispatch` command: every run starts with a setup check and tells you what to fix. The [Dispatch guide](skills/dispatch/README.md#set-up) walks through it.

Optional extras:

- **[`grilling`](https://github.com/mattpocock/skills)** (recommended): when a plan, design or implementation request leaves decisions open, Dispatch uses this skill to question you, with a recommended answer each time, before it writes the spec. Without it, Dispatch asks once, when you confirm the spec.

  ```bash
  npx skills add mattpocock/skills -s grilling
  ```

- **bubblewrap** (Linux only): sandboxes the OpenCode and Claude CLIs when Dispatch runs them as platform delegates. See [sandboxing](skills/dispatch/references/readme/configuration.md#sandboxing-and-platform-details).

## Learn more

- [Dispatch guide](skills/dispatch/README.md): commands, verbs, approvals, safety and recovery
- [Configuration](skills/dispatch/references/readme/configuration.md): models per tier, levels, pins, sandboxing and cost rates
- [Troubleshooting](skills/dispatch/references/readme/troubleshooting.md): setup errors, resuming sessions and diagnostics
- Aliases: `dispatch-plan`, `dispatch-implement`, `dispatch-verify` and `dispatch-code-review` map familiar slash commands to `/dispatch`
- Contributing: see [AGENTS.md](AGENTS.md) and [CHANGELOG.md](CHANGELOG.md)

## License

MIT © [Gyunikuchan](https://github.com/Gyunikuchan). See [LICENSE](LICENSE).
