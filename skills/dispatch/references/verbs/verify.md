# Verify

1. **Resolve target and spec:**
   - Target the session integration when present, else the working tree, unless the argument names a revision. Check out a revision other than HEAD detached under `<session>/.state/`, report-only, and remove it afterwards.
   - Use the bound spec. If absent, [resolve or author one](../spec-authoring.md#resolve-and-author) from the full discussion and diff as for standalone code review, labelling inferred requirements, with no authoring approval gate.
2. **Get checks passed:** When `implement` invokes this stage, skip `check run`. For standalone `verify` on the session integration with a bound plan (`status show`), run `check run` first. On failure, route to repair under [routing](../../SKILL.md#routing) and rerun before the lead launches; a failed check is no proof.
3. **Skip or launch the lead:** Skip only a change that affects neither runtime behaviour nor instructions that agents or users follow, since any other change can break what checks miss; record `no-op` with that reason and repeat it in the final report. Otherwise render `brief verifier` with `focus` and launch the lead on its returned values. A standalone run with no open integration passes `cycle`, `checkoutPath`, `base` and, without a bind record, `specPath`. Correct each warning that a changed value or state can fix and render again; carry on with the rest.
4. **Carry approvals:** The lead returns `NEEDS_APPROVAL` with one batched request. Use the [Decision Frame](../decision-frame.md#user-gate-boundaries) to obtain and record the user's approval quote before any risky action, then continue the lead with it. The [brief](../templates/verifier-brief.md#proof-standards) classifies approvals.
5. **Rule issues and fix:**
   - Check each issue and concern against intent and evidence. Rule an issue with subject `verification:<cycle>:V<n>` (key `ruling:<subject>`) as accepted, rejected, duplicate or deferred, with a rationale; on resume, unruled issues first.
   - Send all rejections with reasons to the lead in one message; it withdraws or upholds each once. Accept an upheld issue; if you still disagree, the user decides through the [Decision Frame](../decision-frame.md) before delivery.
   - When a row's grade outruns its evidence, grade it `not proved` in a corrections file.
   - Fix accepted issues on the verified tree. A writer adds an accepted missing test or static check (a concern's `alternative` names it), never in a post-review re-check (implement step 9); a failing new check is an issue. Commit these per implement step 6 before the cycle's record so its `head` holds them; on target `other` they stay uncommitted (`dirty: true`).
   - Re-check by continuing the retained lead on a newly rendered brief with the same `cycle`, for current credited checks, file names and IDs; it covers only the claims that the fix touched. Start a fresh lead only when the host cannot continue the first.
   - Escalate recurrence through the Decision Frame, and when three fix rounds leave an accepted issue open.
6. **Record outcome:** After settlement append an `integrate` verification record (`help integrate`) with `open` (accepted unfixed issues), `spec`, `claims` (each file no earlier record names, earliest first), optional `artifacts`, `corrections`, `covers` and `target` (`other` for a tree without an integration, or a named revision).
   - On a `REQ gaps` warning, continue the lead once for the missing REQs and append again.
   - When the append refuses a claims file or row, continue the lead once for a corrected claims file and name that instead; else grade the rows `not proved` in the corrections file or drop the file (none left: name an empty `{}` corrections file), and retry.
   - Save text that the lead returns inline after a refused write at its path.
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
