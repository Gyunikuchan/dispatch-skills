# Review

Resolve and read the [governing spec](../spec-stage.md#readers-and-document-layers). Use `review run` with kinds `plan`, `design` or `code`; artifact extensions infer plan or design; an explicit kind wins. Standalone review needs no bound plan.

Each kind applies [shared](../quality-bar.md#shared) at adjudication, plus:

- For a plan or design, [spec](../quality-bar.md#spec) with [plan](../quality-bar.md#plan) or [design](../quality-bar.md#design): the review refuses until the user confirmed the current spec, and fixes are recorded with `lint run --edit` (`help edit`).
- Code: [code](../quality-bar.md#code) and [testing](../quality-bar.md#testing), with no added approval gate; rerun verification after code changes.

Code targets are `integration`, a bound-plan task ID, `worktree`, `<a>..<b>` or `<rev>`; `help review run` gives their resolution order. `integration` reviews the accumulated candidate and a task ID its finished launch; `<a>..<b>` resolves exact commits and `<rev>` compares merge-base with HEAD. Session state is excluded.

Adjudicate under [adjudication](../review-rules.md#adjudicate) from the full findings at the result path (`help ruling`); for accepted bounded fixes, apply [fix procedure](../review-rules.md#fix). `worktree commit` reaches only the integration checkout, so leave fixes to a `worktree` target uncommitted unless the user asks for a commit. Rerun review for continuation or native replies. No findings is no proof of success.
