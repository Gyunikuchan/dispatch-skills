# Dispatch

Dispatch makes your coding agent your deputy: it orchestrates native subagents and external platform delegates to deliver verified work at proportional cost and minimal routine coordination. You decide what to build and approve the plan; your agent does the rest and shows you the evidence.

## Contents

- [Set up](#set-up)
- [Commands](#commands)
- [What happens in a run](#what-happens-in-a-run)
- [What you get back](#what-you-get-back)
- [Safety and your branch](#safety-and-your-branch)
- [If something goes wrong](#if-something-goes-wrong)

## Set up

You need Node.js `^22.23.5 || >=24.11`, Git 2.38 or later and at least one signed-in agent CLI (`claude`, `agy`, `copilot`, `opencode` or `codex`).

1. **Create your config:** copy `config.sample.jsonc` beside this README to `config.local.jsonc`.
2. **Pick your models:** keep only the platforms you use and replace the example model names. Each tier has its own table:
   - `utility`: a fast, cheap model for reading code and verification. Required for the agent you run Dispatch from.
   - `coding`: models that write code, from fast at `low` to your strongest at `max`. Required for the agent you run Dispatch from.
   - `reasoning`: strong models that review and answer questions. Add more platforms for more independent opinions.
3. **Run any `/dispatch` command:** every run starts with a setup check. If something is wrong, Dispatch stops and names the fix.

[Configure Dispatch](references/readme/configuration.md) covers every setting.

## Commands

```text
/dispatch [level] [(pins)] [verb:] <what you want>
```

Typical runs:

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
/dispatch (codex): Ask gpt-6.3-astra at max effort: does the cache invalidation have a race?
```

- **Level** (`low`, `medium`, `high`, `xhigh`, `max`): how strong the models are and how hard the reviews push. Leave it out and Dispatch proposes one; `xhigh` and `max` run only when you ask.
- **Pins** (`(claude,agy)`, `(3)`, `(all)`): which reviewing platforms to use, or how many. To ask one model directly, pin exactly one platform from your `reasoning` config.
- **Verb:** what kind of work to do. Leave it out to have Dispatch do what you asked; it may suggest a verb but starts one only when you name it or ask it to apply the result of an open plan or design run.

| Verb | Use it for | You get |
| --- | --- | --- |
| None | Questions, research, edits | An answer checked against your code, or the edits; Dispatch may suggest a verb |
| [`plan`](references/readme/plan.md) | One coherent change | A reviewed plan, ready to implement |
| [`design`](references/readme/design.md) | Large work delivered in several steps | A reviewed design with ordered increments |
| [`implement`](references/readme/implement.md) | A change, or an approved plan or design | Tested, reviewed code as one local commit |
| [`review`](references/readme/review.md) | A plan, design or code change that already exists | Cited findings and the accepted fixes |
| [`verify`](references/readme/verify.md) | Behaviour you want proved by running it | Graded runtime evidence and its limits |

Not sure whether you need `plan` or `design`? Ask for either; Dispatch recommends the one that fits. Dispatch saves plans and designs under `.scratch/dispatch-skills/<folder>/` and prints the path.

## What happens in a run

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
        Fixes --> Final["✅ Re-review, full checks &<br/>re-verify if changed"]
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

1. **Understand:** explorers read the relevant code. Dispatch asks only the questions that change the outcome, each with options and a recommendation, then writes a short **spec**.
2. **Plan and review:** Dispatch writes the **plan** (or a **design** for large work), and reviewers on other platforms try to break it. You can approve a plan while they work. `plan` and `design` stop here.
3. **Build:** writers implement each task in its own worktree, working to the plan's check commands.
4. **Prove:** Dispatch runs every plan check on the combined result, then proves the behaviour by running it while the code is reviewed. Fixes run the affected tests, a fix that changes proved behaviour is proved again, and every plan check runs once more on a changed final tree.
5. **Deliver:** you get one local commit on your branch and a walkthrough page. A design repeats steps 2–5 for each increment. Ask for a tweak afterwards and the same session lands it as another commit and updates the page ([change something after delivery](references/readme/implement.md#change-something-after-delivery)).

### When Dispatch asks you

- **Spec:** you confirm it before any plan or design is written.
- **Plan or design:** you approve it before coding starts, unless your configuration sets the level's `plan-review` target to `0` (the sample does for `low`). Then Dispatch continues and shows it at the end. A plan is shown while its review still runs: accepted fixes that keep your intent are reported to you, any other change asks again, and coding waits for the review.
- **Review-only criteria:** checks the plan leaves to human judgement wait for your decision, asked last because a later commit voids it. To accept a command that still fails, you waive that one command by its exact text; the waiver excuses every later failure of it.
- **Big decisions:** a change of intent, deleting existing code, or a risky check (for example one that touches an external service).

Questions, code reviews and `verify` have no spec or plan approval. A plan or design review waits until you confirm the spec.

## What you get back

| Document | What it tells you |
| --- | --- |
| **Spec** | What you asked for: intent, constraints, decisions and how to tell it is done |
| **Design** | How large work is split: architecture, risks and ordered increments |
| **Plan** | How the change is built: tasks, files, acceptance criteria and checks |
| **Walkthrough** | One HTML page for someone who has not seen the task: what changed and why, what is proved, the risks and what to check ([the walkthrough page](references/readme/implement.md#the-walkthrough-page)) |

Start each Markdown document at **At a Glance**. `> [!IMPORTANT]` marks a decision for you.

To pass the walkthrough on, send the HTML file for the recipient to open in a browser; see [the walkthrough page](references/readme/implement.md#the-walkthrough-page) for sharing and privacy details.

For document layers, roles, tiers, session layout and diagnostics, see [Concepts](references/readme/concepts.md).

## Safety and your branch

- **One local commit:** Dispatch works in its own worktrees and lands the verified result as one commit on your current branch. Your approval of the plan covers it, and the prompt says so. A change that you ask for after delivery gets its own commit. Dispatch never pushes or opens a PR. Undo a commit with `git revert`.
- **Your work is safe:** your checkout stays untouched until delivery, and delivery refuses rather than overwrite your uncommitted changes.
- **Contained platform delegates:** external agents run headless with read and write access, ambient credentials stripped, inside an OS sandbox where the platform has one. Review briefs instruct reviewers to work read-only: output only their reply, launch no subagents and run no test or build command. [Sandboxing](references/readme/configuration.md#sandboxing-and-platform-details) has the per-platform details.
- **Interrupted runs resume:** reuse the same chat, or ask your agent to list Dispatch sessions and pick one.

## If something goes wrong

| Problem | What to do |
| --- | --- |
| The run stops at the setup check | Fix the problem it names ([setup check](references/readme/troubleshooting.md#run-a-configuration-check)), then run again |
| Implementation cannot start | Add `coding` and `utility` entries for the agent you run Dispatch from |
| No reviewers run | Check `reasoning` in your config, that the platform CLI is signed in, and the level |
| Code review finds no changes | Without a range it reviews only uncommitted changes; pass `main..HEAD` for commits |
| Verification fails | Open the log it names and pick an option from its prompt |
| You want to continue an older run | Ask your agent to list Dispatch sessions ([resume a session](references/readme/troubleshooting.md#find-and-resume-a-retained-session)) |

[Troubleshooting](references/readme/troubleshooting.md) has step-by-step recovery.
