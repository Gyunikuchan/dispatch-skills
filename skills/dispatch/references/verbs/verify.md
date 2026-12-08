# Verify

1. **Resolve target and spec:** Target session integration when present, else the working tree, unless the argument names a revision. For a revision other than checked-out HEAD, create a detached checkout under `<session>/.state/`, report-only (no fixes); remove it after verification. Reuse the bound or session spec. If absent, [author one](../spec-authoring.md#resolve-and-author) from the full discussion and diff as for standalone code review, label inferred requirements, and add no authoring approval gate.
2. **Run checks:** When `implement` invokes this stage, skip `check run`. For standalone `verify` on the session integration (not a named revision) when `status show` reports a bound plan, run [`check run`](../toolkit.md#check-run) first. If `check run` fails, route to repair under [routing](../../SKILL.md#routing) and rerun before launching the verifier. A failed check or baseline is not runtime proof and prevents outcome `proved` until fixed.
   - Pass `--reuse` only under its [precondition](../toolkit.md#check-run).
3. **Choose cycle and launch verifier:** Choose cycle one above the highest verification record, or 1; an interrupted run or an open `verification-recheck` keeps its cycle. Every new cycle launches fresh. Record `no-op` only when no verifier launches: skip launch, with a reason, when nothing runnable can be proved and checks did not fail. A launched verifier that finds nothing runnable returns `not proved` rows. Otherwise write the assignment (or scaffold it with `--init-assignment`) and render [brief verifier](../toolkit.md#brief-verifier) with `focus`, `assignmentPath` and `testEdits`; `cycle`, `checkoutPath`, `base` and `specPath` default from the open integration record, bind and ledger. In `focus`, add `checks passed` per that section. Pass `testEdits: false` for a named revision other than HEAD, a post-review re-check or a user's no-test-edits request, and `testEdits: true` for initial implement verification and standalone verification on the current checkout before any integration verification record. Launch the utility worker on its returned values; without a launch tool, run it inline under the same boundaries.
   - Report `<session>/verification/<cycle>/report.txt` (one verifier) or `<session>/verification/<cycle>/lane-<n>/report.txt` (per lane); never share one report across cycles.
   - Assignment `<session>/verification/<n>/assignment.json`: a claim (`id`, `req`, `claim`) for each governing REQ that the cycle proves; an `uncovered` entry (`req`, `reason`) for each other.
   - A claim keeps its ID in every cycle: reuse the carried row's ID, `req` and `claim` from the stored `rows` in `<session>/ledger.jsonl` of the latest non-`no-op` verification record of the same target (integration target: after the current opening). A cycle of target `other` assigns all claims of that record again. A new claim takes the next `A<n>` above every carried and assigned ID; a verifier-added row takes `A<cycle>.<k>`.
   - Correct each `brief verifier` warning (omitted REQ, parse problem, `specPath` for `assignment REQ coverage not checked`) and render again.
   - For two or more independent lanes, follow [verifier lanes](../verifier-lanes.md).
4. **Handle approvals:** The verifier finishes unblocked checks before returning `NEEDS_APPROVAL` with a batched request. Use the [Decision Frame](../decision-frame.md#user-gate-boundaries) to obtain and record the user's approval quote before risky actions; continue the same subagent. A declined check is `not proved` and is a limit, not an issue. The [verifier brief](../templates/verifier-brief.md#proof-standards) holds the approval classification.
5. **Persist report, rule issues and fix:**
   - The report, artifacts and claims file `<session>/verification/<n>/claims.json` stay under `<session>/verification/`.
   - A continuation may assign new artifact paths in the cycle's subdirectory. The verifier writes them, returns results inline and never rewrites `report.txt`.
   - The reply gives `concerns: <n>`. Check each verifier-added row (`added: true`) and each concern against governing intent and its evidence; when an added claim is wrong or its grade outruns its evidence, grade it `not proved` in the corrections file.
   - When the host refuses the report or claims write, save the text the verifier returns inline unchanged at its path; a refused write needs no user ruling.
   - A claims file replaces carried rows by `id`; rows it omits carry their grade (integration target only), and a corrections `retire` list removes rows that no longer apply. A record names one claims file, so a re-check continuation's claims file goes in its own follow-up record of the cycle; carried rows keep their id and new rows take `A<cycle>.<k>`.
   - Append each continuation result to that cycle's report under a follow-up heading with its approval quote or issue IDs.
   - Verify each issue claim against intent and evidence; rule it with subject `verification:<cycle>:V<n>` and key `ruling:verification:<cycle>:V<n>` as accepted, rejected, duplicate or deferred.
   - On resume rule any reported issue without a ruling before continuing.
   - Fix accepted issues on the verified tree and continue the same verifier to re-check only those issues.
   - Escalate recurrence through the Decision Frame, and when three fix rounds per issue finish with an accepted issue still open.
   - Commit integration fixes per implement step 6; other fixes stay, with no delivery step.
6. **Record outcome:** After settlement append an `integrate` verification record with cycle, full tested `head`, nonblank reason and open accepted unfixed issues. Name `spec` (repository-relative), `claims`, optional `artifacts`, `corrections`, `covers` (late fixes the cycle made or re-checked) and `target` (`other` for a working tree without an integration or a named revision); the append derives `outcome` from the open issues and claim grades (`proved` when every row is `observed` or a `tested` row with written `evidence`); omit it (an explicit one must match) ([integrate](../toolkit.md#integrate)). `report` is required for `proved` and `partial`. Set `dirty: true` when the standalone tested tree has uncommitted changes. A standalone run ends with `report render` (another tree: `<session>/verification-summary.md`).
   - When the append refuses a claims file, continue the same verifier once to correct it and save the result at the claims path; else drop that file from `claims` (with no file left, name an empty `{}` corrections file) and retry.
   - Read the append warnings: REQ gaps, an unreadable spec or one without a REQ list (report gaps not computed), a concern stored under a new ID, and a row that replaces a carried row of another `req` or `claim`. Continue that cycle's verifier once to return the replaced row under a new `A<n>` in a new claims file for a follow-up record; else grade it `not proved` in the corrections file.
   - After the append, rule each stored concern as in step 5: subject `concern:<cycle>:C<n>`, key `ruling:concern:<cycle>:C<n>`, accepted, rejected, duplicate or deferred with a rationale. A concern ruling does not block delivery or change current proof.

## Step reads

| Step | Reads |
| --- | --- |
| Resolve intent | [layers](../spec-stage.md#readers-and-document-layers) |
| Resolve intent | [scope](../spec-stage.md#scope) |
| Spec, only if absent | [authoring](../spec-authoring.md#resolve-and-author) |
| Run checks | `help check run` |
| Launch verifier | `help brief verifier` |
| Record outcome | `help ledger append` |
| Escalate | [Decision Frame](../decision-frame.md) |
