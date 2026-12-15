# Review

Resolve and read the [governing spec](../spec-stage.md#readers-and-document-layers). Use `review run` with kinds `plan`, `design` or `code`; artifact extensions infer plan or design, and an explicit kind wins. Supply `--spec <path>` or use the bound spec. Standalone review needs no bound plan and adds no approval gate.

Code targets are `integration`, a bound-plan task ID, `worktree`, `<a>..<b>` or `<rev>`; `help review run` gives their resolution order. Integration reviews the accumulated integration candidate; a task reviews its finished launch. Revision ranges resolve exact commits; a single revision compares merge-base with HEAD. Session state is excluded.

At adjudication apply [shared](../templates/quality-bar.md#shared) and: for plan, [spec](../templates/quality-bar.md#spec), [plan](../templates/quality-bar.md#plan) and [testing](../templates/quality-bar.md#testing); for design, [spec](../templates/quality-bar.md#spec) and [design](../templates/quality-bar.md#design); for code, [code](../templates/quality-bar.md#code) and [testing](../templates/quality-bar.md#testing). Adjudicate under [review rules](../review-rules.md) from the full findings at the result path (`help ruling`), and apply accepted bounded fixes under the [fix procedure](../review-rules.md#fix). Record plan and design fixes with `lint run --edit` (`help edit`). Rerun review for continuation or native replies and rerun verification after code changes. A missing finding is not proof of a successful review.

## Step reads

| Step | Reads |
| --- | --- |
| Spec and target | [governing spec](../spec-stage.md#readers-and-document-layers) |
| Run review | `help review run` |
| Adjudicate | [review rules](../review-rules.md) |
| Slot failure only | [failed-slot coverage](../review-coverage.md#failed-slot-coverage) |
| Repository change only | [repository changes](../review-coverage.md#repository-changes-from-native-voices) |
| Fixes and reruns | [fix steps](../review-rules.md#fix) |
