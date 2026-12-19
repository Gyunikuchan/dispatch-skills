# Review

Resolve and read the [governing spec](../spec-stage.md#readers-and-document-layers). Use `review run` with kinds `plan`, `design` or `code`; artifact extensions infer plan or design; an explicit kind wins. Standalone review needs no bound plan. A plan or design review refuses until the user confirmed the current spec; a standalone code review adds no approval gate.

Code targets are `integration`, a bound-plan task ID, `worktree`, `<a>..<b>` or `<rev>`; `help review run` gives their resolution order. `integration` reviews the accumulated candidate and a task ID its finished launch; `<a>..<b>` resolves exact commits and `<rev>` compares merge-base with HEAD. Session state is excluded.

At adjudication apply [shared](../templates/quality-bar.md#shared) and: for plan, [spec](../templates/quality-bar.md#spec) and [plan](../templates/quality-bar.md#plan); for design, [spec](../templates/quality-bar.md#spec) and [design](../templates/quality-bar.md#design); for code, [code](../templates/quality-bar.md#code) and [testing](../templates/quality-bar.md#testing). Adjudicate under [review rules](../review-rules.md) from the full findings at the result path (`help ruling`), and apply accepted bounded fixes under the [fix procedure](../review-rules.md#fix). Record plan and design fixes with `lint run --edit` (`help edit`). Rerun review for continuation or native replies, and verification after code changes. No findings is no proof of success.

## Step reads

| Step | Reads |
| --- | --- |
| Spec and target | [governing spec](../spec-stage.md#readers-and-document-layers) |
| Run review | `help review run` |
| Adjudicate | [review rules](../review-rules.md) |
| Slot failure only | [failed-slot coverage](../review-coverage.md#failed-slot-coverage) |
| Repository change only | [repository changes](../review-coverage.md#repository-changes-from-native-voices) |
| Fixes and reruns | [fix steps](../review-rules.md#fix) |
