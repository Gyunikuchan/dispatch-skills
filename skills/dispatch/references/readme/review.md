# Review

Use `review` when a design, plan, working tree, or Git range already exists and you want evidence-backed findings.

Dispatch grounds the review target with explorers before it authors a spec or routes reviewers. Every review has a governing spec. Dispatch follows an artifact's governing references or reuses the session spec. If none exists, your host writes it from the full discussion, the diff and the map, labels inferred requirements, and records your decisions only with evidence. A plan or design review waits until you confirm the current spec; a standalone code review has no such gate and adds no authoring approval gate. Reviewers read the whole spec; supply intended outcomes there. See [document layers](concepts.md#spec-design-and-plan).

Design and plan reviews assess intent first: missing requirements, contradicted decisions and flawed assumptions. Your host settles findings from the spec and recorded decisions where possible, and asks you when evidence leaves intent unresolved. An answer that changes intent updates the spec and can require re-planning or design revision before review resumes. Completed work and review history are preserved; [recovery guidance](troubleshooting.md#resolve-spec-and-intent-changes) explains each case.

## What happens

In every review, your host agent adjudicates findings, applies accepted safe fixes, verifies them and has each one read again under the [review rounds policy](../review-rules.md#rounds-and-convergence). Disputed or intent-dependent findings can still be escalated to you. Reviewers also flag a change that you or a caller would notice and that the spec does not need, even in a refactor. Your host asks whether to keep or undo it, unless your own words or the spec settle that, and delivery waits for your answer.

- **Must-fix findings** need another round: one that your host accepted until a later round reviews its fix, and one that it rejected until the reviewers who raised it agree. These rounds go past the round cap, up to the review ceiling.
- **Smaller fixes** get a lite review by default: an explorer checks them against the accepted findings, and the report marks them verified but not re-reviewed. In `implement`, every fix commit after the last full code round owes this review, plain fixes included, until a lite review note names it.
- **A chosen round:** below the cap, your host may run another round instead, when a defect in the fixes could get past that one light reader and would cost more than the round. It tells you why in one line and does not ask.

The round cap is therefore the limit on the rounds that your host chooses by itself. You can ask for a round at any time, even after a clean review. A reviewer that failed in a code review can also require a round, so that its view is not missing. Past the cap, a round that nothing requires starts only when you ask, or when a [follow-up](implement.md) calls for it; it costs as much as a first review, and Dispatch warns you.

A later round goes to all configured reviewers after an accepted must-fix finding, after an accepted `SHOULD` finding below the cap, past the cap when nothing requires it, and when the target did not change; else it goes to the first reviewer. A round that only confirms rejected must-fix findings asks the reviewers who raised them, as [Faster rounds](#faster-rounds) says.

Findings of every round follow the same rules. An accepted must-fix finding at the review ceiling comes to you for a decision. In a plan or design, an accepted must-fix finding also holds approval and the first writer until a later round reviews its fix, past the cap too, or you decide to skip that round. You can say so at any time, and a lite review does not replace that round.

### Fewer calls and merged findings

When a review mixes native subagent and platform delegate reviewers, the call that runs the platform delegates also settles every native reply that is already complete and valid, so the round ends there instead of costing a third call. A reply that is missing or invalid keeps the round waiting for one more call. Findings that two reviewers raise at the same place, within 15 lines and in related categories (for example `correctness` and `reliability`), merge into one finding. It keeps every reviewer, proposed fix and tag, and `findings.md` lists the extra tags as `alternate tags`. The finished call also names the next step: rule the findings and append the rulings file, record the step-back, or move on when the round is clean.

### Faster rounds

- **Diff in the prompt:** each reviewer gets a short, size-capped list of changed files and diff hunks, so it need not rebuild the diff; it still reads the full source. Plan and design reviews get it from round 2. Sensitive paths are left out of it and only counted, although the prompt's scope line still names changed paths.
- **Slow reviewers:** Dispatch can stop a slow platform delegate early once enough of the round's voices have settled and ask it to answer from its work so far; no voice is dropped, and native subagent reviewers are not stopped. You can [tune or turn off the early stop](configuration.md#tune-early-wrap-up).
- **Confirming a rejected must-fix:** when the target is unchanged and no must-fix finding was accepted, only the reviewers who raised the rejected findings are asked again, and each resumes its earlier platform delegate session where it can.

### Proposed fixes and fix choices

Each finding states the defect, and the reviewer's remedy appears as a **Proposed fix**. It is a proposal: your host may remove the defect another way. When your host accepts a finding, it records its fix choice with the ruling: `proposed` when the fix meets the [fix bar](../templates/quality-bar.md#shared), otherwise `alternative` with a reason. Dispatch refuses an accepted ruling without a fix choice and checks only that the choice is present. `diagnostics.md` counts the choices per review under `Review rounds`.

### Stepping back when fixes keep causing findings

From round 2, Dispatch marks a round when a unit has been flagged hot in two rounds running, when a unit that had a must-fix finding accepted draws another must-fix finding, or when at least two findings and more than half of the round's findings come from earlier fixes. The `review run` result then sets `stepBackDue`. Before it records that round's accepted rulings, your host looks for a shared cause and records one outcome:

- `patch`: keep patching, with evidence that the cause is local or the review is converging.
- `rewrite`: rewrite the named units whole from their governing requirements and the accepted defects.
- `re-author`: re-author the plan or design.
- `user`: bring a requirement or verb change to you.

Your host decides `patch`, `rewrite` and `re-author` of a plan or design without asking you. A step-back outcome moves neither the round cap nor the review ceiling; the ceiling stays the last resort. See [step-back procedure](../review-fixes.md#step-back-procedure).

### Flow at a glance

```mermaid
flowchart TD
    User(["👤 Design, plan,<br/>working tree, or Git range"]) --> Ground["🔍 Ground the target<br/>(explorers)"]
    Ground --> Spec["📄 Reuse or author<br/>governing spec"]
    Spec --> Route["🧭 Infer kind; route reviewers"]
    Route --> Review["⚡ Independent reviews"]
    Review --> Rule{"⚖️ Finding backed by<br/>evidence and intent?"}
    Rule -->|No| Reject["🚫 Rejected"]
    Rule -->|Yes| Apply["🔧 Apply accepted safe fixes"]
    Apply --> Verify["✅ Verify"]
    Reject --> Next{"🔄 Another round?"}
    Verify --> Next
    Next -->|Required, or chosen below the cap| Review
    Next -->|No, fixes applied| Lite["🔎 Lite review"]
    Next -->|No fixes| Report
    Next -->|Disputed or intent call| User
    Lite --> Report
    Report --> User
    User -->|Asks for another round| Review
```

## How to use it

Name what you want reviewed. For code, no range means uncommitted changes; provide a Git range to include committed work.

```text
/dispatch review: <path/to/system.design.md>
/dispatch review: <path/to/change.plan.md>
/dispatch review code
/dispatch review code: main..HEAD
```

The `.plan.md` and `.design.md` extensions let Dispatch infer the target type; other paths default to code review. Your host agent evaluates findings against the work's intended outcome. See [review rules](../review-rules.md) for how findings are assessed and resolved.

## When the target changes

Existing findings remain available when files change. Your host agent decides whether they still apply or whether another review is needed. The report distinguishes what reviewers inspected from later changes the host judged safe to reuse.
