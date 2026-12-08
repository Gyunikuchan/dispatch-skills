import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { helpHeading, stepReadTarget } from "../../scripts/path-bytes.ts";
import type { PlatformKey } from "../../skills/dispatch/scripts/lib/platform.ts";
import { renderDispatchRules } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import type { DispatchRulesRole } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import { qualityCriteria } from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import type { QualityConsumer } from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import type { ReviewKind } from "../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { reviewPrompt } from "../../skills/dispatch/scripts/toolkit/prompts.ts";
import {
  KINDS,
  validateRecord,
} from "../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../helpers/guards.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

const skillRoot = path.join(root, "skills/dispatch");

// The largest render of the role's dispatch-rules section over every host, with diagnostics off; the skill-root prefix of its links is stripped so the figure ignores the checkout path.
const dispatchRulesBytes = (role: DispatchRulesRole) =>
  Math.max(
    ...(["agy", "claude", "codex", "copilot", "opencode"] as const).map(
      (platform: PlatformKey) =>
        Buffer.byteLength(
          renderDispatchRules({
            skillRoot,
            role,
            platform,
            hostOs: "win32",
            diagnostics: false,
            utility: { launchAs: "launch: model m, effort e" },
          }).replaceAll(skillRoot, "")
        )
    )
  );

test("toolkit stays within the structural size budgets", () => {
  const files = fs
    .readdirSync(path.join(root, "skills/dispatch/scripts"), {
      recursive: true,
    })
    .map(String)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));

  const lines = files.reduce(
    (total, file) =>
      total +
      fs
        .readFileSync(path.join(root, "skills/dispatch/scripts", file), "utf-8")
        .split("\n").length -
      1,
    0
  );

  // NOTE: 21960 covers bounded Copilot receipts, exact qualified models, physical effort, actor/billing reporting, and saved native projection/terminal state.
  // NOTE: 22399 also covers durable status, cleanup, and opt-in review recovery correlation, including saved CLI replies in native consume.
  // Oxfmt added 12254 lines to the baseline. Keep the original 16 lines of headroom.
  // The lint style migration added 3865 lines. Keep the same headroom.
  // The shared Node error-code guard and its imports add 18 net lines after consolidation.
  // Runtime guards for stored records and diagnostics add 8 net lines.
  // Verdict, roster, and slot guards for persisted delivery review evidence add 100 net lines.
  // Ledger binding and saved correction guards add 3 net lines.
  // Remaining Oxc type-safety compliance across production scripts adds 932 lines.
  // NOTE: Pre-wave HEAD (6c556ca1) measured 39583 against the 39600 budget (17 headroom; no pre-existing overage).
  // NOTE: The oxlint/oxfmt compliance wave (ac7c9cfc) adds 19649 net lines (formatter churn plus expanded guards and disables), reaching 59232.
  // NOTE: The review.ts -> review-round.ts split overhead sits inside that total. Budget 59248 keeps 16 lines of headroom.
  // NOTE: 59248 was measured after that wave's no-comments autofix stripped rationale comments; restoring them adds 1067 lines over the 59232 measure (60299). Budget 60315 keeps 16 lines of headroom.
  // NOTE: db995365 adds case-insensitive ComSpec resolution and the batch-launcher % path guard (code-scanning #25/#35), reaching 60326. Budget 60342 keeps 16 lines of headroom.
  // NOTE: The `worktree land` combined handler adds 230 lines (the combined handler, step plumbing in the CLI and output, and the hint branch), reaching 60556. Budget 60572 keeps 16 lines of headroom.
  // NOTE: The `lint run --fix-review-lite` and `review run --note` combined handlers add 230 lines (the brief chain, the note append and its step plumbing), reaching 60786. Budget 60802 keeps 16 lines of headroom.
  // NOTE: Code-review fixes to those handlers (note retry dedupe and artifact binding, stepped faults, receipt-first summaries, pins validated before the note append) add 24 lines over 60786, reaching 60810. Budget 60826 keeps 16 lines of headroom.
  // NOTE: Round cause (the `cause` type, pure `roundCause` and its call after the missing-RED append) adds 99 lines over 60810, reaching 60909. Budget 60925 keeps 16 lines of headroom.
  // NOTE: Rounds past cap (the `cause` fact, per-round `cap` in round timing, their allow-list gates and the `Rounds past cap` health bullet) add 56 lines over 60909, reaching 60965. Budget 60981 keeps 16 lines of headroom.
  // NOTE: Resume phase reasons (`RESUME_ROUTES`, `taskPhaseReason`, `keptAutomatedChecks`, pre-integration/terminal/check routing) and the shared section helper (`deriveStatusSections`, `inspectStoredPath`) add 474 lines over 60965, reaching 61439. Budget 61455 keeps 16 lines of headroom.
  // NOTE: Verified bug fixes add 552 net lines over 61439, reaching 61991: integrate conflict keys, lint review-lite target resolution, review-fix exclusivity and file hint, agy map launch hint, empty-output resume cap with the (provider, model) breaker and reprobe reset, closed-review escalation filter, recovery wave outcome emit, diagnostics aliasing and reserve attribution, and H11 thresholds. The lint-driven round timing helper extraction is included. Budget 62007 keeps 16 lines of headroom.
  // NOTE: Judged review fixes add 371 net lines over 62004 (29f0dd35), reaching 62375: the `review run` stale-findings preflight (target resolution now precedes the note append), the `ruling` fix choice, the step-back marker with its summary clause, skeleton, `step-back:` validation and `ledger append` refusal, and the diagnostics review choices with the `Fix choices` and `Step-backs` bullets. Budget 62391 keeps 16 lines of headroom.
  // NOTE: Alternate fixes and defect-keyed identity (the `alternateFixes` field, its merge helper, the shared `identityKey` that replaces the two inline merge keys and `findings.ts` `key()`, and the `findings.md` and brief alternate lines) add 31 net lines over 62378 (ba8c7c60), reaching 62409. Budget 62425 keeps 16 lines of headroom.
  // NOTE: Fix choices (the `fix` sub-lines and the defect sub-line for an `alternative` choice in the brief), the shared `Fix bar` and `New-mechanism bar` lookups (`barLine`) and the one `isAlternativeFix` classifier add 11 net lines over 62409 after consolidation (the shared `strings` list guard and the inline ruling rationale), reaching 62420. Budget 62425 holds with 5 lines of headroom.
  // NOTE: The verification claim table (row contract, claims and corrections parsing, carry, merge, derived outcome, session-path existence and append warnings in `records.ts`, `ledger.ts` and the `ledger append` summary) adds 710 net lines over 62420, reaching 63130. Budget 63146 keeps 16 lines of headroom.
  // NOTE: The integration-only proof gate (`isIntegrationTarget`, the no-op pass-over and the cycle-target ruling filter in `currentRuntimeVerification`, plus the walkthrough proof filter in `report.ts`) adds 30 net lines, reaching 63161. Budget 63177 keeps 16 lines of headroom.
  // NOTE: Spec identity, REQ gaps and concerns in the verification record (`spec` path, `specHash`, `gaps`, merged `concerns`, the `added` row flag, concern renumbering and ruling warnings, carried-row replacement warning, and the shared `sessionRegularFile`, `repositoryFile`, `readSpec` and `uncoveredReqs` helpers in `records.ts`, `ledger.ts` and `artifacts.ts`) add 401 net lines over 63161, reaching 63562. Budget 63578 keeps 16 lines of headroom.
  // NOTE: The `brief verifier` assignment path (the session-path check before any write, the assignment parser and its REQ-coverage warnings, and the optional warnings on `publishUtilityBrief`) adds 160 net lines over 63562, reaching 63722. Budget 63738 keeps 16 lines of headroom.
  // NOTE: The proof section (the pure `proofView` builder with its record selection, warnings and concern dispositions in `report.ts`, the Markdown renderer, link helper and escaping in `walkthrough.ts`, the standalone `verification-summary.md` output and its no-bound-plan path in `report render`, and the exported concern-subject rule in `ledger.ts`) adds 310 net lines over 63738, reaching 64048; code-review hardening of that escaping (terminal-control stripping in plain and code text via `stripControls` in `domain/sanitize.ts`, UTF-8 escapes for HTTPS controls and lone-surrogate replacement in session paths) adds 21, reaching 64069. Budget 64085 keeps 16 lines of headroom.
  // NOTE: Late-fix states (the pure `lateFixes` fold in `integration-state.ts`, the `covers` field and its validation in `records.ts`, the append warnings in `ledger.ts`, the fix-line states in the proof section, and the `lateFixes` and `verificationWarnings` fields in `status.ts` and `cli.ts`) add 293 net lines over 64069, reaching 64362. Budget 64378 keeps 16 lines of headroom.
  // NOTE: The brief record and cycle wall clock (the `cycle` value and `verification-brief` record in `brief.ts` and `records.ts`, the pure `verificationCycles` fold in `integration-state.ts`, the proof-section `Cycles` lines and pending-cycle warning in `report.ts`, `walkthrough.ts` and `status.ts`, and the diagnostics `verification` stage with its intervals and aggregate line) add 362 net lines over 64362, reaching 64724; code-review fixes (the `opensRecheck` pending rule and the recorded-cycle `verification` aggregate) add 7, reaching 64731. Budget 64740 keeps 9 lines of headroom.
  // NOTE: Parallel verifier lanes (the pure `verifier-lanes.ts` module with parsing, waves, shared-resource refusal and lane focus, and the lane render, slash-normalised slots and brief record in `brief.ts`) add 366 net lines over 64731, reaching 65097. Budget 65106 keeps 9 lines of headroom.
  // NOTE: The OpenCode tool-count layouts (the greatest count of the readable `part` and `session_part` tables, unavailable when a table cannot be read), the launch callback and saved `openLaunch` state, the recovered launch row and the counted-once session-fold rule add 202 net lines over the 65093 measured at HEAD, reaching 65295. Budget 65311 keeps 16 lines of headroom.
  // NOTE: Merge-back delivery (the caller sync in `caller-sync.ts`, the derived sync, landing and review-debt folds in `integration-state.ts` and `git.ts`, the repository delivery lock, the single `worktree deliver` action with its refusals, records, status reasons and hints, and the removal of the two-phase and record-only paths) adds 637 net lines over 65106, reaching 65743. Budget 65759 keeps 16 lines of headroom.
  // NOTE: Both changes above merged measure 65945 (65743 + 202). Budget 65961 keeps 16 lines of headroom.
  // NOTE: The count-value type, builder and formatter, the host and subagent gap predicates, per-launch reviewer units, response-table count values and the `n/a` and `none` markers add 147 net lines over 65945, reaching 66092. Budget 66108 keeps 16 lines of headroom.
  // NOTE: The capture span (the `captureSpan` fact, its fold in `sessionFacts`, its allow-list entry and the Summary span text) and the coverage gap reasons add 76 net lines over 66092, reaching 66168. The lint-clean fixes (the `costPerAcceptedOf` helper that brings the yield-row callback under the complexity limit, the `countText` if-chain, the nested-ternary split and blank lines) add 26 more, reaching 66194. Budget 66210 keeps 16 lines of headroom.
  // NOTE: The legend and labels (one Summary Top findings bullet without evidence, the marker line, the `Terms:` block, the Cache-read share column with the shared `cacheReporting` helper, renamed labels, and the Phases attribution line) add 54 net lines over 66194, reaching 66241 (the tree measured 66241 at HEAD; the earlier 66248 was stale). Budget 66264 keeps 23 lines of headroom.
  // NOTE: The `brief orchestrator` action (the template-filled handler, the optional list value in `validateValues`, and the action entry and host gate) adds 61 net lines over the 66241 measured at HEAD, reaching 66302. Budget 66318 keeps 16 lines of headroom.
  // NOTE: Launch records and host dispatch roles (the `dispatch-role.ts` digest and match, the capture launch records and their allow-list, the OpenCode first-user-text read, the agent role folds, `agentsDropped`, and the per-model `models` counters) add 407 net lines over 66302, reaching 66709. Budget 66725 keeps 16 lines of headroom.
  // NOTE: The agent identity and Dispatch role column, the no-label count and per-agent cost (`agentRowsOf`, `agentCostOf`, `noLabelCountOf`), and the list caps (`LIST_CAPS`, `capList`, the `+N omitted at the list cap` markers and the `model` return) add 272 net lines over 66709, reaching 66981. Budget 66997 keeps 16 lines of headroom.
  // NOTE: The diagnostics finding sources (the cited agent, review and attempt rows with their `omitted` counts, `sourcesTextOf` and `printedSourcesOf`), the turn-count findings (`h11AgentChurn`, the lower-bound `turnsText`, the rule 29 texts; removed later, see the diagnostics findings note below), the stage-cost lookup and the appendix `Attempt id` column add 304 net lines over 66981, reaching 67285. Budget 67301 keeps 16 lines of headroom.
  // NOTE: The diagnostics JSON (`diagnostics-json.ts`, the model types and the `summary` and `reviewHealth` values built beside each Summary and Review health cell, the appendix `invocations` rows and the shared phase and model cell helpers) and the three-step JSON write (`writeDiagnosticsPair`, `writePrivate`, `joinWarnings`) add 594 net lines over 67301, reaching 67895. The agent response rows (`agentResponseValuesOf` and `agents.responseRows`, the JSON twin of the by-agent table) add 42 net lines, reaching 67937. Budget 67953 keeps 16 lines of headroom.
  // NOTE: I03 final (T6, integrated tree): measured steps are HEAD 66241, T1 66299, T2 66709, the late T1 fix 66710, T3 66981, T4 67285 and T5 67937. T6 changes no driver line, so the budget stays 67953 with 16 lines of headroom. The `brief orchestrator` figure (66302) and the T5 base (67301) in the notes above are stale; the measured steps govern.
  // NOTE: I03 integration repair: the T1 to T5 counts above predate the formatter and the linter. `npm run format` and the lint repair (typed narrowing of the response lists, split nested ternaries, extracted `yieldModelOf` and `hostStageOf` helpers) add 94 net lines with no behaviour change, reaching 68031. Budget 68047 keeps 16 lines of headroom.
  // NOTE: I03 code review (R1-F006, R2-F001): REQ-8 acceptance 2 needs a JSON field for each number of the six sections. The Share field of role and stage rows, the role Coverage counts, the Summary capture span, and the yield cost per accepted and prior-launch count add 61 net lines over 68031, reaching 68092. Budget 68108 keeps 16 lines of headroom.
  // NOTE: I01 landed checkpoint (DEC-14): measured steps over 68094 (HEAD 07909ac8) are T6 -11 (Slice 1 consolidations), T1 +25 (quality-bar tags and consumer registry), T2 +38 (explorer render selector), T5 0, T3 +13 (static-first order and generated denylist) and T4 +50 (stable-path spill), reaching 68209; T7 changes no driver line. That is above the 68181 projection (the remaining expected deltas of -88 re-project I05 to 68121). Escalation `loc-checkpoint:I01` (ledger seq 110) carries 27 lines past the projection to later increments, so the REQ-10 exit below 68094 at I05 stays binding. Budget 68225 keeps 16 lines of headroom.
  // NOTE: Verifier lanes follow write-concurrency (the `resolveWriteConcurrency` resolver and its default in `lib/config.ts`, the `laneWaves` limit, the `planLanes` limit-1 single brief with its warning, and the `doctor run` default) add 46 net lines over 68209, reaching 68255. The resolver reuses `loadConfig` for the parsed config and keeps only its candidate-absence pass, outside the parse guard, so a `read` fault still throws. Budget 68271 keeps 16 lines of headroom.
  // NOTE: I02 landed checkpoint (DEC-16): measured steps over the 68249 base (58b46955) are T1 +79 (shared builder extraction in `fix-review-lite.ts`, new behaviour), T2 +115 (Round-2+ lean packet and `InterRound.packet`, with `interRoundDiff` returning `{text, patch?}`, new behaviour), T3 -70 (fanout settle consolidation and the `voice.ts` `failed` helper, reclaim), T4 0 (prose) and T5 0 (tests), reaching 68373. The REQ-10 exit is 68094 plus the itemized adds (I01 T1 +25, T2 +38, T3 +13, T4 +50; verifier lanes +46, user-approved under DEC-16; I02 T1 +79, T2 +115) = 68460, so the landed tree stays 87 lines under it. This supersedes the I01 NOTE clause that the REQ-10 exit stays below 68094. Budget 68380 keeps 7 lines of headroom.
  // NOTE: Retro rejection reasons (the `rejectedBy` gate counts and the Summary reason list) and the shared `REFUSED_REQUESTS` set, which replaces the capture and sanitizer class lists, add 72 net lines over 68249, reaching 68321. Budget 68343 keeps 22 lines of headroom.
  // NOTE: Merge of 0dfcf5e5 (retro rejection reasons +72) with I02 (+124) over the 68249 base reaches 68445. The REQ-10 exit is 68460 plus the retro +72, an itemized add under DEC-16 (parent ruling seq 185), = 68532. Budget 68461 keeps 16 lines of headroom.
  // NOTE: I03 landed checkpoint (DEC-16): measured steps over the 68445 base (b1e5fac8) are T1 +189 (dead-CLI store, policy, types and reprobe: the round-level breaker, new behaviour under AD-5), T2 +89 (review voice wiring, verdicts and open check, new behaviour), T3 0 (verifier report path, template and docs only) and T4 -35 (Slice 2 reclaim), reaching 68688. The REQ-10 exit is 68532 plus the itemized adds (T1 +189, T2 +89) = 68810, so the landed tree stays 122 lines under it. Budget 68704 keeps 16 lines of headroom.
  // NOTE: I04 landed checkpoint (DEC-16): measured steps over the 68688 base (62a7fb9d) are T1 +62 (single config load, shared skill-file walker and persisted build cache), T2 +19 (launch-phase idle CLI wave), T3 +240 (`Parallel:` field, shared criterion body and bounded wave runner), T4 +299 (`check run --affected`, test-cleanup classifier and cleanup checkout warnings), T5 +170 (owed `not proved` rows with lanes) and T7 +27 (actionable refusals), all new behaviour (+817), and T8 -34 (Slice 3 reclaim), reaching 69471. The REQ-10 exit is 68810 plus the itemized I04 adds (+817) = 69627, so the landed tree stays 156 lines under it. The plan projected +734 (exit 69544); the reviewed overage over that projection is T1 +7, T3 +12, T4 +53 and T5 +11, each attributed to listed behaviour, and the tree also stays under 69544. Budget 69487 keeps 16 lines of headroom.
  // NOTE: I05 landed checkpoint (DEC-16): measured steps over the 69471 base (df19113a) are T1 -13 (retired CLI rows, contracts, heuristics rows and step help of the submit and integrate actions, reclaim) and +8 (per-tool action list on an unknown action, new behaviour), T2 0 (tests only), T3 +6 (`caller-moved` switch guidance), +11 (ceiling options single-sourced in `records.ts` for `findings.ts`, `review-identity.ts` and `review-round.ts`), +10 (wave rerun members in the `check run` summary and value) and +29 (Grades line and claim table in `<details>` with the open rule), all new behaviour, and T4 0 (docs and gates), net +51, reaching 69522. The REQ-10 exit is 68094 plus the itemized adds: 69627 after I01 to I04, plus the I05 new-behaviour adds (+64) = 69691, so the landed tree stays 169 lines under it. The plan projected +34 (69505); the measured difference from that projection is the action list -1, the switch guidance +2, the ceiling options +8 and the Grades block +8 (+17), each attributed to listed behaviour. Budget 69538 keeps 16 lines of headroom.
  // NOTE: Diagnostics findings (T1 to T5) measure 69465 against the 69522 of the I05 checkpoint, net -57. T1 removes the turn-count findings (`h11AgentChurn`, its texts, the H11-only finding fields) and nets a fall even after the refusal `message` capture, its word allowlist and the H8 message evidence; T2 (timeout in the dead-CLI record and the loop-top settle) and T3 (refusal texts, empty-segment drop, `native-pending` reply path) add new behaviour inside that net; T4 and T5 add no driver line (the triage script lives outside `skills/dispatch/scripts`). Budget 69481 keeps 16 lines of headroom.
  // NOTE: Layered base orchestrator (I01): the tree measures 69460 at 3b31002c (the 69465 above is 5 lines stale). New behaviour adds 321 net lines, reaching 69781: the session doctor +141 (`readLedgerLevel` and `readIntegrity` fault guards, ranked reasons, `ledger`, `writersByLevel` and `readDelegates` in `doctor.ts` +113; the `fault` variant and exhaustive `integrityDiagnostic` in `integrity.ts` +20; the `doctor run` fold guard in `cli.ts` +8), session init and host instructions +71 (the embedded doctor, fallback and composed `instructions` in `dispatch.ts` +36, `hostInstructions` and `AGY_SELF_NOTE` in `platform.ts` +31, the `agy` self note on utility briefs in `brief.ts` +4), and `delegate run` +109 (`delegate.ts` 303 lines replace the deleted 198-line `ask.ts` of the retired verb, +105, with the override, single-provider and level-gate guards and the state key; the `--model`/`--effort` flags in `cli.ts` +2; the forwarded overrides in `fanout.ts` +2). Budget 69797 keeps 16 lines of headroom.
  // NOTE: Refusal skeletons (new behaviour): the tree measures 69781 at ad38e723 and T1 adds 74 net lines, reaching 69855: `ToolError.skeleton`, the `refuse` skeleton parameter, `skeletonSummary` and the `JsonObject` import in `output.ts` +30, the catch wiring in `cli.ts` +16, the ceiling escalation skeleton in `review-round.ts` +11, the `inStep` skeleton pass-through in `review.ts` +1, and the sync-review note skeleton with its key counter in `deliver.ts` +16. Budget 69871 keeps 16 lines of headroom.
  // NOTE: Deputy autonomy (new behaviour, REQ-3, REQ-4, REQ-6): the tree measures 69811 at e0cbf9f6 and the change adds 380 net lines, reaching 70191: the edit chain head derivation, `before` mismatch refusal and approval-edit stamping in `ledger.ts` +172 with `confirmations.ts` +20 and `deliver.ts` +15 (REQ-3), the deviation and inspection ruling subjects in `records.ts` +35 and the inspection tree stamping and subject refusal in `ledger.ts` (REQ-4), the `inspect` evidence class and `skipsToolEvidence` in `domain/plan-parse.ts` +12, `domain/types.ts` +4 and `evidence.ts` +62 (REQ-4), the `inspected` criterion state, `re-inspect` pending route and counts in `status.ts` +38, `walkthrough.ts` +21 and `check.ts` +1 (REQ-4), and the pending MUST rejection warnings on approval append and in `status show` (REQ-6). Budget 70207 keeps 16 lines of headroom.
  // NOTE: Role-tagged delegation (new behaviour): the tree measures 69867 before this change (69882 at 6f2c8bf8) and the change adds 146 net lines, reaching 70013: `delegation.ts` +154 and `template-blocks.ts` +45 (the moved `fillSlots` and `resolveHostUtility`), `osPlatformOf` and the `osPlatform` dep +6, minus 58 net lines in `brief.ts` (the host pointer, explorer text and nested launch helpers go) and 1 in `fix-review-lite.ts`. The budget falls from 70207 to the measured value.
  // NOTE: Host brief (new behaviour): the tree measures 70013 before this change and the change nets -8 lines, reaching 70005: `renderHostBrief` and `writeHostBrief` in `dispatch.ts` replace the `instructions` composition (+45), and `hostInstructions`, `joinFiles` and the `doctor run` `instructions` field go (-53). The budget falls to the measured value.
  // NOTE: Terminal resume status, derived verification outcome and claim-row gap collection (new behaviour): the tree measures 69996 before this change and the change nets +108 lines, reaching 70104: the `complete` resume status after `report complete` +41, the derived `outcome` and ledger refusal next actions +66, the explicit `outcome` comparison on a keyed retry +5, minus 4 from the settled H2 re-raise filter and the H8 refusal-class grouping in the diagnostics heuristics. Owned files were searched for dead or duplicated lines; the offsets are included in those nets.
  // NOTE: Gates and correctness (I01, new behaviour): the tree measures 70094 at 73cabf6f and the integrated tasks add 944 net lines, reaching 71038: T1 +426 (fail-closed design lint: structural defects as `defect`, the spec and design traceability, governing and scoped-requirement checks bound to the ledger fold in `lint.ts` +272 and `domain/design.ts` +129, brace-aware graph Paths), T5 +18 (atomic session manifest write, the unchanged-host skip in `recordHost` and `sessionIdSource` with its warning), T3 +178 (the `verification-recheck` and `helper-cleanup` phases, `isRecheckClosed`, `expectedHead` and the lane layout state in `integration-state.ts`, the evidence-backed `tested` grade and `verification:` ruling keys in `records.ts` and `ledger.ts`), T2 -42 (the `recurrence:` escalation and its delivery gate go, -133 in `findings.ts` and `review-identity.ts`; the lint gate before `review run` and the bookkeeping fixes add 91), T4 +179 (the pre-delivery late-fix and focus gates in `deliver.ts` with the required-path late-fix rule in `evidence.ts`, and the re-check routing and rendering in `status.ts`, `report.ts` and `walkthrough.ts`), T6 +185 (`worktree commit --helper-cleanup`, the `-z` and CRLF-safe Git parsing and the header clip in `integrate.ts` +91, the session-relative evidence path and per-lane verifier reports in `brief.ts`, and `readHostConfig` with the `config-invalid` refusal in `template-blocks.ts` +54) and T7 0 (docs only). Budget 71054 keeps 16 lines of headroom. T6 copies the candidate-seen config read of `readDiagnosticsConfig` (`diagnostics-capture.ts`) into `template-blocks.ts`; a later change can share it.
  // NOTE: I02 cold start (new behaviour): the tree measures 71117 against the 71048 of the I01 landed checkpoint and the change adds 69 net lines, reaching 71117: T1 +18 (`renderHostRules` and the `hostRules` reply field with the host.md copy in `dispatch.ts` +9, the agent-appended phase filter of the call table in `contracts.ts` +9), T2 +51 (the writer plan slice `writerPlanContext` in `plan-parse.ts` +33, the verifier `testEdits` flag with its validation, slot ceiling, selector blocks and the `verifier` dispatch-rules role in `brief.ts` +38 and `dispatch-rules.ts` 0, the read-only quality slice in `prompt.ts` +10, less 30 in `verifier-lanes.ts` where the focus phrase parsing goes) and T6 0 net (the diagnostics gate for `hostRules` and host.md adds 4 lines, 2 in `dispatch.ts` and 2 in `brief.ts`, inside the T1 and T2 figures; T6 also removes the T1 hand-off lines in `deliver.ts`, `report.ts` and `dispatch-rules.ts`, so no hand-off delta remains). Owned files were searched for duplicated or dead lines first; none remain. Budget 71133 keeps 16 lines of headroom.
  // NOTE: REQ-14 Windows contention and Git fault attribution (new behaviour): the tree measures 71117 at the I02 cold start checkpoint above and the change adds 143 net lines, reaching 71260: T7 +75 (the transient EPERM, EACCES and EBUSY wait and retry in the ledger lock `read` and `create` in `lock.ts` +43, the guarded fallback read and prior-generation keep in `reprobeQuota` in `lib/quota-store.ts` +32) and T8 +68 (`gitFault`, its subcommand, cwd and exit or signal text and the idempotent read retry in `git.ts` +76, the child `signal` capture in `cli.ts` +5, less 10 in `caller-sync.ts` and 3 in `deliver.ts` where the inline fault texts give way to `gitFault`); T9 adds no driver line (`scripts/test-reporter.ts` lives outside `skills/dispatch/scripts`). Budget 71276 keeps 16 lines of headroom.
  // NOTE: I03 review settlement, task setup and landing (new behaviour): the tree measures 71260 at 3a667285 and the integrated tasks add 532 net lines, reaching 71792: T1 +134 (the same-call settlement of ready native replies in `fanout/wave.ts` +46, the review hint rows in `hints.ts` +59, `findingsCount`, `stepBackDue` and the `turnTarget` bound in `review-round.ts` +29), T2 +60 (cross-reviewer merge and `alternateTags` in `domain/report.ts` +56 and `domain/types.ts` +4), T3 +314 (`worktree create --brief` in `writers.ts` +78 and `brief.ts` +41 with its flags and host gate in `cli.ts` +9 and `contracts.ts` +1, multi-task `worktree land` with `--no-check`, `--reuse` and owner naming in `land.ts` +184, `launchRedGaps` and `redGaps` in `red.ts` +54, less 53 in `review-round.ts`, which now calls `launchRedGaps`), T4 +73 (the per-wave atomic evidence append, `checkRunResult` and the unchanged `--affected` skip in `check.ts`), T5 -96 (the zero-count `worktree commit --test-cleanup` record in `integrate.ts` +10 net, less 50 in `ledger.ts`, 12 in `integration-state.ts` and 44 in `review-round.ts` where the split zero checkpoint path and its `test-cleanup.json` branch go) and T6 +48 (`gitFault` attribution and idempotent read retry in `git.ts` +43, quota reprobe warning in `lib/quota-store.ts` +5 and `dispatch.ts` +2, less 2 in `lock.ts`), less 1 net line in the integration repair of `git.ts`. Owned files were searched for duplicated or dead lines: no new symbol is unused, `launchRedGaps` already serves `land.ts` and `review-round.ts`, and the near-duplicate `automatedCriteria` in `land.ts` differs from `check run`'s predicate by its removal and ledger inputs, so it stays separate. Budget 71808 keeps 16 lines of headroom.
  // NOTE: I04 design-session factory (new behaviour): the tree measures 71801 at 20ff1aba and the integrated tasks add 2057 net lines, reaching 73858 (per-task nets from each task's commit, driver files only): T1 +102 (the `approval` `allIncrements` flag and the phased `increment` record in `records.ts` +33, the pure record stamping and approval checks in `ledger.ts` +68, `contracts.ts` +1), T2 -161 (the `## Execution Status` parsing, section order and `execution-status` lint checks in `domain/design.ts` -107, `plan-graph.ts` -21, `types.ts` -17, `citations.ts` -10 and the `Approved revision` fallback branch; reclaim), T3 +877 (`session-commands.ts` +460 with `session seed-increment` and `session list`, the design-session resume branch and increment compatibility in `status.ts` +283, `dispatch.ts` +84, the manifest `objective` and `increment` fields in `lib/session.ts` +24, `lib/cli.ts` +21, `contracts.ts` +5), T4 +310 (`controller-capture.ts` +269 for `session controller-capture`, `dispatch.ts` +26, `lib/cli.ts` +11, `contracts.ts` +4), T5 +173 (the increment-derived `brief orchestrator` values and refusals in `brief.ts` +171, `cli.ts` +2), T6 +232 (verifier input defaults, the `--init-assignment` scaffold, validate-before-write and the explorer direct flags in `brief.ts` +224, `input.ts` +4, `cli.ts` +4), T7 +421 (read-only claims lint and the `lint run --fix` plan normalizations in `lint.ts` +306 and `cli.ts` +115), T8 +86 (the step hints in `hints.ts` +83, `dispatch.ts` +3), T9 +2 (`platform-registry.ts` +39 and the shared host config reader in `config.ts` +29 replace the copies in `roster.ts` -21, `diagnostics-capture.ts` -22 and `template-blocks.ts` -25; `platform.ts` +2) and T10 +15 (`fanout/wave.ts` +16 for the same-call settlement replay flag, `diagnostics-types.ts` -1). T12 adds no driver line (`COMPONENTS` gains three names inside existing lines). Budget 73874 keeps 16 lines of headroom.
  // NOTE: I04 code review round 1 (new behaviour): the tree measures 73858 after T12 and the accepted fixes add 52 net lines, reaching 73910: the required `increment:<id>:<phase>:<attempt>` key for non-tool `increment` appends in `records.ts` +15, the Parallel-safety text normalizer (backtick masking, id case and range words) and the no-id `open` rule in `status.ts` +17, and missing-evidence naming for gapped claim rows in `lint.ts` +20. Budget 73926 keeps 16 lines of headroom.
  // NOTE: Canonical document UX (new behaviour): the tree measures 73923 before this change and it adds 121 net lines, reaching 74044: T1 +120 (`lintMermaidSummaries` and its `LINT_SEVERITIES` code in `domain/document-lint.ts` +80, the label-aware Overlap, Constraints and Seams reads in `domain/plan-parse.ts` +13, the `behaviour` bullets of the design binding in `domain/plan-graph.ts` +10 and `lint.ts` +5, the `diagram-missing-summary` code in `domain/spec.ts` +6 and `domain/design.ts` +4, and the behaviour line of `designContextSection` in `prompts.ts` +2), T2 -2 (the `Delivery` line, the `Run metadata` fold and the Review Focus reorder in `walkthrough.ts`, net of the shared `fold` helper), and T4 +3 (the `Behaviour` fact of `brief orchestrator --increment` in `brief.ts`, which replaces the dropped `Outcome` and `Observable behavior` fields). Budget 74060 keeps 16 lines of headroom.
  // NOTE: Diagnostics triage fixes (new behaviour, measured steps over the 74044 base at 90647592, reaching 74517; each line is one task):
  // NOTE: T2 -2 (`incrementRequirements` unions the Approach and `Scope` REQs, so the empty-set fallback guard in `domain/design.ts` goes; reclaim).
  // NOTE: T6 +40 (the leading dotted `data.<field>` refusal token in `diagnostics-gates.ts` +2, the H4 zero-cost platform skip in `diagnostics-heuristics.ts` +15 and the platform cost it reads in `diagnostics-render.ts` +23).
  // NOTE: T4 +20 (`review-checkout.ts` excludes every session under the session root: the real-path `sessionPrefix` and the prefix filter on both diff sides).
  // NOTE: T1 +116 (the verified REQ scope: `verifiedReqScope`, `gradesScope`, `openInScope` and the scoped outcome and gaps in `ledger.ts` +97, and the shared `resolveIncrement` in `lint.ts` +19).
  // NOTE: T5 +7 (the allowed `fix` values in the `review run` hint in `hints.ts` +2 and the `findings.md` rule line in `review-findings.ts` +5).
  // NOTE: T3 +69 (the carried-ID verifier scaffold, the numeric `cycle` and the scoped assignment warnings in `brief.ts` +66, and the relaunch refusal text in `writers.ts` +3).
  // NOTE: T7 +165 (`owedLiteRound` with its brief and input checks in `fix-review-lite.ts` +74, `withOwedLite` in `review.ts` +56, the owed-round routes in `status.ts` +23 and the owed-round hint in `hints.ts` +12).
  // NOTE: T10 +58 (the `--model` and `--effort` grants mapped onto the staffed slots with their warnings in `review-round.ts` +43, the override read and platform pin in `review.ts` +11 and `delegate.ts` +4).
  // NOTE: Code review fixes +40 (new behaviour, reaching 74557): R1-F001 +10 (the owed-round clause on findings and step-back hints in `hints.ts`) and R2-F001 +30 (the clause's byte reservation, review-name clip and newline strip in `hints.ts`, so `round <n>` survives the hint bound).
  // NOTE: Flexible finding refutation (new behaviour, measured steps over the 74557 base, reaching 74601): T1 -9 (single-dimension `impact`/`trigger` folding in `domain/severity.ts`, with the pair loop, `critical` lock and rationale regex removed from `records.ts` and `ledger.ts`; reclaim), T2 +8 (stored `impact`/`trigger` passed to `effectiveSeverity` in `review-findings.ts`, `fix-review-lite.ts` and `review-identity.ts`, plus the refutation clause in the `findings.md` header), T3 +45 (`refutedRating` and `RejectionRequest.rating` in `confirmations.ts` +20, the original and host rating lines in `prompts.ts` +9, the settled `rating` in `review-round.ts` +10 and `domain/prompt.ts` +5, and the `trigger`-only snapshot in `review-state.ts` +1).
  // NOTE: Budget 74617 is the measured 74601 plus the 16 lines of headroom that every driver NOTE keeps.
  const driverLocBudget = 74_617;
  assert.ok(
    lines <= driverLocBudget,
    `driver TS LOC ${lines} exceeds ${driverLocBudget} budget. Cut or consolidate first without squashing or stripping comments; a genuine new behaviour or rule may raise the budget with the reason recorded beside it and reported in the handoff; duplicates never justify a raise.`
  );
  // NOTE: I04 raises 14 -> 15 for the `increment` kind: the phased record of each increment session in the design ledger (seeded, launched, completed, blocked) that `status show --resume` and `brief orchestrator --increment` fold.
  assert.ok(
    KINDS.length <= 15,
    `ledger kinds ${KINDS.length} exceeds 15 budget. Cut or consolidate first without squashing or stripping comments; a genuine new behaviour or rule may raise the budget with the reason recorded beside it and reported in the handoff; duplicates never justify a raise.`
  );
  const bytes = fs.statSync(path.join(root, "skills/dispatch/SKILL.md")).size;
  // NOTE: Deputy role (REQ-1, REQ-2, REQ-4): `SKILL.md` measures 10196 B. The always-loaded role passage states the deputy role with the orchestrator-decision classes moved in from `decision-frame.md`, the ruling reports, the REQ deviation rule and the `inspect` exclusion; every branch needs these rules. Measured + 200 B rounds up to 10400.
  // NOTE: Routing/tier refactor: `SKILL.md` measures 9481 B (down 751 B from the 10232 B pre-refactor baseline) after separating capability tiers from roles, merging the offload guard into `## Routing`, and unifying continuation. Measured + 200 B rounds up to 9700.
  assert.ok(
    bytes < 10_232,
    `SKILL.md bytes ${bytes} must stay strictly below the 10232 B pre-refactor baseline.`
  );
  // NOTE: Host brief: `SKILL.md` measures 7197 B (down 2215 B from 9412 B) after the launch, continuation, reply and write-boundary rules moved to `delegation.md` and the role table lost its launch and write-boundary columns. The budget falls to the measured value.
  assert.ok(
    bytes <= 7197,
    `SKILL.md bytes ${bytes} exceeds 7197 budget. Move branch-specific detail to references first; a genuine rule that every branch needs may raise the budget with the reason recorded beside it and reported in the handoff, per AGENTS.md Documentation Standards; duplicates never justify a raise.`
  );
  const hostRulesBytes = dispatchRulesBytes("host");
  // NOTE: `hostRules` (printed by `session init` and `session reactivate`, copied to host.md) is the host-role dispatch-rules render, so every run reads it at cold start. It measures 4858 B at its largest (every host on win32, diagnostics off, links stripped of the skill root); the budget adds 142 B, inside the 256 B allowance, for host-file growth. Diagnostics-on text (+1879 B) loads only when enabled.
  assert.ok(
    hostRulesBytes <= 5000,
    `hostRules ${hostRulesBytes} bytes exceed the 5000 budget. Move rules that only some hosts or branches need to the host files or references first; duplicates never justify a raise.`
  );
});

const readModule = (file: string) =>
  fs.readFileSync(
    path.join(root, "skills/dispatch/scripts/toolkit", file),
    "utf-8"
  );

const lineCount = (source: string) =>
  source.split("\n").length - Number(source.endsWith("\n"));

test("toolkit split modules own declarations behind bounded entry files", () => {
  const declaration =
    /^(?:export\s+)?(?:async\s+)?(?:function|const|let|var|type|interface|class|enum)\s+\w+/mu;

  for (const file of [
    "domain/diagnostics-types.ts",
    "domain/diagnostics-gates.ts",
    "domain/diagnostics-heuristics.ts",
    "domain/diagnostics-render.ts",
    "domain/plan-lint.ts",
    "domain/plan-parse.ts",
    "domain/plan-graph.ts",
    "review-capture.ts",
    "review-notices.ts",
  ]) {
    assert.match(
      readModule(file),
      declaration,
      `${file} owns an implementation or declaration`
    );
  }

  // These entry files expose named re-exports from their siblings.
  const reExports =
    /^\s*(?:export\s+(?:type\s+)?\{[^{}]+\}\s+from\s+['"]\.\/[^/'"]+\.ts['"];\s*)+$/u;

  for (const file of ["domain/plan.ts", "domain/diagnostics.ts"]) {
    const source = readModule(file);
    assert.ok(lineCount(source) <= 60, `${file} exceeds 60 lines`);
    assert.match(
      source.replaceAll(/^\s*\/\/[^\r\n]*/gmu, ""),
      reExports,
      `${file} contains only sibling re-exports`
    );
  }

  const review = readModule("review.ts");
  // NOTE: The ordered lifecycle includes argument capture and optional recovery observation at fan-out.
  // Oxfmt added 577 lines to the baseline. Keep the original 17 lines of headroom.
  // The lint style migration added 114 lines. Keep the same headroom.
  assert.ok(lineCount(review) <= 1295, "review.ts exceeds 1295 lines");

  const reviewOwners = {
    "review-capture.ts": ["writeSpecSnapshot", "writeReviewerInput"],
    "review-notices.ts": [
      "blockedEntries",
      "blockersFor",
      "blockedNotice",
      "hotUnitsNotice",
    ],
    "review-checkout.ts": [
      "comparedDirs",
      "baselineFileFor",
      "writeCheckoutReport",
      "writeBaselineIfMissing",
      "compareForRound",
    ],
    "review-round.ts": ["runReviewRound"],
  };

  for (const [file, names] of Object.entries(reviewOwners)) {
    const owner = readModule(file);

    for (const name of names) {
      const declares = new RegExp(
        `^[ \\t]*(?:export\\s+)?(?:async\\s+)?(?:function|const|let|var)\\s+${name}\\b`,
        "mu"
      );

      assert.match(owner, declares, `${file} declares ${name}`);
      assert.doesNotMatch(
        review,
        declares,
        `review.ts delegates ${name} to ${file}`
      );
    }
  }
});

// NOTE: Step-read maximum measures 34361 B (implement `help worktree deliver` row), up 990 B from 33371 B: `SKILL.md` +421 B (REQ-1, REQ-2, REQ-4: deputy role, ruling reports, REQ deviations, `inspect` exclusion), `verbs/implement.md` +468 B (REQ-4: the `inspect` ruling clause in step 10 and the `inspection-pending` route) and the `worktree deliver` toolkit section +101 B (REQ-3, REQ-4). Measured + 200 B rounded up to the next 100 B is 34,600.
// NOTE: Routing/tier refactor lowers the step-read maximum to 33496 B (implement `help worktree deliver` row), down 865 B from 34361 B. Measured + 200 B rounded up to the next 100 B is 33,700.
const STEP_BUDGET = 33_700;

// NOTE: The largest plan step read measures 28630 B (review rules row), up from 28209 B: `SKILL.md` +421 B (REQ-1, REQ-2, REQ-4) and the plan template `Evidence: inspect` class and non-gate trigger guidance (REQ-4, REQ-5). Measured + 200 B rounded up to the next 100 B is 28,800.
// NOTE: Routing/tier refactor lowers the largest plan step read to 27879 B (review rules row), down 751 B from 28630 B. Measured + 200 B rounded up to the next 100 B is 28,100.
const PLAN_AUTHORING_BUDGET = 28_100;

const GUIDES = ["design", "plan", "implement", "review", "verify"] as const;

const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");

// Byte size of a whole reference file, or of the section under an anchor heading.
const sectionBytes = (file: string, anchor: string | null) => {
  const text = fs.readFileSync(
    path.join(root, "skills/dispatch", file),
    "utf-8"
  );

  if (anchor === undefined || anchor === null || anchor === "") {
    return Buffer.byteLength(text);
  }

  const lines = text.split("\n");

  const start = lines.findIndex((line) => {
    const match = /^(?<g1>#{2,4})\s+(?<g2>.*?)\s*$/u.exec(line);

    return match !== null && slug(defined(match[2])) === anchor;
  });

  assert.ok(start !== -1, `${file}#${anchor} resolves to a heading`);

  const level = defined(
    defined(/^(?<g1>#{2,4})/u.exec(defined(lines[start])))[1]
  ).length;

  let end = lines.length;

  for (let index = start + 1; index < lines.length; index += 1) {
    const match = /^(?<g1>#{2,4})\s+/u.exec(defined(lines[index]));

    if (match && defined(match[1]).length <= level) {
      end = index;
      break;
    }
  }

  return Buffer.byteLength(lines.slice(start, end).join("\n"));
};

// Bytes one Step reads cell loads: its linked file or section, or the toolkit section a help pointer prints.
const stepReadBytes = (cell: string, toolkitText: string) => {
  const step = stepReadTarget(cell);

  if (step.kind === "help") {
    const heading = helpHeading(toolkitText, step.heading);
    assert.ok(heading !== null, `toolkit.md has a heading "${step.heading}"`);

    return sectionBytes("references/toolkit.md", slug(heading));
  }

  const [ref, anchor] = step.target.split("#");

  const file = path.posix.normalize(
    path.posix.join("references/verbs", defined(ref))
  );

  return sectionBytes(file, anchor ?? null);
};

const readToolkit = () =>
  fs.readFileSync(
    path.join(root, "skills/dispatch/references/toolkit.md"),
    "utf-8"
  );

test("a help pointer counts its toolkit section", () => {
  const toolkitText = readToolkit();

  assert.equal(
    stepReadBytes("`help ledger append`", toolkitText),
    stepReadBytes("[x](../toolkit.md#ledger-append)", toolkitText)
  );
  assert.throws(() => stepReadBytes("`help no such heading`", toolkitText));
});

test("verb steps stay within the per-step byte budgets, counting help pointers by their toolkit section", () => {
  const toolkitText = readToolkit();

  const skillBytes = fs.statSync(
    path.join(root, "skills/dispatch/SKILL.md")
  ).size;

  for (const guide of GUIDES) {
    const rel = `references/verbs/${guide}.md`;

    const text = fs.readFileSync(
      path.join(root, "skills/dispatch", rel),
      "utf-8"
    );

    const stepTable = text.split(/^## Step reads\s*$/mu)[1]?.split(/^## /mu)[0];
    assert.ok(
      stepTable !== undefined && stepTable !== null && stepTable !== "",
      `${rel} states its step table`
    );

    const rows = stepTable
      .split("\n")
      .filter(
        (line) =>
          line.startsWith("| ") &&
          !line.startsWith("| Step") &&
          !line.startsWith("| ---")
      );

    assert.ok(rows.length > 0, `${rel} has step rows`);

    const guideBytes = fs.statSync(
      path.join(root, "skills/dispatch", rel)
    ).size;

    for (const row of rows) {
      const cells = row
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean);

      const step = stepReadTarget(defined(cells[1]));

      // `help <heading>` prints a toolkit section; a row never sends the reader into toolkit.md.
      assert.ok(
        step.kind === "help" ||
          !/(?:^|\/)toolkit\.md(?:#|$)/u.test(step.target),
        `${guide} step read targets toolkit.md: ${row.trim()}`
      );

      const total =
        stepReadBytes(defined(cells[1]), toolkitText) + skillBytes + guideBytes;

      assert.ok(
        total <= STEP_BUDGET,
        `${guide} step reads ${total} bytes exceed ${STEP_BUDGET}: ${row.trim()}`
      );

      if (guide === "plan") {
        assert.ok(
          total <= PLAN_AUTHORING_BUDGET,
          `plan authoring step reads ${total} bytes exceed ${PLAN_AUTHORING_BUDGET}: ${row.trim()}`
        );
      }
    }
  }
});

test("rendered packs stay within the per-actor byte budgets", () => {
  const templateBytes = (name: string) =>
    fs.statSync(path.join(skillRoot, "references/templates", name)).size;

  const bar = fs.readFileSync(
    path.join(skillRoot, "references/templates/quality-bar.md"),
    "utf-8"
  );

  const specStage = fs.readFileSync(
    path.join(skillRoot, "references/spec-stage.md"),
    "utf-8"
  );

  const qualityBytes = (consumer: QualityConsumer) =>
    Buffer.byteLength(qualityCriteria(bar, consumer, 0, specStage));

  const promptBytes = (kind: ReviewKind) =>
    Buffer.byteLength(
      reviewPrompt(kind, {
        skillRoot,
        spec: { path: "s", hash: "h" },
        artifact: "a",
        planPath: "None",
        taskSummary: "t",
        scope: "s",
        turnTarget: 1,
        round: 1,
      })
    );

  // NOTE: Pack budgets enforce totals and current component limits.
  // NOTE: The plan ceiling rose 17260 -> 17527 B for the quality-bar `Pins:` bullet (+267 B); `## plan` renders into neither the code prompt nor the writer pack.
  // NOTE: The Fix bar and New-mechanism bar lines (+341 B in the code, plan and design prompts) raise code 16067 -> 16408, plan 17527 -> 17868 and design 12745 -> 12777 (measured 16407, 17867 and 12776).
  // NOTE: Code (16067) and plan (17260) ceilings reflect quality-bar.md compression (-299 B net in shared after restoring "partial failures and updates", +12 B), naming/comments and safe-DRY rules (+1174 B in code), and Shape/Prune updates (+280 B net in testing after restoring "for coverage", +24 B).
  // NOTE: The code-only security bullet (OWASP/CWE without STRIDE) lowers code 16408 -> 16272 (measured); plan (17867) and design (12776) keep their STRIDE and OWASP/CWE bullet and their ceilings.
  // NOTE: The new-requirement reshape clause in `maintainability` and the gate 3 Oracle points raise the measured code prompt 16270 -> 16701 B (+431 B), plan 17865 -> 18296 B (+431 B) and design 12774 -> 13120 B (+346 B, no Oracle line): +346 B reshape clause and +126 B gate 3 Oracle points, less the -41 B Prune trim.
  assert.ok(
    promptBytes("code") <= 16_701,
    `code reviewer prompt exceeds 16701 budget`
  );
  assert.ok(
    promptBytes("plan") <= 18_296,
    `plan reviewer prompt exceeds 18296 budget`
  );
  // NOTE: 12734 covers the design altitude, severity, and advisory grounding-lead rules after consolidation.
  // NOTE: 12745 covers the design altitude, severity, and advisory grounding-lead rules after consolidation,
  // plus the quality-bar "requiring" restoration (+10 B over the formatter baseline).
  assert.ok(
    promptBytes("design") <= 13_120,
    `design reviewer prompt exceeds 13120 budget`
  );

  const writer = templateBytes("writer-brief.md") + qualityBytes("writer");

  // NOTE: 11622 (-135 B from 11757) reflects the writer's OWASP/CWE-only security bullet; the notes below describe the earlier measure.
  // NOTE: 11757 reflects writer-brief.md compression + post-GREEN self-clean (3048 -> 3138 B, +90 B) and quality-bar updates (-299 B net shared after "partial failures and updates" restoration, +1174 B code, +256 B net testing excluding Prune).
  // NOTE: The reshape clause and the gate 3 Oracle points raise the measured writer pack 11530 -> 12002 B (+472 B; ceiling +380 B over 11622).
  // NOTE: 11955 (-3624 B from 15579) drops the rendered delegation section: writer briefs no longer carry launch or nested-subagent rules.
  // NOTE: I02 raises 11955 -> 11965 B (+10 B net): the plan slice, no-gold-plating and format wording move the template 2999 -> 3178 B (+179 B), and the writer quality slice drops the review-time `operability` bullet, 8956 -> 8787 B (-169 B).
  assert.ok(
    writer <= 11_965,
    `writer brief pack ${writer} exceeds 11965 budget`
  );
  const explorerBrief = templateBytes("explorer-brief.md");
  // NOTE: 6047 (-1930 B from 7977) is the measured size after the explorer trim and the move of the nesting, no-launch-tool and launch rules into the delegation section.
  assert.ok(
    explorerBrief <= 6047,
    `explorer brief template ${explorerBrief} exceeds 6047 budget`
  );

  const explorer =
    explorerBrief +
    templateBytes("context-map.md") +
    qualityBytes("explorer") +
    dispatchRulesBytes("explorer");

  // NOTE: 10161 (-2477 B from the 12638 base) is the measured pack: the explorer trim and the fix bars leaving the explorer quality slice (-341 B) reached 9179 B, and the rendered explorer delegation section (1186 B at its largest host, OpenCode) replaces 192 B of template text that moved into it.
  assert.ok(
    explorer <= 10_161,
    `explorer pack ${explorer} exceeds 10161 budget`
  );
  const cleanupQuality = qualityBytes("cleanup");
  // NOTE: 5051 (-2913 B from 7964) drops the intent, maintainability, security, performance, compatibility, operability and usability families from the test-cleanup slice by explicit audience tags.
  // NOTE: 7964 (+3 B over 7961) reflects shared compression (-299 B net after "partial failures and updates" restoration) and Shape/Prune updates (+280 B net after "for coverage" restoration in Prune).
  // NOTE: The gate 3 Oracle points raise cleanup quality 5051 -> 5136 B (+85 B, net of the -41 B Prune trim) and the cleanup pack 7477 -> 7562 B (+85 B).
  assert.ok(
    cleanupQuality <= 5136,
    `test-cleanup rendered quality ${cleanupQuality} exceeds 5136 budget`
  );
  const verifierBrief = templateBytes("verifier-brief.md");
  // NOTE: 4453 (+1171 B over 3282 B) holds the five grades, the claims file, the check-evidence directory and the method rules; the 5220 quality NOTE below states the pack pin.
  // NOTE: 5072 (+619 B over 4453) holds the assignment path and its read-only write scope, the grade-under-assigned-id and `none` claim rule with the `A<cycle>.<k>` row ID, the `added` row flag, the concern definition with its `concerns` fields, the concern list in the report, the `concerns: <n>` reply count and the `concerns` claims example; cuts: the repeated host-rule discovery sentence and the "rerunning passing tests" sentence that the `tested` grade states.
  // NOTE: The lane slots (`{{cycleRel}}`, `{{idBase}}`) and the `the focus` rewrite move the template 5048 -> 5069 B (+21 B), inside the 5072 pin.
  // NOTE: The neutral `report.txt` path (+1 B) and the parenthesized issue fields (-3 B) move the template 5069 -> 5067 B (-2 B), 5 B under the 5072 pin.
  // NOTE: The `source` array in the claims example, the `source` is an array clause and the new-row `A{{cycle}}.<k>` id clause move the template 5067 -> 5144 B (+77 B); the pin resets to 5149, 5 B headroom.
  // NOTE: I02 resets 5149 -> 5268 B (+154 B over the 5114 B measure at the I01 checkpoint): the `testEdits`, `no-testEdits` and `dispatch-rules` selector blocks hold both test-scope sentences (the no-test-edits sentence states that it overrides focus text) and the shell-rules slot. The pin equals the measured template.
  assert.ok(verifierBrief <= 5268, "verifier brief exceeds 5268 bytes");
  // NOTE: 2329 (-2891 B from 5220) keeps only the host rules, precedence, report-conflicts, evidence, correctness and testing rules for the verifier; the pack pin 7398 is the 5067 B template plus that slice, with 2 B of headroom.
  // NOTE: 5220 (-373 B from 5593) drops the document layers `Altitude` bullet, which the verifier does not judge; every other consumer's quality text is byte-identical. The pack pin 10292 rises 245 B over 10047 (template +619 B, quality -373 B, 1 B of earlier headroom) because the cuts do not fund the new assignment and concern rules.
  const verifierQuality = qualityBytes("verifier");
  assert.ok(
    verifierQuality <= 2455,
    `verifier rendered quality ${verifierQuality} exceeds 2455 budget`
  );
  // NOTE: The pack pin resets 7398 -> 7478, the 5149 B template pin plus the 2329 B quality slice (measured 7473, 5 B headroom), after the `source` array and row-id clauses of the verifier brief.
  // NOTE: The gate 3 Oracle points (the only verifier-visible addition) raise verifier quality 2329 -> 2455 B (+126 B) and the measured verifier pack 7473 -> 7599 B (+126 B; ceiling 7478 -> 7599).
  // NOTE: I02 verifier quality stays 2455 B for `testEdits: true` (the full slice); `testEdits: false` renders 1360 B, so the ceiling bounds the larger render.
  // NOTE: I02 adds the verifier dispatch-rules reading (137 B at its largest, the Windows PowerShell encoding block, win32 only) and resets the pack 7599 -> 7860 B: the 5268 B template (+154 B) and the 137 B rules block over the unchanged 2455 B quality slice (measured 7860).

  const verifier =
    verifierBrief + verifierQuality + dispatchRulesBytes("verifier");

  assert.ok(verifier <= 7860, `verifier pack ${verifier} exceeds 7860 budget`);
  const cleanupBrief = templateBytes("test-cleanup-brief.md");
  // NOTE: 2426 and 10390 reflect test-cleanup-brief.md compression (2711 -> 2426 B, -285 B; net +183 B over 2243 B baseline) with cited-proof, keep-on-doubt, no-production-mutation, defect-concern, and Prune-aligned rules paired with cleanup quality (7964 B).
  assert.ok(
    cleanupBrief <= 2426,
    `test-cleanup brief template ${cleanupBrief} exceeds 2426 budget`
  );
  const cleanup = cleanupBrief + cleanupQuality;
  assert.ok(
    cleanup <= 7562,
    `test-cleanup pack ${cleanup} exceeds 7562 budget`
  );
  // NOTE: The increment orchestrator brief template needs its own budget for the child authority and reply contract.
  const incrementBrief = templateBytes("increment-orchestrator-brief.md");
  assert.ok(
    incrementBrief <= 4096,
    `increment orchestrator brief ${incrementBrief} exceeds 4096 bytes`
  );
});

type FieldValue =
  | string
  | number
  | boolean
  | FieldValue[]
  | { [field: string]: FieldValue };

interface Fields {
  [field: string]: FieldValue;
}

test("ledger authority is limited to approval, exceptions and user-selected levels", () => {
  const hash = `sha256:${"a".repeat(64)}`;
  const commit = "b".repeat(40);

  const dest = { branch: "main", path: "/repo" };

  const data = new Map<string, Fields[]>(
    Object.entries({
      bind: [{ spec: "spec.md", plan: "plan.md", design: "design.md" }],
      approval: [{ spec: hash, plan: hash, design: hash }],
      confirm: [{ spec: hash }],
      level: ["low", "medium", "high", "xhigh", "max"].map((level) => ({
        level,
      })),
      waiver: [{ criterion: "SC1", reason: "User accepted the limit" }],
      "manual-complete": [
        { criterion: "SC1", evidence: "User observed the result" },
      ],
      escalation: [
        { id: "decision", state: "open", summary: "Need an intent decision" },
      ],
      ruling: [
        {
          subject: "review:finding",
          ruling: "accepted",
          fix: "proposed",
          rationale: "Verified defect",
        },
      ],
      note: [{ text: "Resume from status" }],
      edit: [
        {
          artifact: "plan",
          before: hash,
          after: hash,
          class: "non-intent",
          affects: [],
          rationale: "Clarify command",
          diffRef: "diff.md",
        },
      ],
      evidence: [
        {
          criterion: "SC1",
          commandDigest: hash,
          tree: commit,
          clean: true,
          before: commit,
          after: commit,
          exit: 0,
          path: "result.json",
        },
      ],
      writer: [
        {
          phase: "launched",
          task: "task",
          path: "/writer",
          base: { commit, taskSection: hash, seq: 0 },
        },
        { phase: "finished", task: "task", launch: 1, candidate: commit },
        { phase: "abandoned", task: "task", launch: 1, reason: "Retry" },
      ],
      integrate: [
        {
          phase: "opened",
          path: "/integration",
          branch: "session",
          base: commit,
          dest,
        },
        {
          phase: "verification",
          cycle: 1,
          outcome: "no-op",
          head: commit,
          reason: "Nothing runnable",
          open: [],
        },
        { phase: "started", task: "task", candidate: commit },
        { phase: "conflict", task: "task", paths: ["source.ts"] },
        { phase: "done", task: "task", commit },
        {
          phase: "abandoned",
          task: "task",
          candidate: commit,
          reason: "Retry",
        },
        { phase: "fix", commit, reason: "Review repair" },
        {
          phase: "test-cleanup",
          from: commit,
          fromTree: commit,
          to: commit,
          removed: ["SC1"],
          deleted: 1,
          merged: 0,
          trees: { SC1: commit },
        },
        {
          phase: "deliver-started",
          dest,
          from: commit,
          source: commit,
        },
        {
          phase: "delivered",
          dest,
          from: commit,
          source: commit,
        },
        { phase: "closed", reason: "Session complete" },
      ],
      focus: [
        {
          bullets: [
            { text: "Review the completion gate", evidence: "src/report.ts" },
          ],
        },
      ],
      increment: [
        { phase: "seeded", increment: "I01", sessionDir: "session" },
        { phase: "launched", increment: "I01", sessionDir: "session" },
        {
          phase: "completed",
          increment: "I01",
          sessionDir: "session",
          commit,
          walkthrough: "walkthrough.md",
        },
        {
          phase: "blocked",
          increment: "I01",
          sessionDir: "session",
          reason: "Needs a decision",
        },
      ],
    })
  );

  assert.deepEqual([...data.keys()].toSorted(), [...KINDS].toSorted());

  for (const kind of KINDS) {
    for (const value of defined(data.get(kind))) {
      // eslint-disable-next-line typescript/no-base-to-string -- fixture value is a validated string at runtime.
      const tag = String(value["phase"] ?? value["level"] ?? "record");

      const record = {
        kind,
        key: kind === "increment" ? `increment:I01:${tag}:1` : `${kind}:${tag}`,
        data: value,
      };

      const userOnly =
        ["approval", "confirm", "waiver", "manual-complete"].includes(kind) ||
        // eslint-disable-next-line typescript/no-base-to-string -- fixture value is a validated string at runtime.
        (kind === "level" && ["xhigh", "max"].includes(String(value["level"])));

      const label = record.key;
      assert.doesNotThrow(
        () =>
          validateRecord({
            ...record,
            by: "user",
            quote: "I approve this action.",
          }),
        label
      );

      if (userOnly) {
        for (const by of ["orchestrator", "tool"]) {
          assert.throws(
            () =>
              validateRecord({
                ...record,
                by,
                quote: "I approve this action.",
              }),
            { reason: "user-only" },
            `${label} rejects ${by}`
          );
        }

        for (const quote of [undefined, "", "   "]) {
          assert.throws(
            () =>
              validateRecord({
                ...record,
                by: "user",
                ...(!(quote === undefined) && { quote }),
              }),
            { reason: "user-only" },
            `${label} requires a user quote`
          );
        }
      } else {
        assert.doesNotThrow(
          () => validateRecord({ ...record, by: "orchestrator" }),
          label
        );
      }
    }
  }
});

// Split dense prose first; raise this cap only with the reason beside it.
test("reference prose lines stay within the line byte cap", () => {
  const skill = path.join(root, "skills/dispatch");

  const files = [
    "SKILL.md",
    ...fs
      .readdirSync(path.join(skill, "references"), { recursive: true })
      .map(String)
      .map((file) => `references/${file.replaceAll("\\", "/")}`)
      .filter(
        (file) =>
          file.endsWith(".md") &&
          !file.startsWith("references/readme/") &&
          file !== "references/templates/quality-bar.md"
      ),
  ];

  for (const file of files) {
    let fence: string | null = null;

    for (const [index, line] of fs
      .readFileSync(path.join(skill, file), "utf-8")
      .split(/\r?\n/u)
      .entries()) {
      const marker = /^\s*(?<g1>`{3,}|~{3,})/u.exec(line)?.[1];

      if (marker !== undefined && marker !== null && marker !== "") {
        if (fence === undefined || fence === null || fence === "") {
          fence = defined(marker[0]);
        } else if (marker.startsWith(fence)) {
          fence = null;
        }

        continue;
      }

      if (
        (fence !== undefined && fence !== null && fence !== "") ||
        /^\s*\|/u.test(line)
      ) {
        continue;
      }

      const bytes = Buffer.byteLength(line);
      assert.ok(
        bytes <= 1200,
        `${file}:${index + 1} is ${bytes} bytes; split first, else raise the cap with the reason beside it`
      );
    }
  }
});
