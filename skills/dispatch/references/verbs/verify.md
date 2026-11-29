# Verify

1. **Resolve target and spec:** Target session integration when present, else the working tree, unless the argument names a revision. For a revision other than checked-out HEAD, create a temporary detached checkout under `<session>/.state/`, report-only: apply no fixes; remove the checkout after verification. Reuse the bound or session spec. If absent, author a spec from the full discussion and diff as for standalone code review, label inferred requirements, and add no authoring approval gate.
2. **Run checks:** When `implement` invokes this stage, its all-checks run already ran on this HEAD; skip re-running `check run`. For standalone `verify`, when targeting the session integration itself (not a separate named revision checkout) and `status show` reports both a bound plan and a session integration, run [checks](../toolkit.md#check-run) (`check run`) first. If `check run` fails, do not launch the verifier: route to repair under [routing](../../SKILL.md#routing) and rerun before launching the verifier. In both cases, apply [brief verifier](../toolkit.md#brief-verifier) to `checks passed`. A failed check or baseline is not runtime proof and prevents outcome `proved` until fixed.
   - Pass `--reuse` only under its [precondition](../toolkit.md#check-run).
3. **Choose cycle and launch verifier:** Choose cycle one above the highest verification record, or 1; an interrupted run retains its cycle. Every new cycle launches fresh. Record `no-op` only when no verifier launches: skip launch, with a reason, when nothing runnable can be proved and checks did not fail. A launched verifier that finds nothing runnable returns `not proved` rows. Otherwise render [brief verifier](../toolkit.md#brief-verifier) with `checkoutPath`, `base`, `specPath` and `focus`. Start `focus` with `Cycle <n>` using the chosen ledger cycle, add `checks passed` per [brief verifier](../toolkit.md#brief-verifier), include `no test edits` for a named revision other than HEAD or a post-review re-check, and include `test edits permitted` for initial implement verification and standalone verification on the current checkout. Launch the utility subagent on its returned values; if the host has no launch tool, run verification inline under the same boundaries. Inspect its delta.
4. **Handle approvals:** The verifier finishes unblocked checks before returning `NEEDS_APPROVAL` with a batched request. Use the [Decision Frame](../decision-frame.md) to obtain and record the user's approval quote before risky actions; continue the same subagent. A declined check is `not proved` and is a limit, not an issue. The [verifier brief](../templates/verifier-brief.md#proof-standards) holds the approval classification.
5. **Persist report, rule issues and fix:**
   - The report, the claims file `<session>/verification/<n>/claims.json` and artifacts live under `<session>/verification/` and stay outside the delivered diff.
   - Store artifacts in the cycle's subdirectory.
   - A continuation may assign new artifact paths there; the verifier writes those artifacts and returns results inline, never rewriting `report.md`.
   - When the host refuses the report write, the verifier returns the full report text and the orchestrator persists it under `<session>/verification/` with its evidence; a refused write needs no user ruling. When the host refuses the claims write, the verifier returns the claims JSON inline and the orchestrator saves it unchanged at the claims path before the step 6 append.
   - A claims file replaces carried rows by `id`; rows it omits carry their grade, and a corrections `retire` list removes rows that no longer apply. A re-check continuation writes a new claims path; name the latest.
   - Append each continuation result to the report under a follow-up heading with its approval quote or issue IDs.
   - New cycles append a cycle heading and preserve earlier content.
   - Verify each issue claim against intent and evidence; record a ruling with subject `verification:<cycle>:V<n>` and key `ruling:verification:<cycle>:V<n>` as accepted, rejected, duplicate or deferred.
   - On resume rule any reported issue without a ruling before continuing.
   - Fix accepted issues on the verified tree and continue the same verifier to re-check only those issues.
   - Escalate recurrence through the Decision Frame; escalate when three fix rounds per issue finish with an accepted issue still open.
   - Standalone on the working tree leaves fixes there, with no delivery step.
6. **Record outcome:** After settlement append an `integrate` verification record with cycle, outcome, full tested `head`, nonblank reason and open accepted unfixed issues. Name `claims` (claims files), optional `corrections` and `target` (`other` for a working tree without an integration or a named revision). The toolkit derives the outcome: `partial` with any `open`; else `no-op` with no claims or corrections file; else `proved` when rows exist and every row is `observed`; else `partial`. It refuses another outcome and names the derived outcome; it refuses a session path that does not exist. `report` is required for `proved` and `partial`. Include report and artifacts as session-relative paths or HTTPS links. Set `dirty: true` when the standalone tested tree has uncommitted changes.

## Step reads

| Step | Reads |
| --- | --- |
| Resolve intent | [spec stage](../spec-stage.md) |
| Run checks | [check run](../toolkit.md#check-run) |
| Launch verifier | [brief verifier](../toolkit.md#brief-verifier) |
| Rule issues and record outcome | [ledger append](../toolkit.md#ledger-append) |
| Escalate approvals and recurrence | [Decision Frame](../decision-frame.md) |
