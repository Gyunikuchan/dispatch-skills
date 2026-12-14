# Verify

1. **Resolve target and spec:**
   - Target the session integration when present, else the working tree, unless the argument names a revision. For a revision other than checked-out HEAD, create a detached checkout under `<session>/.state/`, report-only (no fixes), and remove it after verification.
   - Use the bound spec. If absent, [resolve the session spec or author one](../spec-authoring.md#resolve-and-author) from the full discussion and diff as for standalone code review; label inferred requirements and add no authoring approval gate.
2. **Run checks:** When `implement` invokes this stage, skip `check run`. For standalone `verify` on the session integration (not a named revision) when `status show` reports a bound plan, run [`check run`](../toolkit.md#check-run) first. If `check run` fails, route to repair under [routing](../../SKILL.md#routing) and rerun before launching the verifier. A failed check or baseline is not runtime proof.
   - Pass `--reuse` only under its [precondition](../toolkit.md#check-run).
3. **Choose cycle and launch verifier:**
   - Cycle: one above the highest verification record, or 1. An interrupted run or an open `verification-recheck` keeps its cycle; a re-check reopens it and reuses its `assignment.json` as `assignmentPath` (`--init-assignment` refuses an existing file). Every new cycle and every re-check launches a fresh verifier.
   - When nothing runnable can be proved and checks did not fail, skip the launch with a reason and record `no-op`; that is the only `no-op`. A launched verifier that finds nothing runnable returns `not proved` rows.
   - Otherwise write the assignment, or scaffold it with `--init-assignment` (a call that renders no brief; it seeds whole REQs, so narrow each seeded claim to the sub-REQs its increment's plan criteria cover), and render [brief verifier](../toolkit.md#brief-verifier) with `focus`, `assignmentPath` and `testEdits`; `cycle`, `checkoutPath`, `base` and `specPath` default from the open integration record, bind and ledger. In `focus`, add `checks passed` per that section.
   - Launch the utility worker on its returned values; without a launch tool, run it inline under the same boundaries.
   - A standalone run with no open integration has no default for `checkoutPath` (the verified tree), `base` (the revision it is judged against) or `cycle`, nor for `specPath` without a bind record: pass each.
   - `testEdits` defaults to `false`; pass `true` for initial implement verification and standalone verification on the current checkout before any integration verification record. A named revision other than HEAD, a post-review re-check and a user's no-test-edits request keep `false`.
   - Report `<session>/verification/<cycle>/report.txt` (one verifier) or `<session>/verification/<cycle>/lane-<n>/report.txt` (per lane); never share one report across cycles. A continuation (a re-check, or a continued verifier) leaves earlier report and claims files unchanged and writes `report-<k>.txt` and `claims-<k>.json` (`k` from 2) beside them, in its lane directory for a lane; `brief verifier` names them for a fresh verifier, so tell a continued one.
   - Assignment `<session>/verification/<n>/assignment.json`: a claim (`id`, `req`, `claim`) for each governing REQ that the cycle proves; an `uncovered` entry (`req`, `reason`) for each other.
   - A claim keeps its ID in every cycle: reuse the carried row's ID, `req` and `claim` from the stored `rows` from `ledger query` of the latest non-`no-op` verification record of the same target (integration target: after the current opening). A cycle of target `other` assigns all claims of that record again. A new claim takes the next `A<n>` above every carried and assigned ID; a verifier-added row takes `A<cycle>.<k>`.
   - Correct each `brief verifier` warning (omitted REQ, parse problem, `specPath` for `assignment REQ coverage not checked`) and render again.
   - For two or more independent lanes, follow [verifier lanes](../verifier-lanes.md).
4. **Handle approvals:** The verifier finishes unblocked checks before returning `NEEDS_APPROVAL` with a batched request. Use the [Decision Frame](../decision-frame.md#user-gate-boundaries) to obtain and record the user's approval quote before risky actions; continue the same subagent. A declined check is `not proved` and is a limit, not an issue. The [verifier brief](../templates/verifier-brief.md#proof-standards) holds the approval classification.
5. **Persist report, rule issues and fix:**
   - The report, artifacts and claims file `<session>/verification/<n>/claims.json` stay under `<session>/verification/`.
   - The reply gives `concerns: <n>`. Check each verifier-added row (`added: true`) and each concern against governing intent and its evidence; when an added claim is wrong or its grade outruns its evidence, grade it `not proved` in the corrections file.
   - When the host refuses the report or claims write, save the text the verifier returns inline unchanged at its path.
   - A claims file replaces carried rows by `id`; rows it omits carry their grade (integration target only), and a corrections `retire` list closes claims for every later cycle ([integrate](../toolkit.md#integrate)). A record names each claims file that no earlier record names, earliest first; a later file replaces rows by `id`. New rows take `A<cycle>.<k>`.
   - Tell each continuation the approval quote or issue IDs it answers; its report names them.
   - Verify each issue claim against intent and evidence; rule it with subject `verification:<cycle>:V<n>` and key `ruling:verification:<cycle>:V<n>` as accepted, rejected, duplicate or deferred with a rationale.
   - On resume, rule each unruled reported issue first.
   - Fix accepted issues on the verified tree and continue the same verifier to re-check only those issues.
   - Escalate recurrence through the Decision Frame, and when three fix rounds per issue finish with an accepted issue still open.
   - Commit verifier-added tests and integration fixes per implement step 6 before the cycle's record; on target `other` they stay uncommitted (`dirty: true`), with no delivery step.
6. **Record outcome:** After settlement append an `integrate` verification record ([integrate](../toolkit.md#integrate)):
   - Give cycle, full tested `head`, nonblank reason and open accepted unfixed issues.
   - Name `spec` (repository-relative), `claims`, optional `artifacts`, `corrections`, `covers` (late fixes the cycle made or re-checked) and `target` (`other` for a working tree without an integration or a named revision). The append derives `outcome`; leave it out.
   - Name `report` for `proved` and `partial`. Set `dirty: true` when the standalone tested tree has uncommitted changes.
   - A standalone run ends with `report render` (another tree: `<session>/verification-summary.md`).
   - When the append refuses a claims file, continue the same verifier once to write the correction as its next `claims-<k>.json` and name that file instead; else drop that file from `claims` (with no file left, name an empty `{}` corrections file) and retry.
   - Read the append warnings. A row that reuses a carried row's `id` for another `req` or `claim` refuses the append, naming each `id`, and writes nothing: continue that cycle's verifier once to return it under a new `A<n>` in a new claims file, else grade it `not proved` in the corrections file, then retry.
   - After the append, rule each stored concern as in step 5, with subject `concern:<cycle>:C<n>` and key `ruling:concern:<cycle>:C<n>`. A concern ruling does not block delivery or change current proof.
   - A static-check concern arises only in a `testEdits: true` cycle; its `alternative` names the proposed check. For an accepted one on the integration target, run the check on the integration tree first. When it passes, commit it and rule `late-fix:<commit>` `unaffected`. When it fails, its violations become verification issues routed to repair and closed by a later `covers` entry. On target `other` it stays an uncommitted edit, as in step 5.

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
