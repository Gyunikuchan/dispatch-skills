# Dispatch

Orchestrate multi-model research, planning, review, verification, and implementation from your current agent environment. Your **host agent** acts as your deputy: it routes exploration and routine cleanup to native explorers and utility workers, dispatched questions and reviews to independent platform delegates, and implementation and runtime verification to host-platform writers and verifiers—checking all claims against the real code before acting.

## Contents

- [Before you start](#before-you-start)
- [Command pattern and verbs](#command-pattern-and-verbs)
- [Dispatch a question](#dispatch-a-question)
- [Common workflows](#common-workflows)
- [What to expect in a run](#what-to-expect-in-a-run)
- [Configure routing](#configure-routing)
- [Safety, workspaces, and handoff](#safety-workspaces-and-handoff)
- [Troubleshooting](#troubleshooting)

## Before you start

Dispatch requires Node.js `^22.23.5 || >=24.11`, Git 2.38 or later, at least one authenticated platform CLI (`claude`, `agy`, `copilot`, `opencode`, or `codex`), and an active configuration file:

1. **Create your config:** Copy `config.sample.jsonc` beside this README to `config.local.jsonc` or `config.jsonc` (the sample is not loaded automatically; if both exist, `config.local.jsonc` wins without merging).
2. **Pick your models:** Keep only the platforms you use and replace example model names with ones available to you. Each of the three tiers has its own setting (see the model hints in `config.sample.jsonc`):
   - `utility` (Utility tier): required per platform in use. Use a fast, cheap model with at least `medium` effort so exploration, verification, test cleanup and low-risk mechanical edits stay thorough.
   - `coding` (Coding tier): required per platform in use (`doctor` blocks without it). Scale from fast coding models at `low` to your strongest at `max` for substantive code and prose edits.
   - `reasoning` (Reasoning tier): required for `delegate run` and reviews. Prefer strong reasoning models at `medium`+.
3. **Check your setup** from the repository root (`<platform>` is `claude`, `agy`, `copilot`, `opencode`, or `codex`):

```bash
node skills/dispatch/scripts/dispatch.ts session init --objective "Check Dispatch setup" --host <platform>
```

One `session init` call returns the session `path`, the `hostRules` your host agent follows, the `instructions` (a pointer to the host brief, `<session>/.state/briefs/host.md`, which `session init` and `session reactivate` rewrite) and a `doctor` report: skill integrity, ledger and configuration status, coding models for every level (`codingByLevel`), the `utility` entry and a `reasoning` summary. Your host agent makes the same call at the start of every run.

If the reply shows `doctor.ok: false`, the session path is still valid. Fix the named `doctor.reason` with [Run a configuration check](references/readme/troubleshooting.md#run-a-configuration-check), then rerun `session init`. To check platform CLIs live, run `node skills/dispatch/scripts/dispatch.ts doctor run --session <returned-session-path> --host <platform> --probe`.

See [Configure Dispatch](references/readme/configuration.md) for levels, pins, and sandbox options.

## Command pattern and verbs

```text
/dispatch [level] [(pins)] [verb:] <question, requirement, artifact, or range>
```

| Part | Options | Notes |
| --- | --- | --- |
| **Level** | `low`, `medium`, `high`, `xhigh`, `max` | Sets model tier and review depth. If omitted, Dispatch proposes `low`–`high` (`xhigh`/`max` are opt-in). |
| **Pins** | `(claude,agy)`, `(3)`, `(all)` | Optional per-run filter for platforms or target count. |
| **Verb** | `design`, `plan`, `implement`, `verify`, `review` | Optional; without a verb, the base layer handles the request. Start at any stage—for example, `implement` an existing plan. |

| Verb | When to use it | Output |
| --- | --- | --- |
| None (base layer) | Questions, research, small edits, or a question you dispatch | Grounded answer or verified edits from parallel subagents |
| [`design`](references/readme/design.md) | Multi-increment or cross-boundary work | Spec + reviewed strategy & ordered increments |
| [`plan`](references/readme/plan.md) | One coherent unit of change | Spec + reviewed tactical plan with task criteria |
| [`implement`](references/readme/implement.md) | Deliver a requirement or approved plan/design | Verified code changes, code review, walkthrough |
| [`verify`](references/readme/verify.md) | Runtime proof of behavior | Executed checks, runtime evidence, and limits |
| [`review`](references/readme/review.md) | Existing design, plan, or code changes | Evidence-backed findings, accepted fixes, re-checks |

Not sure between `plan` and `design`? Dispatch grounds the scope and recommends one, or suggests switching if your choice does not fit.

Without a verb, `/dispatch <request>` runs the **base layer**. Your host agent grounds the codebase first, then launches parallel fresh subagents for independent topics and checks their claims at the source. It may assign edits to utility workers or writers with separate file paths and no Git write commands, then checks the changes on disk. It writes no spec, plan or worktree unless you name a verb.

## Dispatch a question

Ask to dispatch a question in your own words, or name pins, a platform, a model or an effort. Your host agent then runs `delegate run`, which sends the question to configured reasoning voices and checks each answer against the code.

```text
/dispatch (codex): Ask gpt-6.1-terra at max effort: could concurrent refreshes issue two valid tokens?
/dispatch (all): Get a second opinion on the retry policy in src/net/client.ts
```

For the first line, your host agent runs `delegate run --pins "(codex)" --model gpt-6.1-terra --effort max`.

- **Model:** a model ID belongs to one platform, so `--model` needs one pinned platform (or a `reasoning` table with one platform). Otherwise `delegate run` refuses with `invalid-input`.
- **Effort:** `--effort` applies to every selected platform.
- **Platforms:** a pinned platform must be in `reasoning`. Dispatch never sends a question to an unconfigured platform.
- **Level:** `delegate run` uses the level you name, else the session level, else `medium`. `xhigh` and `max` run only when you ask for them.
- **Resume:** a rerun with the same question, host, level, pins, model and effort resumes an unfinished set; a finished set or any change starts a new set.

## Common workflows

```text
# 1. Ground and answer a question, or dispatch it to every configured reasoning voice
/dispatch: Trace how expired sessions are removed
/dispatch high (all): Ask every reasoning voice: could concurrent refreshes issue two valid tokens?

# 2. Plan, optionally re-review, and implement one change
/dispatch plan: Add idempotency keys to webhook delivery
/dispatch review: <path/to/change.plan.md>
/dispatch implement: <settled plan path>

# 3. Design and implement multi-increment work
/dispatch design: Migrate billing from mutable balances to a ledger
/dispatch implement: <approved design path>

# 4. Review uncommitted changes, or a Git commit range
/dispatch review code
/dispatch review code: main..HEAD

# 5. Verify runtime behavior
/dispatch verify: <plan or feature scope>
```

`plan:` already runs its configured review and fix rounds; the extra `review:` line is optional. Read the plan's task summaries and verification commands, then run `implement`. Without a range, `review code` inspects only uncommitted changes.

## What to expect in a run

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

1. **Ground and clarify:** Explorers (using your `utility` config) map relevant code first. Dispatch asks only open decisions that affect scope, behavior, or risk—laying out 2–3 approach options with a recommendation (including the simplest worth considering, each with its trade-off, limitation and risk)—then writes the **spec** for you to confirm.
2. **Author and review:** Dispatch grounds the confirmed scope, writes the **plan** or **design**, proposes a level if omitted, and sends the artifact to independent reviewers. Your host agent checks each cited finding and applies accepted fixes.
3. **Approve:** You confirm the spec before authoring at every level. At `medium` and above, you approve the plan or design before implementation; at `low`, Dispatch proceeds after spec confirmation and shows artifacts at handoff. The level may rise mid-run if complexity increases, never down.
4. **Build, verify, clean up, and review:** Writers implement each task (RED failing tests first, then GREEN) in isolated worktrees. After integration, Dispatch runs plan checks and **runtime verification**, runs **test cleanup** to prune redundant tests while preserving criterion coverage, then runs **final checks + code review** (with fix and re-check rounds if needed) before delivering and cleaning up worktrees.

> [!NOTE]
> The base layer skips spec confirmation, and standalone `review code` needs no approval gate. See [levels](references/readme/configuration.md#understand-levels-and-pins) and [document layers and approvals](references/readme/concepts.md#spec-design-and-plan).

### Canonical documents

| Document | Role |
| --- | --- |
| **Spec** | Mission brief: intent, constraints, decisions, and acceptance conditions |
| **Design** | Strategy: architecture, boundaries, risks, and ordered increments |
| **Plan** | Tactics: tasks, file ownership, prerequisites, `[SC<n>]` criteria, `Check:` commands |
| **Walkthrough** | Debrief: delivered behavior, changes, criterion evidence, and follow-ups |

**Reading tips:** Start with **At a Glance**; `> [!NOTE]` highlights key context and `> [!IMPORTANT]` marks a decision for you; expand `<details>` blocks for per-file breakdowns and full logs.

## Configure routing

| Setting | Controls |
| --- | --- |
| `reasoning` | Reasoning tier: platform targets and models for `delegate run` and reviews |
| `coding` | Coding tier: native writer models per platform and level (required for your host) |
| `utility` | Utility tier: native explorer and utility worker models per platform (`context-limit` required) |
| `phases` | Optional review target counts, round limits, and platform filters |
| `write-concurrency` | Max active task writers and lane verifiers in one wave (default `5`) |
| `diagnostics` | Optional `diagnostics.md` retrospective with time, token, and cost tables |
| `pricing` | Optional USD rate overrides for `diagnostics.md` cost estimates |

See [Configure Dispatch](references/readme/configuration.md) for full details and [rate overrides](references/readme/configuration.md#override-rates-for-cost-estimates).

## Safety, workspaces, and handoff

- **Read-write platform delegates:** Run headless with read and write access and ambient credentials stripped, inside an OS sandbox where the platform supports one (`sandbox: false` disables it; Antigravity has none). Review, analysis, and research briefs tell the platform delegate to edit no files. A review voice on your host platform runs as a native subagent (prompt-restricted to its reply file, with checkout edits checked by the round diff). See [sandboxing](references/readme/configuration.md#sandboxing-and-platform-details) for per-platform access.
- **Delivery gates:** Delivery refuses until a late fix on a required path is covered by verification or ruled `unaffected`, and a medium- or high-risk plan records its review focus; see [Verify](references/readme/verify.md) and [Troubleshooting](references/readme/troubleshooting.md#common-problems).
- **Isolated worktrees & merge-back delivery:** Dispatch commits inside internal worktrees, then lands the verified result as **one local commit** on your current branch (no push or PR; see [design delivery](references/readme/implement.md#design-delivery) for increments).
- **Session persistence:** Artifacts and state live under `.scratch/dispatch-skills/<folder>/`. Reusing the same chat resumes the session; `session list` shows the retained sessions of the repository, and a design session resumes increment by increment (see [Design](references/readme/design.md#deliver-the-increments) and [Workspaces and results](references/readme/concepts.md)).
- **Mid-run changes:** Completed work is preserved and your host agent re-evaluates affected checks; removing existing code requires your approval. See [When requirements change](references/readme/implement.md#when-requirements-change).

## Troubleshooting

| Problem | What to check |
| --- | --- |
| `session init` returns `doctor.ok: false` | Fix the named `doctor.reason` ([doctor reasons](references/readme/troubleshooting.md#run-a-configuration-check)), then rerun `session init` |
| No platform delegates available | Check `reasoning` in the `doctor` report, `reasoning` config, platform CLI auth, and level |
| `delegate run` refuses `--model` or a pin | Pin exactly one platform for a model override; pin only platforms in `reasoning` |
| Unexpected model or review breadth | Check active config (`config.local.jsonc` vs `config.jsonc`), level, and pins |
| Doctor blocks or implementation cannot start | Add `coding` and `utility` for your host platform; complete plan prerequisites |
| Code review finds no changes | Without a range, it reviews uncommitted changes; pass `base..head` for commits |
| Verification fails | Inspect the reported log path and follow the decision prompt |
| You do not know which session to resume | Ask your host agent to run `session list`, then reactivate the folder it names ([resume a session](references/readme/troubleshooting.md#find-and-resume-a-retained-session)) |
| Platform or sandbox fails | Follow the `doctor` diagnostic, then verify CLI install and auth |

For step-by-step recovery, see [Troubleshooting](references/readme/troubleshooting.md).
