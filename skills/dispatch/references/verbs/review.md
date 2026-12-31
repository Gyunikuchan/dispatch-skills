# Review

1. **Resolve and read** the [governing spec](../spec-stage.md#readers-and-document-layers). Use `review run` with kinds `plan`, `design` or `code`; artifact extensions infer plan or design; an explicit kind wins.

   Code targets are `integration`, a bound-plan task ID, `worktree`, `<a>..<b>` or `<rev>`; for an ambiguous target, `help review run` gives the resolution order. `integration` reviews the accumulated candidate and a task ID its finished launch; `<a>..<b>` resolves exact commits and `<rev>` compares merge-base with HEAD. Session state is excluded.

2. **Each kind applies** [shared](../quality-bar.md#shared) at adjudication, plus:

   - For a plan or design, [spec](../quality-bar.md#spec) with [plan](../quality-bar.md#plan) or [design](../quality-bar.md#design): the review refuses until the user confirmed the current spec, and fixes are recorded with `lint run --edit` ([revision protocol](../spec-stage.md#revision-protocol)).
   - Code: [code](../quality-bar.md#code) and [testing](../quality-bar.md#testing), with no added approval gate; rerun verification after code changes, because no full run follows.

3. **Adjudicate** under [adjudication](../review-rules.md#adjudicate) from the full findings in `findingsFile`; for accepted bounded fixes, apply [fix procedure](../review-rules.md#fix). `worktree commit` reaches only the integration checkout, so commit fixes to a `worktree` target only when the user asks. Rerun review for continuation or native replies. No findings is no proof of success.
