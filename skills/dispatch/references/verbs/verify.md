# Verify

1. **Resolve target and spec:**
   - Target the session integration when present, else the working tree, unless the argument names a revision. Check out a revision other than HEAD detached under `<session>/.state/`, report-only, then remove it.
   - Use the bound spec. If absent, [resolve or author one](../spec-authoring.md#resolve-and-author) from the full discussion and diff as for standalone code review, labelling inferred requirements, with no authoring approval gate.
2. **Get checks passed:** Under `implement`, skip `check run`. For standalone `verify` on the session integration with a bound plan (`status show`), run `check run` first. On failure, route to repair under [routing](../../SKILL.md#routing) and rerun before the lead launches; a failed check is no proof.
3. **Skip or launch the lead:** Skip only a change that affects neither runtime behaviour nor instructions that agents or users follow and that no verification in the host rules covers, since any other change can break what checks miss; record `no-op` with that reason and repeat it in the final report. Otherwise render `brief verifier` and launch the lead on its returned values; the lead plans its own proof, so add `--constraints` only for hard limits, user concerns or non-goals (`help brief verifier`), never probe methods. A standalone run with no open integration adds `--cycle`, `--checkout-path`, `--base` and, without a bind record, `--spec-path`. Fix each warning that a changed value or state can fix and render again.
4. **Carry approvals:** The lead returns `NEEDS_APPROVAL` with one batched request. Use the [Decision Frame](../decision-frame.md#user-gate-boundaries) to obtain and record the user's approval quote before any risky action, then continue the lead with it. The [brief](../templates/verifier-brief.md#proof-standards) classifies approvals.
5. **Rule issues and fix:**
   - Check each issue against intent and evidence. Rule an issue with subject `verification:<cycle>:V<n>` (key `ruling:<subject>`) as accepted, rejected, duplicate or deferred, with a rationale; on resume, unruled issues first.
   - Send all rejections with reasons to the lead in one message; it withdraws or upholds each once. Accept an upheld issue; if you still disagree, the user decides through the [Decision Frame](../decision-frame.md) before delivery.
   - When a row's grade outruns its evidence, grade it `not proved` in a corrections file.
   - Fix accepted issues on the verified tree (under `implement`, in code review 1's batch). A writer adds an accepted missing test or static check (a concern's `alternative` names it), never in the post-review re-check of `implement`; a failing new check is an issue. Commit these with `worktree commit` before the cycle's record so its `head` holds them; on target `other` they stay uncommitted (`dirty: true`).
   - Re-check by continuing the retained lead on a newly rendered brief with the same `cycle`, for current credited checks, file names and IDs; it covers only the claims that the fix touched, and a narrow fix (unit-tested or wording) grades from tests or the diff. Start a fresh lead only when the host cannot continue the first.
   - Escalate recurrence through the Decision Frame, and when three fix rounds leave an accepted issue open.
6. **Record outcome:** After settlement append an `integrate` record of phase `verification`. It requires `cycle`, `head`, `reason`, `open` (accepted unfixed issues) and, for a `proved` or `partial` outcome, `report`. Add `spec`, `claims` (files no earlier record names, in order) and as they apply `artifacts`, `corrections`, `covers` and `target`.
   - On a `REQ gaps` warning, continue the lead once for the missing REQs and append again.
   - When the append refuses a claims file or row, continue the lead once for a corrected claims file and name that instead. A refused file with no good row stays out: grade its rows `not proved` in a corrections file, which `lint run` checks, and retry.
   - Save the lead's inline text after a refused write at its path.
   - After the append, rule each stored concern with subject `concern:<cycle>:C<n>` (key `ruling:<subject>`); it blocks no delivery.
   - A standalone run ends with `report render`.

## Step reads

| Step | Reads |
| --- | --- |
| Resolve intent | [layers](../spec-stage.md#readers-and-document-layers) |
| Resolve intent | [scope](../spec-stage.md#scope) |
| Get checks passed | `help check run` |
| Launch the lead | `help brief verifier` |
| Record outcome | `help ledger append` |
| Record outcome | `help integrate` |
