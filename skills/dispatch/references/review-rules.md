# Review rules

Keep findings, sources, fixes, duplicates, revision, scope and rulings in linked artifacts; leave generated sections to the toolkit, which refreshes bound plan/design findings after each completed round, ruling or post-review bind. Walkthroughs derive findings from the ledger. Retain a full standalone report; inspect raw platform output when evidence is disputed. The [shared review prompt](templates/review-prompt.md) owns what reviewers read and adjacent discovery.

## Adjudicate

Read `findings.md` before ruling. Check `intent` and `spec` findings first against REQs and DECs; use `spec` for governing-text defects and `testing` for missing verification. A finding marked `unresolved-locus:` never matches by location: find its locus from its defect text. Rate with the [severity rubric](templates/review-severity.md#rubric).

**Accept a finding when it is real, reachable and worth its fix.** Verify the claim against current source and governing outcomes. Then apply the [Proportionality bullet](templates/quality-bar.md#shared) and the [grounding rules](templates/review-severity.md#grounding): name the caller, input or fault that triggers the failure, and weigh the harm against what the fix adds in code, tests, states and reading. Why: each accepted fix is a new mechanism for the next round to probe, so accepting every valid but improbable finding grows the surface it meant to shrink. Votes never decide.

- Reject a valid finding whose fix costs more than its expected harm. Example: a parser finding about an unusual dash glyph in a range needs new branches and oracle rows; reject it.
- Reject a non-critical `contrived` finding by default; accept it only when its fix deletes or narrows code, states or text.
- A maintainability or performance finding against a writer-reported `Shortcut:` is one case: reject it after verifying the stated limit and citing the report, unless the expected load crosses that limit. A shortcut that removes a simplicity-floor protection is a defect.
- Never reject missing trust-boundary validation or another simplicity-floor protection on proportionality: attacker-controlled input at a trust boundary is reachable.
- The rationale states the trigger path checked and what the fix would add. A rejected MUST still needs [confirmation](#rejections-and-confirmation).

A settled DEC may resolve an intent claim without the user: cite it in the rationale. Cases that the [user gate](decision-frame.md#user-gate-boundaries) lists go to the user; record changed intent through [spec operation](spec-stage.md#revision-protocol). For an accepted unrequested-behaviour `intent` finding, the orchestrator removes the behaviour; keeping it changes intent and needs a recorded user quote through the user gate.

Fill `rulings.json` with `accepted`, `rejected`, `duplicate` or `deferred` and an evidence-backed rationale; an `accepted` ruling also takes `fix` ([Fix](#fix) step 2). Append the array in one `ledger append`; [ruling](toolkit.md#ruling) owns subjects, keys and rating-override mechanics. Refute any finding detail (defect, locus, category, origin, proposed fix) with source evidence in `rationale`. Raise or lower a rating with `impact`, `trigger` or both, `critical` included; `critical` names the boundary crossed or data lost. An accepted correction keeps its fix and needs no reviewer confirmation. Reject a repeated settled claim without new evidence by citing the prior ruling. Before accepting a finding that reverses an earlier accepted ruling or an approved plan criterion, cite the governing spec or plan in the ruling and resolve the conflict there. Malformed, empty, truncated or refused platform reports use [platform fallback](platforms.md); keep claims with unknown nonempty tags as uncategorized with originalTag.

## Rejections and confirmation

A rejected MUST stays pending until each original logical source slot, or its configured reserve or native substitute, explicitly agrees with an evidence-backed rationale. Why: the orchestrator alone must not dismiss a defect that an independent reviewer found blocking. For a tool-only finding, use the first non-reserve reviewer in its original saved roster; with none, stop with `review-confirmation-required`. The next review sends each slot its own captured requests; when the [confirmation-only predicate](toolkit.md#review-run) holds, that review is the compact round. Missing, malformed, failed or unattributed replies leave the rejection pending; omission from ordinary findings is not agreement. SHOULD and CONSIDER rejections need no confirmation.

A second consecutive explicit disagreement, or a second consecutive completed round past the cap without a valid attributed reply from an assigned source, opens `rejection:<review>:<finding>` and blocks review launches in that series; `review run` counts replies and opens it, and target or rationale edits do not resolve it. Escalate through the [Decision Frame](decision-frame.md#review-escalation) and retain the user decision evidence in a resolved escalation record before retrying; resolution re-arms confirmation. Accepting the finding for repair removes the obligation.

Delivery and report completion require confirmed applicable MUST rejections. Bound plan/design and current integration-base reviews retain obligations across content edits and disabled phases. A duplicate ruling cannot close a pending original; a later target edit does not reopen a confirmed unchanged ruling; rejecting the same finding under a new ruling needs fresh confirmation.

## Fix

Route accepted fixes within governing scope. Plan and design fixes go to the orchestrator. In implementation integration, a mechanical correction confirmed by a deterministic check goes to utility first; a remaining fix goes to the responsible task writer if it changes multiple files, an executable production statement, a runtime-changing production configuration or schema directive, or a test assertion; the orchestrator handles remaining small fixes. A content-preserving rename counts as one file; an importer edit, another. Standalone review uses direct orchestrator fixes. Follow the [integration assignment procedure](review-fixes.md) for writer and utility fixes. Before editing, identify every source, test, fixture, helper and generated path needed; verify fixes and record evidence.

The orchestrator runs steps 1–3, 7 and 8; each fixer runs steps 4–6.

1. Rule every finding in the round before the first edit.
2. An accepted ruling accepts the defect, cites its governing REQ, DEC, AD or code contract, checks a fix that adds or changes behaviour against the governing AD, and judges the proposed fix against the [fix bar](templates/quality-bar.md#shared): `fix: proposed` when it meets the bar, else `fix: alternative: <reason>`. The choice sets direction; steps 4–6 stay with the fixer.
3. Look for a cause shared across finding groups; state one root cause per group. Resolve each group as one change, ordered by interfaces. Fix a defective predicate so every reachable failing state passes, not only the listed case; update every print site of the changed fact.
4. Before changing text or code, check why it exists and who uses it. Prefer narrowing or removal; if the fix grows its unit, state why neither meets the requirement. Name the tests, golden fixtures and byte or line ceilings that pin it, with headroom; a trim keeps every pinned rule. For each qualifier, branch or field the fix deletes or narrows, list the consumer that relied on it (in the reply or `edit` rationale) and confirm it still holds before the next round.
5. Fix at the artifact's layer: spec states intent and acceptance; design, architectural contracts and invariants; plan, tactics, tasks, interfaces and verification; code, routine mechanisms. Answer a request for design mechanism with a contract and route the tactics to the plan.
6. Before writing a claim about existing code or docs, confirm at source that it holds; for data production or consumption, find the code that writes or reads it. Write each verified fact the fix depends on into the artifact.
7. Read `findings.json` `units` and `stepBack`. Rewrite a hot unit, or step back when the summary states `step-back due`, under the [step-back procedure](#step-back-procedure).
8. After each accepted plan or design fix batch, including final-round fixes, run a lightweight fix review before the next round or report. Without a launch tool, run the brief inline, record mode `inline` in the note and mark the review inline in the verb report (the plan or design handoff).
   - Record the edit and render the brief via `lint run --edit --fix-review-lite`; launch it on its `launchAs`.
   - Rule each claim like a finding under [Adjudicate](#adjudicate): verify it at source and reject, with source evidence, one that fails that test; a refusal names the requirement or contract it protects. Fix or rule every claim before the next round or report. Repeat the review once at most per batch, only when the batch fixed an accepted MUST finding, with `--fix-review-lite` on the further `lint run --edit`.
   - After claims settle, record one `note` per batch, including any repeat, from the skeleton that call renders: fill the claim counts, rejected claims with source evidence, and mode. The review is advisory. Send the note with the next `review run --note`, or `ledger append` it before the report after a final batch.

For code and integration fixes, whoever applied them re-reads the changed paths together with the other consumers of each touched contract before the next review round and resolves conflicts; this self-check launches no subagent and changes no roster, cap or round rule.

Adjacent work and optional findings need user opt-in when outside approved scope; preserve unselected findings as follow-ups. In-scope acceptance supplies opt-in only for the selected bounded work. A failed fix or failed check stays open with logs and options.

## Rounds and convergence

Retain reviewed revision, scope, findings, rulings and failed or missing coverage. After edits, choose continued coverage from changed paths, accepted fixes and disputed claims; never attribute newer bytes to an earlier review.

A round `n > 1` runs confirmation-only when the [confirmation-only predicate](toolkit.md#review-run) holds: it resolves only pending MUST rejection requests with a compact prompt. Otherwise `review run` sets the roster and its label at round start (full after a decisive finding, else one narrowed target, or an open slot in a `code-integration` review). Every completed form satisfies delivery identity. A sync merge (record `synced`) or sync repair needs no review round; the lite review in [implement](verbs/implement.md) covers it.

Level policy selects roster and round caps; every round saves the round-1 cap, so a later level change moves neither cap nor ceiling. An accepted MUST fix or a pending MUST rejection earns continuation past the saved cap up to the ceiling ([review run](toolkit.md#review-run) `budget` owns the arithmetic and only reports; an unruled MUST earns no continuation). A `review-ceiling` refusal opens `ceiling:<review>:<ceiling>` and blocks new rounds until a user-quoted resolution records `re-author:`, `model-effort:`, `relax-split:`, `close:` or `defer:`. Route that refusal through the [review escalation Decision Frame](decision-frame.md#review-escalation) and preserve its resolution record.

**Final round.** At the final completed round that reaches or passes the saved round-1 cap (also after a MUST-driven continuation), rule each SHOULD finding by the same [test](#adjudicate) and apply the accepted ones; a finding corrected from a higher rating to CONSIDER counts as SHOULD. An applied fix needs no review round solely for itself, but none lands without a lite review:

- Plan and design fixes run [step 8](#fix) before the report.
- Code fixes get the lite review before `worktree deliver` in implementation, or before the report in a standalone code review (direct fixes, no deliver). Run a research explorer (`brief explorer`) whose objective names the accepted findings; the fix diff (the reviewed-to-fix commit range, or in a standalone review the working-tree diff from the reviewed revision plus new untracked files); and, by path, the quality bar's Fix bar, New-mechanism bar and Proportionality lines and the [grounding](templates/review-severity.md#grounding) section. Rule its claims as in step 8; in implementation, commit each accepted fix via `worktree commit` and rerun checks. Then `ledger append` one `note` under key `fix-review-lite:<review>:<round>:<n>`. Its text is the plan and design skeleton with `kind code`: `raised <n>` and `confirmed <n>` claims, then `unhandled mechanism <raised>/<confirmed>` and `rejected <id: evidence | none>`. The toolkit adds no gate.
- The completed review stays the baseline: record each correction with its current verification and report it as verified but not re-reviewed. Accepted MUST fixes still need review unless the user resolves the ceiling with `close:`, which applies them and records each as un-re-reviewed. Pending MUST rejections still need confirmation; unrelated or unverified edits need review.

Load [failed-slot coverage](review-coverage.md#failed-slot-coverage) only on a slot failure, and [repository changes](review-coverage.md#repository-changes-from-native-voices) only when a round reports `repositoryChanges`.

### Step-back procedure

Run this procedure when the `review run` summary states `step-back due` or a finding recurs after an accepted fix. `rulings.json` then holds a `step-back:<review>:<round>` skeleton, and `ledger append` refuses the round's accepted rulings until a filled outcome is in the batch or the ledger. The orchestrator decides from round 2 without the user, except for `user`.

1. Look for a cause shared by the round's fix-induced findings and hot units: one fact stated in several places; a fix that added a mechanism the artifact never grounded; a requirement that the fixes cannot satisfy; content at the wrong document layer.
2. Record one outcome as a `ruling` with subject `step-back:<review>:<round>` and a one-line `rationale`:
   - `patch`: continue patching; state the evidence that the cause is local or the review is converging. A repeated `patch` states what changed since the previous step-back. A unit rewritten in the previous round reads as hot again; a `patch` that names the rewrite is valid.
   - `rewrite`: rewrite the units the rationale names, whole. Derive each from its governing requirements and the accepted defects, not the patch history; cite its task, criterion, REQ, DEC, AD or interface IDs and search the artifact for them.
   - `re-author`: re-author the plan or design the same way.
   - `user`: decide through the [Decision Frame](decision-frame.md#review-escalation): relaxing or splitting a requirement, moving a plan up to a design, re-authoring code. Discarding integrated code stays a [user gate](decision-frame.md#user-gate-boundaries).
3. The next round reviews a rewritten unit or re-authored artifact under the existing admission rules. At a final round with no accepted MUST, no round follows: choose `patch` or `user`.
