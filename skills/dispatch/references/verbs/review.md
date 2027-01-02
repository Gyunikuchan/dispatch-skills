# Review

1. **Resolve and read** the [governing spec](../spec-stage.md#readers-and-document-layers). Run `review run` with kind `plan`, `design` or `code` (extensions infer plan/design; explicit kind wins).

   Code targets: `integration` (accumulated candidate), a task ID (finished launch), `worktree`, `<a>..<b>` (exact commits) or `<rev>` (merge-base to HEAD); see `help review run` for ambiguous targets. Session state is excluded.

2. **Criteria:** apply [shared](../quality-bar.md#shared) at adjudication, plus:
   - For plan or design: [spec](../quality-bar.md#spec) with [plan](../quality-bar.md#plan) or [design](../quality-bar.md#design); review requires a confirmed current spec, and fixes record via `lint run --edit` ([revision protocol](../spec-stage.md#revision-protocol)).
   - Code: [code](../quality-bar.md#code) and [testing](../quality-bar.md#testing), no added approval gate. Rerun verification after edits, since no full run follows.

3. **Adjudicate** from full `findingsFile` entries under [adjudication](../review-rules.md#adjudicate); apply [fix steps](../review-rules.md#fix) for accepted bounded fixes. `worktree commit` reaches only integration—commit `worktree` target fixes only when requested. Rerun review for continuation or native replies. Zero findings is no proof of success.
