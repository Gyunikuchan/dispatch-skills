import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONFIG_CANDIDATES,
  isRecord,
} from "../skills/dispatch/scripts/lib/config.ts";
import type { Manifest } from "../skills/dispatch/scripts/lib/session.ts";
import type {
  CliDeps,
  HandlerContext,
} from "../skills/dispatch/scripts/toolkit/cli.ts";
import { stripGeneratedMarkers } from "../skills/dispatch/scripts/toolkit/contracts.ts";
import type { GitDeps } from "../skills/dispatch/scripts/toolkit/git.ts";
import {
  BRIEF_GOLDEN_INPUTS,
  goldenDesignRecords,
  goldenIncrementFolder,
  incrementDesignSource,
} from "../tests/fixtures/brief-golden-inputs.ts";

// SECTION: Types

export type LinkClass = "unconditional" | "conditional" | "owner";

/** `when` states the condition of a conditional link; the test requires it near every prose occurrence. */
export interface LinkEntry {
  class: LinkClass;
  when?: string;
}

/** A tool call on the normal path; `kind` names the record kind of a `ledger append`. Count 0 lists a conditional anchor. */
export interface Call {
  action: string;
  kind?: string;
  count: number;
}

/** Targets are `references/...` paths relative to skills/dispatch, with an optional `#anchor`. */
export interface PathManifest {
  guide: string;
  links: Record<string, LinkEntry>;
  /** Reads the agent makes one hop behind a declared link: the linking section target, then its links that are reads. */
  oneHop?: Record<string, Record<string, LinkEntry>>;
  calls: Call[];
}

export interface Figures {
  distinct: number;
  workload: number;
  editableDistinct: number;
  editableWorkload: number;
}

export type Model = "before" | "preload" | "after";

export type Read = (rel: string) => string;

export type PathName = "design" | "plan" | "implement" | "review" | "verify";

// SECTION: Manifest (fixed normal-path model; counts are representative, not observed averages)

const unconditional: LinkEntry = { class: "unconditional" };

const conditional = (when: string) =>
  ({
    class: "conditional",
    when,
  }) satisfies LinkEntry;

const call = (action: string, count: number) =>
  ({ action, count }) satisfies Call;

const record = (kind: string, count: number) =>
  ({
    action: "ledger append",
    kind,
    count,
  }) satisfies Call;

const TOOLKIT = "references/toolkit.md";
const BAR = "references/templates/quality-bar.md";
const LIFECYCLE = "references/spec-stage.md#artifact-lifecycle";

// NOTE: Design and plan always reach the approval gate, the review and the revision step that the lifecycle section links, so each hop is unconditional.
const LIFECYCLE_HOPS = {
  [LIFECYCLE]: {
    "references/decision-frame.md": unconditional,
    "references/verbs/review.md": unconditional,
    "references/spec-stage.md#revision-protocol": unconditional,
  },
} satisfies PathManifest["oneHop"];

export const MANIFEST: Record<PathName, PathManifest> = {
  design: {
    guide: "references/verbs/design.md",
    links: {
      "references/spec-authoring.md#resolve-and-author":
        conditional("No current spec"),
      "references/grounding.md#scope-round": unconditional,
      [`${BAR}#shared`]: unconditional,
      [`${BAR}#spec`]: unconditional,
      [`${BAR}#design`]: unconditional,
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      "references/templates/design.md": unconditional,
      "references/grounding.md#check-and-recover": unconditional,
      "references/spec-stage.md#artifact-lifecycle": unconditional,
      "references/review-rules.md": unconditional,
      "references/verbs/implement.md": conditional("increment"),
      [`${TOOLKIT}#brief-orchestrator`]: conditional("child orchestrator"),
      "references/platforms.md#child-orchestrators":
        conditional("child orchestrator"),
      "references/grounding.md#design-increments": unconditional,
      "references/decision-frame.md#user-gate-boundaries":
        conditional("user gate"),
      "references/spec-stage.md#approval": conditional("otherwise"),
    },
    oneHop: LIFECYCLE_HOPS,
    calls: [
      call("doctor run", 1),
      call("lint run", 1),
      call("review run", 2),
      call("brief fix-review-lite", 1),
      call("brief orchestrator", 0),
      record("bind", 1),
      record("edit", 1),
    ],
  },
  // Normal review assumes a code target (`#shared`, `#code`, `#testing` are read); `verbs/review.md` scopes the other bars by kind.
  review: {
    guide: "references/verbs/review.md",
    links: {
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      [`${TOOLKIT}#review-run`]: unconditional,
      [`${BAR}#shared`]: unconditional,
      [`${BAR}#spec`]: conditional("for plan"),
      [`${BAR}#plan`]: conditional("for plan"),
      [`${BAR}#testing`]: unconditional,
      [`${BAR}#design`]: conditional("for design"),
      [`${BAR}#code`]: unconditional,
      "references/review-rules.md": unconditional,
      [`${TOOLKIT}#ruling`]: unconditional,
      "references/review-rules.md#rulings-and-fix-scope": unconditional,
      [`${TOOLKIT}#edit`]: conditional("plan and design fixes"),
      "references/review-coverage.md#failed-slot-coverage": conditional("slot"),
      "references/review-coverage.md#repository-changes-from-native-voices":
        conditional("repository change"),
    },
    calls: [call("review run", 2), record("ruling", 8), record("edit", 0)],
  },
  // Step reads make the Decision Frame unconditional, including escalation without risky approval.
  verify: {
    guide: "references/verbs/verify.md",
    links: {
      [`${TOOLKIT}#brief-verifier`]: unconditional,
      [`${TOOLKIT}#check-run`]: unconditional,
      "SKILL.md#routing": conditional("If `check run` fails"),
      "references/decision-frame.md": unconditional,
      "references/decision-frame.md#user-gate-boundaries":
        conditional("approval quote"),
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      "references/spec-stage.md#scope": unconditional,
      "references/spec-authoring.md#resolve-and-author":
        conditional("If absent"),
      [`${TOOLKIT}#ledger-append`]: unconditional,
      [`${TOOLKIT}#integrate`]: unconditional,
      "references/verifier-lanes.md": conditional(
        "two or more independent lanes"
      ),
      "references/templates/verifier-brief.md#proof-standards":
        conditional("approval"),
    },
    calls: [
      call("brief verifier", 1),
      call("check run", 1),
      record("integrate", 1),
    ],
  },
  plan: {
    guide: "references/verbs/plan.md",
    links: {
      "references/spec-authoring.md#resolve-and-author":
        conditional("No current spec"),
      "references/grounding.md#scope-round": unconditional,
      "references/grounding.md#design-increments":
        conditional("increment plan"),
      [`${BAR}#shared`]: unconditional,
      [`${BAR}#spec`]: unconditional,
      [`${BAR}#plan`]: unconditional,
      [`${BAR}#testing`]: unconditional,
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      "references/templates/plan.md": unconditional,
      "references/templates/plan-field-notes.md": conditional(
        "lint reports a code"
      ),
      "references/grounding.md#check-and-recover": unconditional,
      "references/spec-stage.md#artifact-lifecycle": unconditional,
      "references/review-rules.md": unconditional,
      "references/review-rules.md#step-back-procedure": conditional("recur"),
    },
    oneHop: LIFECYCLE_HOPS,
    calls: [
      call("doctor run", 1),
      call("brief explorer", 1),
      call("lint run", 3),
      call("review run", 2),
      call("brief fix-review-lite", 1),
      record("bind", 1),
      record("level", 1),
      record("approval", 1),
      record("ruling", 8),
      record("edit", 2),
    ],
  },
  implement: {
    guide: "references/verbs/implement.md",
    links: {
      "references/spec-authoring.md#resolve-and-author":
        conditional("objective"),
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      "references/verbs/plan.md": conditional("objective"),
      "references/verbs/design.md": conditional("authoring a design"),
      "references/verbs/design.md#implement-an-approved-design":
        conditional("supplied design"),
      "references/grounding.md#scope-round": unconditional,
      "references/grounding.md#design-increments":
        conditional("design increment"),
      "references/spec-stage.md#run-level": conditional("authors the plan"),
      "references/review-coverage.md#failed-slot-coverage": conditional("slot"),
      "references/review-coverage.md#repository-changes-from-native-voices":
        conditional("repository change"),
      [`${TOOLKIT}#worktree-create`]: unconditional,
      [`${TOOLKIT}#worktree-land`]: unconditional,
      [`${TOOLKIT}#check-run`]: unconditional,
      [`${TOOLKIT}#brief-verifier`]: unconditional,
      "references/verbs/verify.md": unconditional,
      [`${BAR}#shared`]: unconditional,
      [`${BAR}#testing`]: unconditional,
      [`${BAR}#code`]: unconditional,
      [`${BAR}#spec`]: unconditional,
      "SKILL.md#routing": unconditional,
      "references/templates/dispatch-rules.md#two-writers":
        conditional("relaunch"),
      "references/templates/test-cleanup-brief.md": conditional(
        "otherwise it renders"
      ),
      [`${TOOLKIT}#brief-test-cleanup`]: unconditional,
      [`${TOOLKIT}#worktree-commit`]: unconditional,
      "references/review-rules.md#review-provenance-and-applicability":
        unconditional,
      "references/review-rules.md#rulings-and-fix-scope": unconditional,
      "references/review-fixes.md": conditional("accepted fixes run"),
      "references/decision-frame.md#review-escalation":
        conditional("coverage-decision"),
      [`${TOOLKIT}#edit`]: conditional("accepted SHOULD"),
      [`${TOOLKIT}#manual-complete`]: unconditional,
      [`${TOOLKIT}#report-complete`]: unconditional,
      "references/worktree-cleanup.md": unconditional,
      [`${TOOLKIT}#worktree-deliver`]: unconditional,
      "references/spec-stage.md#revision-protocol": unconditional,
      "references/decision-frame.md#user-gate-boundaries":
        conditional("Discarding work"),
      [`${TOOLKIT}#worktree-continue`]: conditional("conflicts"),
      [`${TOOLKIT}#worktree-abort`]: conditional("conflicts"),
      [`${TOOLKIT}#worktree-abandon`]: conditional("stopped writer"),
      [`${TOOLKIT}#worktree-close`]: conditional("retained integration"),
      "references/templates/writer-brief.md": unconditional,
    },
    calls: [
      call("doctor run", 1),
      call("lint run", 1),
      call("check run", 4),
      call("worktree create", 2),
      call("worktree land", 2),
      call("brief verifier", 1),
      call("brief test-cleanup", 1),
      call("worktree commit", 2),
      call("review run", 2),
      call("worktree deliver", 1),
      call("report complete", 1),
      call("worktree cleanup", 1),
      call("worktree continue", 0),
      call("worktree abort", 0),
      call("worktree abandon", 0),
      call("worktree close", 0),
      record("bind", 1),
      record("approval", 1),
      record("ruling", 8),
      record("focus", 1),
      record("manual-complete", 1),
      record("integrate", 1),
      record("edit", 0),
    ],
  },
};

/** Every relative link in SKILL.md; true marks a read that the path makes on every normal run. */
export const SKILL_LINKS = {
  "references/decision-frame.md#user-gate-boundaries": {
    design: false,
    plan: false,
    implement: true,
    review: false,
    verify: false,
  },
  "references/templates/dispatch-rules.md#write-boundaries": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/platforms.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/platforms.md#native-slots": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/self-build.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/spec-stage.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/spec-stage.md#approval": {
    design: true,
    plan: true,
    implement: true,
    review: false,
    verify: false,
  },
  "references/spec-stage.md#run-level": {
    design: true,
    plan: true,
    implement: true,
    review: true,
    verify: true,
  },
  "references/templates/quality-bar.md#shared": {
    design: false,
    plan: false,
    implement: true,
    review: false,
    verify: false,
  },
  [TOOLKIT]: {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  [`${TOOLKIT}#native-slot-replies`]: {
    design: true,
    plan: true,
    implement: true,
    review: true,
    verify: true,
  },
  [`${TOOLKIT}#session-commands`]: {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  [`${TOOLKIT}#status-show`]: {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/design.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/implement.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/plan.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/review.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/verify.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
} satisfies Record<string, Record<PathName, boolean>>;

// NOTE: current-head ceilings of the per-verb reading (the `after` model); each increment resets them to its measured figures.
// NOTE: I04 resets every figure to the integrated-tree reading. Only plan rises, by 150 B over 76,575 (editable 58,022 over 57,872), within the 200 B allowance: the new `Parallel` template field with its `Optional:` clause in `templates/plan.md` and the `--affected` synopsis in the toolkit call table.
// NOTE: I05 resets every figure to the integrated-tree reading. Every figure falls by 184 B and none rises: the call table drops the rows of the retired submit and integrate actions, and the folded refusals and the `rerun` value text sit in toolkit sections that no verb reading loads.
// NOTE: Diagnostics findings (T1-T5) reset every figure to the integrated-tree reading. Only T4 moves bytes: the `report` and claims-record clauses in `verbs/implement.md` (+73 B) and `verbs/verify.md` (+114 B) raise design by 73 B (87,145 to 87,218; editable 73,186 to 73,259), verify by 114 B (32,989 to 33,103; editable 29,383 to 29,497) and implement by 187 B (85,410 to 85,597; editable 67,283 to 67,470). Ask, review and plan keep their figures. T1 to T3 change only toolkit sections and code that no verb reading loads, so they add no bytes.
// NOTE: The layered-base increment resets every figure to the integrated-tree reading and drops the retired verb path. `SKILL.md` adds 603 B to every path (review fix R2-F001 scoping the verb-guide line to the requested verb +11 B, base orchestrator layer +690 B with the ground-first rule moved out of invariants -232 B, one-call session entry +72 B, tiers in the routing tables +135 B, delegation principles in the context guard +129 B, launch rules -95 B net after the host list and child-orchestrator clause left, verb list -107 B); the toolkit call table falls by 57 B (the Windows stdin note moves to session `instructions`); `spec-stage.md` run level adds the post-grounding re-assessment (+57 B design, plan and implement; +38 B review and verify; frozen, so editable figures exclude it); `verbs/design.md` adds 29 B to design (the session-`instructions` pointer replaces the verified-host branch).
// NOTE: I02 streamlining resets every figure to the integrated-tree reading; every figure falls and none rises (workload/editable): design -12,448/-12,054, review -3,085/-838, verify -474/-1,134, plan -9,711/-9,317, implement -4,178/-4,178. The `diagnostics render` format spec leaves `toolkit.md` for `diagnostics-format.md`, which no verb reading loads; `## Step reads` rows read toolkit sections through `help <heading>` pointers instead of whole-file `toolkit.md` links; session entry moves from `verbs/implement.md` into `SKILL.md` (-221 B net); the shared artifact lifecycle moves from `verbs/design.md` and `verbs/plan.md` into `spec-stage.md` (+660 B, frozen, so editable figures exclude it); the verb guides, `grounding.md`, `review-rules.md`, `decision-frame.md`, `spec-authoring.md` and `providers.md` drop duplicate and CLI-enforced prose.
// NOTE: The path-model correction resets every figure to the integrated-tree reading, with `distinct` equal to `workload` as before. Design falls 7,035 B (editable 8,087 B): `verbs/implement.md` is conditional on its increment session (-15,530 B), and the one-hop reads behind `spec-stage.md#artifact-lifecycle` (`decision-frame.md`, `verbs/review.md`, `spec-stage.md#revision-protocol`, +8,495 B) now count. Review falls 6,688 B: the spec, plan and design quality-bar sections are conditional by kind, as `verbs/review.md` applies them. Plan rises 8,495 B (67,433 to 75,928; editable 49,067 to 56,510) with no prose change: the same one-hop reads were always made and are now counted, so the 200 B reset allowance does not apply. Implement and verify keep their figures.
// NOTE: The hot-path cuts reset verify and implement to the integrated-tree reading plus 200 B rounded up to 100 B; design, review and plan fall under 200 B, so their ceilings keep the current figures. Verify workload falls 2,521 B (33,213 to 30,692): the Step reads load `spec-stage.md#readers-and-document-layers`, `#scope` and the conditional `#resolve-and-author` instead of the whole file (ceiling 33,213 to 30,900). Verify editable rises 192 B (28,909 to 29,101) because `verbs/verify.md` gains the three section rows and one link while the frozen `spec-stage.md` bytes leave the editable figure, so its ceiling is 29,200 (tightest 100 B value over the measured 29,101). REQ-4 exception (DEC-14): +192 B verify.md Step reads rows; an added read row may raise the editable ceiling by its own bytes. Implement falls 2,313 B (82,022 to 79,709; editable 63,838 to 61,525): `templates/test-cleanup-brief.md` is conditional on `otherwise it renders` (ceilings 80,000 and 61,800). The review-rules critical-lowering sentence (-79 B on design, plan and review) and the plan template critical-infeasibility clause (-68 B) fall within the unchanged design, review and plan ceilings.
// NOTE: Deputy autonomy (REQ-1 to REQ-5) raises every ceiling to the integrated-tree reading plus 200 B rounded up to 100 B. Workload and editable growth over the old ceilings: design +1,249/+1,249 (68,367 to 69,616; 53,693 to 54,942), review +313/+313, verify +1,120/+1,229, plan +1,737/+1,737, implement +1,179/+1,195. `SKILL.md` adds 421 B to every path (deputy role with the orchestrator-decision classes moved in, ruling reports, REQ deviations, `inspect` exclusion; REQ-1, REQ-2, REQ-4); `decision-frame.md` adds 936 B to the paths that load it (deviation rule, ruling-report template, gate edit-summary rule, `inspect` gate; REQ-1, REQ-2); the plan template and its field notes add the `Evidence: inspect` class and non-gate trigger guidance (REQ-4, REQ-5); `verbs/implement.md` adds the `inspect` ruling clause and the `inspection-pending` route (+468 B, REQ-4); the walkthrough template and the `worktree deliver` toolkit section (+101 B on implement) add the inspected count and ruling wording (REQ-3, REQ-4).
// NOTE: Routing/tier refactor lowers every ceiling to measured + 200 B rounded up to 100 B (zero raises): design 69,652 -> 68,891 (-761 B, ceiling 69,100; editable 54,978 -> 54,217, -761 B, ceiling 54,500), review 47,599 -> 46,848 (-751 B, ceiling 47,100; editable 34,976 -> 34,225, -751 B, ceiling 34,500), verify 32,056 -> 31,303 (-753 B, ceiling 31,600; editable 30,465 -> 29,712, -753 B, ceiling 30,000), plan 77,701 -> 76,940 (-761 B, ceiling 77,200; editable 58,283 -> 57,522, -761 B, ceiling 57,800), implement 81,013 -> 80,256 (-757 B, ceiling 80,500; editable 62,829 -> 62,072, -757 B, ceiling 62,300).
// NOTE: Host-reference prose move lowers every ceiling to measured + 200 B rounded up to 100 B (zero raises): the host files take the host and OS rules, and the inline-reply, handshake and read-only prose leaves `SKILL.md`, `providers.md`, `grounding.md`, `toolkit.md` and `explorer-brief.md`. Measured workload/editable change: design 68,891 -> 68,548 (-343 B) / 54,217 -> 53,874 (-343 B, ceiling 68,800 and 54,100), review 46,848 -> 46,780 (-68 B) / 34,225 -> 34,157 (ceiling 47,000 and 34,400), verify 31,303 -> 31,235 (-68 B) / 29,712 -> 29,644 (ceiling 31,500 and 29,900), plan 76,940 -> 76,807 (-133 B) / 57,522 -> 57,389 (ceiling 77,100 and 57,600), implement 80,256 -> 80,151 (-105 B) / 62,072 -> 61,967 (ceiling 80,400 and 62,200).
// NOTE: The quality-bar principle clauses (new-requirement reshape clause in `maintainability`, +346 B, on design; the same clause plus the gate 3 Oracle points net of the Prune trim, +85 B, on review, plan and implement) exceed the 200 B allowance over the prior reading on four verbs, so distinct and workload rise to measured + 200 B rounded up to 100 B: design 68,548 -> 68,894 (+346 B, ceiling 69,100), review 46,780 -> 47,211 (+431 B, ceiling 47,500), plan 76,807 -> 77,238 (+431 B, ceiling 77,500), implement 80,151 -> 80,582 (+431 B, ceiling 80,800). Verify and every editable figure are unchanged.
// NOTE: I02 (cold start) lowers every ceiling to measured + 200 B rounded up to 100 B: `SKILL.md` carries the action index, so the `help call table` read (5,442 B) leaves every verb path and the `after` model counts no toolkit section up front. Measured workload/editable: design 59,931/44,978, review 38,375/25,342, verify 23,029/21,434, plan 68,364/48,582, implement 73,358/54,791.
// NOTE: I03 (T8 prose) resets every ceiling to measured + 200 B rounded up to 100 B: the Git-fault, review-settlement, task-setup, landing and zero-count cleanup text in `toolkit.md` and the `verbs/implement.md` steps 3, 5, 6 and 7 add 77 B to every verb reading and 100 B more to implement, and `verbs/implement.md` no longer links `toolkit.md#brief-render` because `worktree create --brief` renders the brief. Measured workload/editable: design 60,008/45,055 (59,931/44,978), review 38,452/25,419 (38,375/25,342), verify 23,106/21,511 (23,029/21,434), plan 68,441/48,659 (68,364/48,582), implement 73,535/54,968 (73,358/54,791).
// NOTE: I04 resets the design ceilings to measured + 200 B rounded up to 100 B: the design reading falls 224 B (60,008 to 59,784; editable 45,055 to 44,831) because `templates/design.md` falls 530 B (4,499 to 3,969; the `## Execution Status` section goes) while `verbs/design.md` grows 294 B (4,747 to 5,041; the design-session resume and increment steps) and `SKILL.md` 12 B (7,185 to 7,197). The `design.md` declaration of `toolkit.md#session-init` was stale (its prose no longer links the section), so it leaves the manifest with no byte effect. Review (38,464/25,431) and plan (68,453/48,671) rise 12 B for `SKILL.md`; verify (23,221/21,626) and implement (73,650/55,083) rise 115 B for `SKILL.md` and 103 B in `verbs/verify.md` (7,538 to 7,641). Those four stay under their ceilings with 117 to 269 B of headroom, so none rises.
// NOTE: Canonical document UX lowers the design, plan and implement distinct and workload ceilings to measured + 200 B rounded up to 100 B: `### Visual-aid bar` leaves `templates/quality-bar.md#spec` for the on-demand `artifact-readability.md`, which no verb path loads, so `quality-bar.md` falls 1,396 B (18,569 to 17,173) on every path that reads it; `templates/design.md` grows 83 B and `templates/plan.md` 219 B for the labeled `<details>` folds. Measured workload: design 58,443 (was 59,756), plan 67,248 (was 68,425), implement 72,226 (was 73,622). Review and verify keep their figures (measured 38,436 and 23,193). The editable figures keep their values: measured design 44,886, plan 48,862 and implement 55,055 stay within them, and a lower rounded figure for plan would sit under its measure.
// NOTE: Diagnostics triage (T8, R1-F004) raises plan editable distinct and workload from 48,900 to 49,000 (measured 48,897 to 48,936, +39 B): the `review-rules.md` ruling step 7 restores its `Rewrite a hot unit, or step back ... under the step-back procedure` sentence, since the step-back procedure runs only on `step-back due` or a recurrence and a hot unit alone needs the rewrite action. The other figures keep their values.
export const BASELINE: Record<PathName, Figures> = {
  design: {
    distinct: 58_700,
    workload: 58_700,
    editableDistinct: 45_100,
    editableWorkload: 45_100,
  },
  review: {
    distinct: 38_700,
    workload: 38_700,
    editableDistinct: 25_700,
    editableWorkload: 25_700,
  },
  verify: {
    distinct: 23_400,
    workload: 23_400,
    editableDistinct: 21_800,
    editableWorkload: 21_800,
  },
  plan: {
    distinct: 67_500,
    workload: 67_500,
    editableDistinct: 49_000,
    editableWorkload: 49_000,
  },
  implement: {
    distinct: 72_500,
    workload: 72_500,
    editableDistinct: 55_200,
    editableWorkload: 55_200,
  },
};

// SECTION: Sections and bytes

export const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");

/** The heading line through the line before the next heading of the same or a higher level; null when absent. */
export const sectionOf = (
  text: string,
  anchor: string,
  headingLevel?: number
) => {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  let fence = false;
  let start = -1;
  let level = 0;

  for (const [index, line] of lines.entries()) {
    if (/^ {0,3}(?<fence>```|~~~)/u.test(line)) {
      fence = !fence;
      continue;
    }

    if (fence) {
      continue;
    }

    const [, hashes, heading] =
      /^(?<hashes>#{1,6})\s+(?<heading>.*?)\s*$/u.exec(line) ?? [];

    if (hashes === undefined || heading === undefined) {
      continue;
    }

    if (start < 0) {
      if (
        slug(heading) === anchor &&
        (headingLevel === undefined || hashes.length === headingLevel)
      ) {
        start = index;
        level = hashes.length;
      }
    } else if (hashes.length <= level) {
      return lines.slice(start, index).join("\n").trimEnd();
    }
  }

  return start < 0 ? null : lines.slice(start).join("\n").trimEnd();
};

/** Resolves a Markdown destination in the skill root, retaining its authored fragment. */
export const normalizeSkillLink = (source: string, target: string) => {
  const clean =
    target.startsWith("<") && target.endsWith(">")
      ? target.slice(1, -1)
      : target;

  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(clean)) {
    return null;
  }

  const fragment = clean.indexOf("#");
  const file = fragment === -1 ? clean : clean.slice(0, fragment);

  const resolved =
    file && !path.posix.isAbsolute(file)
      ? path.posix.join(path.posix.dirname(source), file)
      : file || source;

  return resolved + (fragment === -1 ? "" : clean.slice(fragment));
};

export type StepReadTarget =
  | { kind: "link"; target: string }
  | { kind: "help"; heading: string };

/** Parses one `## Step reads` cell: exactly one relative Markdown link or one backticked `help <heading>` pointer. */
export const stepReadTarget = (cell: string): StepReadTarget => {
  const links = [...cell.matchAll(/\[[^\]]*\]\((?<target>[^)]*)\)/gu)];
  const helps = [...cell.matchAll(/`help (?<heading>[^`]*)`/gu)];

  if (links.length + helps.length !== 1) {
    throw new Error(
      `${links.length} links and ${helps.length} help pointers; expected exactly one of either`
    );
  }

  const target = links[0]?.[1]?.trim();

  if (target !== undefined) {
    if (target === "" || /^(?:[a-z][a-z0-9+.-]*:|\/|<)/iu.test(target)) {
      throw new Error(`link ${target} is not a relative path`);
    }

    return { kind: "link", target };
  }

  return { kind: "help", heading: helps[0]?.[1]?.trim() ?? "" };
};

/** The `##`/`###` heading text of toolkit.md that `dispatch.ts help <heading>` prints (case-insensitive equality), or null. */
export const helpHeading = (toolkitText: string, heading: string) => {
  const key = heading.toLowerCase();

  if (key === "") {
    return null;
  }

  for (const line of toolkitText.split(/\r?\n/u)) {
    const lower = line.toLowerCase();

    if (lower === `## ${key}` || lower === `### ${key}`) {
      return line.replace(/^#{2,3} /u, "");
    }
  }

  return null;
};

const stepReadCells = (text: string) =>
  (text.split(/^## Step reads[ \t]*\r?$/mu)[1]?.split(/^## /mu)[0] ?? "")
    .split(/\r?\n/u)
    .filter(
      (line) =>
        line.startsWith("| ") &&
        !line.startsWith("| Step") &&
        !line.startsWith("| ---")
    )
    .map((line) => line.split("|")[2]?.trim() ?? "");

/** The toolkit anchor links that a guide's help pointers stand for, and an error per invalid Step reads cell. */
const stepReadLinks = (
  source: string,
  text: string,
  toolkitText: () => string
) => {
  const links: string[] = [];
  const errors: string[] = [];

  for (const cell of stepReadCells(text)) {
    let step: StepReadTarget;

    try {
      step = stepReadTarget(cell);
    } catch (error) {
      errors.push(
        `${source}: invalid step read ${cell}: ${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }

    if (step.kind === "help") {
      const heading = helpHeading(toolkitText(), step.heading);

      if (heading === null) {
        errors.push(
          `${source}: invalid step read ${cell}: no toolkit.md heading "${step.heading}"`
        );
      } else {
        links.push(`${TOOLKIT}#${slug(heading)}`);
      }
    }
  }

  return { links, errors };
};

/** Every relative link destination of a Markdown text, resolved from `source` in the skill root. */
const linkTargets = (source: string, text: string) => {
  const targets = new Set<string>();

  for (const [, target] of text.matchAll(
    /\]\([ \t]*(?<target><[^>\r\n]+>|[^)\s]+)(?:[ \t]+[^)\r\n]*)?\)/gu
  )) {
    const normalized =
      target === undefined ? null : normalizeSkillLink(source, target);

    if (normalized !== null) {
      targets.add(normalized);
    }
  }

  return targets;
};

// NOTE: a hop is checked against the links of its linking section only; other section links are not reads, so they need no declaration.
const oneHopErrors = (
  source: string,
  oneHop: NonNullable<PathManifest["oneHop"]>,
  readOnce: (file: string) => string | null
) => {
  const errors: string[] = [];
  const targets = new Set<string>();

  for (const [linking, hops] of Object.entries(oneHop)) {
    const [linkingFile = "", linkingAnchor = ""] =
      linking.split(/#(?<anchor>.*)/su);

    const linkingText = readOnce(linkingFile);

    const section =
      linkingText === null ? null : sectionOf(linkingText, linkingAnchor);

    if (section === null) {
      errors.push(`${source}: missing one-hop linking section ${linking}`);
      continue;
    }

    const sectionLinks = linkTargets(linkingFile, section);

    for (const target of Object.keys(hops)) {
      targets.add(target);

      if (!sectionLinks.has(target)) {
        errors.push(
          `${source}: stale one-hop declaration ${linking} -> ${target}`
        );
      }
    }
  }

  return { errors, targets };
};

/** Compares authored relative destinations with the editorial declarations and verifies their targets. */
export const validatePathLinks = (read: Read) => {
  const errors: string[] = [];
  const contents = new Map<string, string | null>();

  const readOnce = (file: string) => {
    if (!contents.has(file)) {
      try {
        contents.set(file, read(file));
      } catch (error) {
        const code =
          error !== null &&
          error !== undefined &&
          typeof error === "object" &&
          "code" in error
            ? error.code
            : undefined;

        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR") {
          throw error;
        }

        contents.set(file, null);
      }
    }

    return contents.get(file) ?? null;
  };

  const sources: [string, string[], PathManifest["oneHop"]][] = [
    ...Object.values(MANIFEST).map(
      ({ guide, links, oneHop }) =>
        [guide, Object.keys(links), oneHop] satisfies [
          string,
          string[],
          PathManifest["oneHop"],
        ]
    ),
    ["SKILL.md", Object.keys(SKILL_LINKS), undefined],
  ];

  for (const [source, declarations, oneHopDeclared] of sources) {
    const oneHop = oneHopDeclared ?? {};

    const text = readOnce(source);

    if (text === null) {
      errors.push(`${source}: missing link source`);
      continue;
    }

    const declared = new Set(declarations);
    const steps = stepReadLinks(source, text, () => readOnce(TOOLKIT) ?? "");
    errors.push(...steps.errors);
    const found = new Set([...steps.links, ...linkTargets(source, text)]);

    for (const target of found) {
      if (!declared.has(target)) {
        errors.push(`${source}: undeclared link ${target}`);
      }
    }

    for (const target of declared) {
      if (!found.has(target)) {
        errors.push(`${source}: stale declaration ${target}`);
      }
    }

    const hops = oneHopErrors(source, oneHop, readOnce);
    errors.push(...hops.errors);

    for (const target of new Set([...found, ...declared, ...hops.targets])) {
      const [file = "", anchor] = target.split(/#(?<anchor>.*)/su);

      if (
        file === ".." ||
        file.startsWith("../") ||
        file.includes("\\") ||
        path.posix.isAbsolute(file)
      ) {
        errors.push(`${source}: link outside the skill ${target}`);
        continue;
      }

      const body = readOnce(file);

      if (body === null) {
        errors.push(`${source}: missing link file ${target}`);
      } else if (anchor !== undefined && sectionOf(body, anchor) === null) {
        errors.push(`${source}: invalid link anchor ${target}`);
      }
    }
  }

  return errors;
};

// NOTE: CRLF is normalized so Windows checkouts and Git blobs give the same figures.
const bytes = (text: string) =>
  Buffer.byteLength(text.replaceAll("\r\n", "\n"), "utf-8");

const isFrozen = (file: string) =>
  /(?<root>^|\/)(?<doc>quality-bar|spec-stage)\.md$/u.test(file);

interface ReadItem {
  file: string;
  anchor?: string;
}

const isPathName = (name: string): name is PathName =>
  Object.hasOwn(MANIFEST, name);

const pathReads = (spec: PathManifest, name: string) => {
  const items: ReadItem[] = [{ file: "SKILL.md" }, { file: spec.guide }];

  for (const [target, entry] of Object.entries(spec.links)) {
    if (entry.class !== "unconditional") {
      continue;
    }

    const [file = "", anchor] = target.split("#");

    // A toolkit anchor reaches the orchestrator through the call sequence, never as a separate read.
    if (file !== TOOLKIT) {
      items.push(anchor === undefined ? { file } : { file, anchor });
    }
  }

  // A section that SKILL.md mandates has no call heading, so it is a direct read even in toolkit.md.
  for (const [target, paths] of Object.entries(SKILL_LINKS)) {
    if (!isPathName(name) || !paths[name]) {
      continue;
    }

    const [file = "", anchor] = target.split("#");
    items.push(anchor === undefined ? { file } : { file, anchor });
  }

  // A hop is a read only behind an unconditional linking section; the linked section is never followed automatically.
  for (const [linking, hops] of Object.entries(spec.oneHop ?? {})) {
    if (spec.links[linking]?.class !== "unconditional") {
      continue;
    }

    for (const [target, entry] of Object.entries(hops)) {
      if (entry.class === "unconditional") {
        const [file = "", anchor] = target.split("#");
        items.push(anchor === undefined ? { file } : { file, anchor });
      }
    }
  }

  const whole = new Set(
    items.flatMap(({ file, anchor }) => (anchor === undefined ? [file] : []))
  );

  const seen = new Set<string>();

  return items.filter((item) => {
    const key = `${item.file}#${item.anchor ?? ""}`;

    if (seen.has(key) || (item.anchor !== undefined && whole.has(item.file))) {
      return false;
    }

    seen.add(key);

    return true;
  });
};

// SECTION: Measure

export function measure(read: Read, model: Model): Record<PathName, Figures>;
export function measure<K extends string>(
  read: Read,
  model: Model,
  manifest: Record<K, PathManifest>
): Record<K, Figures>;
export function measure(
  read: Read,
  model: Model,
  manifest: Record<string, PathManifest> = MANIFEST
) {
  const toolkit = read(TOOLKIT);
  const help = stripGeneratedMarkers(toolkit);

  const section = (heading: string) => {
    const text = sectionOf(help, slug(heading));

    if (text === null) {
      throw new Error(`toolkit.md has no section "${heading}"`);
    }

    return bytes(text);
  };

  const result: Record<string, Figures> = {};

  for (const [name, spec] of Object.entries(manifest)) {
    const figures: Figures = {
      distinct: 0,
      workload: 0,
      editableDistinct: 0,
      editableWorkload: 0,
    };

    const add = (size: number, count: number, frozen: boolean) => {
      figures.workload += size * count;

      if (!frozen) {
        figures.editableWorkload += size * count;
      }
    };

    const addDistinct = (size: number, frozen: boolean) => {
      figures.distinct += size;

      if (!frozen) {
        figures.editableDistinct += size;
      }
    };

    for (const item of pathReads(spec, name)) {
      const text = read(item.file);

      const body =
        item.anchor === undefined ? text : sectionOf(text, item.anchor);

      if (body === null) {
        throw new Error(`${item.file} has no section "${item.anchor}"`);
      }

      add(bytes(body), 1, isFrozen(item.file));
      addDistinct(bytes(body), isFrozen(item.file));
    }

    const headings = new Set<string>();

    for (const entry of spec.calls) {
      if (entry.count <= 0) {
        continue;
      }

      headings.add(entry.action);

      if (entry.kind !== undefined) {
        headings.add(entry.kind);
      }

      if (model === "before") {
        add(section(entry.action), entry.count, false);

        if (entry.kind !== undefined) {
          add(section(entry.kind), entry.count, false);
        }
      }
    }

    // NOTE: the `after` model reads no toolkit section up front: `SKILL.md` carries the action index and `help <heading>` loads a section on demand, so the call table is no mandatory read.
    let sections: Iterable<string> = headings;

    if (model === "preload") {
      sections = ["call table", ...headings];
    } else if (model === "after") {
      sections = [];
    }

    for (const heading of sections) {
      addDistinct(section(heading), false);

      if (model !== "before") {
        add(section(heading), 1, false);
      }
    }

    result[name] = figures;
  }

  return result;
}

// SECTION: Comparison and report

const LABELS: [keyof Figures, string][] = [
  ["distinct", "distinct"],
  ["workload", "workload"],
  ["editableDistinct", "editable distinct"],
  ["editableWorkload", "editable workload"],
];

// NOTE: only workload figures gate growth; distinct bytes rise by the call table, which replaces repeated reads, so they are reported only.
const GATED = new Set<keyof Figures>(["workload", "editableWorkload"]);

export const checkGrowth = (
  result: Partial<Record<PathName, Figures>>,
  baseline: Record<PathName, Figures> = BASELINE
) => {
  const errors: string[] = [];

  for (const [name, figures] of Object.entries(result)) {
    if (!isPathName(name)) {
      continue;
    }

    for (const [key, label] of LABELS) {
      if (GATED.has(key) && figures[key] > baseline[name][key]) {
        errors.push(
          `${name} ${label} grew to ${figures[key]} bytes above baseline ${baseline[name][key]}`
        );
      }
    }
  }

  return errors;
};

export const formatReport = (
  result: Partial<Record<PathName, Figures>>,
  baseline: Record<PathName, Figures> = BASELINE
) => {
  const lines: string[] = [];

  for (const [name, figures] of Object.entries(result)) {
    if (!isPathName(name)) {
      continue;
    }

    for (const [key, label] of LABELS) {
      const base = baseline[name][key];
      const reduction = base ? ((base - figures[key]) / base) * 100 : 0;
      lines.push(
        `${name} ${label}: ${figures[key]} bytes (baseline ${base}, ${reduction.toFixed(1)}%)`
      );
    }

    const base = baseline[name].workload;
    const met = base > 0 && (base - figures.workload) / base >= 0.25;
    lines.push(
      `${name} workload 25% target: ${met ? "met" : "not met"} (reported only)`
    );
  }

  return `${lines.join("\n")}\n`;
};

const SKILL_ROOT = path.join(import.meta.dirname, "../skills/dispatch");
const REPO_ROOT = path.join(import.meta.dirname, "..");

const readSkillFile: Read = (rel) =>
  fs.readFileSync(path.join(SKILL_ROOT, rel), "utf-8");

interface Output {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const PROCESS_OUTPUT: Output = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

export const USAGE = "Usage: path-bytes [--at <commit> | --report]\n";

/** Measures the checkout against the current-head ceilings, or reports a Git revision without gating it. */
export const main = (
  args: string[] = process.argv.slice(2),
  git: (command: string[]) => string = (command) =>
    execFileSync("git", command, {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  baseline: Record<PathName, Figures> = BASELINE,
  output?: Output
) => {
  const io = output ?? PROCESS_OUTPUT;

  if (!isValidMainArgs(args)) {
    io.stderr(USAGE);

    return 2;
  }

  const [, commit] = args;
  let objectId = "";

  if (commit !== undefined) {
    try {
      objectId = git(["rev-parse", "--verify", `${commit}^{commit}`]).trim();
    } catch (error) {
      io.stderr(`${formatGitError(error)}\n`);

      return 2;
    }
  }

  const read: Read =
    commit === undefined
      ? readSkillFile
      : (rel) => git(["show", `${objectId}:skills/dispatch/${rel}`]);

  const result: Partial<Record<PathName, Figures>> = {};
  measureManifest(read, commit, io, result);

  if (commit !== undefined) {
    io.stdout(formatReport(result, baseline));

    return 0;
  }

  const errors = checkGrowth(result, baseline);

  // NOTE: the gate prints the full figures only on growth; a pass prints one line because `npm test` output enters every agent's context.
  io.stdout(
    errors.length
      ? formatReport(result, baseline)
      : `path-bytes: ${Object.keys(result).length} paths within baseline\n`
  );

  for (const error of errors) {
    io.stderr(`${error}\n`);
  }

  return errors.length ? 1 : 0;
};

const isStringValue = (value: unknown): value is string =>
  typeof value === "string";

const formatGitError = (error: unknown) => {
  const raw =
    error !== null &&
    error !== undefined &&
    typeof error === "object" &&
    "stderr" in error
      ? error.stderr
      : undefined;

  const message = error instanceof Error ? error.message : String(error);
  const stderrText = isStringValue(raw) ? raw : undefined;

  return stderrText === undefined || stderrText === "" ? message : stderrText;
};

const isValidMainArgs = (args: string[]) =>
  args.length === 0 ||
  (args.length === 2 && args[0] === "--at" && args[1] !== undefined);

const measureManifest = (
  read: Read,
  commit: string | undefined,
  output: { stdout: (text: string) => void; stderr: (text: string) => void },
  result: Partial<Record<PathName, Figures>>
) => {
  for (const name of Object.keys(MANIFEST).filter(isPathName)) {
    try {
      const figures = measure(read, "after", { [name]: MANIFEST[name] })[name];

      if (figures === undefined) {
        throw new Error(`No figures recorded for ${name}`);
      }

      result[name] = figures;
    } catch (error) {
      if (commit === undefined) {
        throw error;
      }

      output.stdout(
        `${name}: missing ${error instanceof Error ? error.message : String(error)}\n`
      );
    }
  }
};

// SECTION: Actor-pack report

export interface PackRow {
  label: string;
  text: string;
  rendered: number;
  portable: number;
}

/** Portable-byte ceiling of one pack row; rendered bytes follow the temp path length, so no ceiling gates them. */
export interface PackCeiling {
  label: string;
  portable: number;
}

// NOTE: REQ-1 portable figures at 321d8e5c (rendered: 10,583 and 10,871). The test-cleanup and verifier briefs render at most 75% of them, rounded down. The launching and explorer briefs hold measured ceilings instead (win32, diagnostics off): each explorer render sits below its base figure, and the writer and orchestrator renders rise only by the role's delegation, host and OS bytes that the brief now embeds.
const REQ1_BASELINE: readonly PackCeiling[] = [
  { label: "test-cleanup brief", portable: 10_433 },
  { label: "verifier brief", portable: 10_521 },
];

export const PACK_CEILINGS: readonly PackCeiling[] = [
  ...REQ1_BASELINE.map(({ label, portable }) => ({
    label,
    portable: Math.floor(portable * 0.75),
  })),
  // New row: the host brief that `session init` writes replaces the `SKILL.md` Launch and continue rules and the host-file reads; its largest render is the Claude host on win32 with diagnostics off.
  // NOTE: I02 resets 5,063 -> 4,884 (measured). The 5,063 pin was 178 B loose at 02f6a9cb (measured 4,885); the host brief now ends without a newline (-1 B) because `host.md` holds the printed `hostRules` text under its title.
  { label: "host brief", portable: 4884 },
  // Base 8,892 (nested map) before the shared delegation blocks; the lead rule replaces the solo and nesting variants.
  { label: "explorer brief (pre-spec map)", portable: 8744 },
  // Base 10,077.
  { label: "explorer brief (scope map)", portable: 9569 },
  // Base 4,057.
  { label: "explorer brief (research)", portable: 3975 },
  // Base 13,613: +2,699 B of writer delegation and the Claude host launch paragraph, which the brief reached through SKILL.md, host-file links and `brief.ts` text before; the writer gets no Windows block.
  { label: "writer brief (no RED capture)", portable: 16_312 },
  // Base 2,010: +3,557 B of child-orchestrator delegation, Claude host, sandbox-recovery and Windows blocks that the brief linked to as host files before.
  // NOTE: I04 raises 5,567 -> 5,875 (measured, +308 B over the ceiling, +486 B over the 5,389 B reading before the change). The brief template is unchanged; the row now renders the values that `brief orchestrator --increment` derives from the design session: the 316 B increment-facts block (graph Summary and Paths, the eight `<details>` fields and one note) that the old fixture left as `none`, plus absolute repository, controller, spec and increment-session paths, the prior-walkthrough path and the launch-authority sentence in place of short placeholders (+170 B).
  { label: "increment orchestrator brief", portable: 5875 },
];

export interface ReportOptions {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Directory that holds the throwaway fixture session; defaults to the OS temp directory. */
  fixtureParent?: string;
  /** Git port for the renderers; defaults to the fixed answers of PACK_FIXTURE, so rendering spawns nothing. */
  run?: GitDeps["run"];
  /** Skill tree that the fixture mirrors; defaults to this checkout's. Its config files never reach a renderer. */
  skillRoot?: string;
  /** Pack ceilings that `--report` enforces; defaults to PACK_CEILINGS. */
  ceilings?: readonly PackCeiling[];
}

export interface SequenceCall {
  action: string;
  flag?: string;
  kind?: string;
}

export interface CallSequence {
  family: "task path" | "review round";
  path: string;
  calls: SequenceCall[];
  sources: string[];
}

/** Fixed inputs of every pack row; a change here moves the baseline, so rerun the report before and after. */
export const PACK_FIXTURE = {
  host: "claude",
  level: "medium",
  task: "T1",
  at: "2026-01-01T00:00:00.000Z",
  specFile: "fixture.spec.md",
  planFile: "fixture.plan.md",
  designFile: "fixture.design.md",
  spec: [
    "# Fixture mission",
    "",
    "## Requirements",
    "",
    "### REQ-1 — Fixture behaviour",
    "",
    "The fixture works.",
    "",
  ].join("\n"),
  // NOTE: the RED exception keeps the writer brief free of the RED-capture block, which encodes absolute paths that normalization cannot reach.
  plan: [
    "# Fixture work",
    "",
    "Shared fixture context.",
    "",
    "## Task Map",
    "",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | First | First works | none | SC1 |",
    "",
    "## Proposed Changes",
    "",
    "### T1 — First",
    "",
    "- Constraints: Preserve the first invariant.",
    "",
    "#### [NEW] src/first.ts",
    "",
    "- Purpose: First implementation detail.",
    "",
    "## Success Criteria",
    "",
    "- [SC1] First works",
    "  - Changes: src/first.ts",
    "  - Check: `node first-check`",
    "  - Evidence: red",
    "  - RED exception: behavior-preserving",
    "",
    "## Verification Plan",
    "",
    "### Automated Tests",
    "",
    "- `node first-check`",
    "- `node contract-check`",
    "",
  ].join("\n"),
  round: {
    findingId: "R1-F001",
    severity: "SHOULD",
    locus: "§ Plan: Proposed Changes",
    defect: "The first change names no owner for the shared state.",
    proposedFix: "Name the single owner of the shared state.",
    rationale: "The owner closes the gap.",
    input: "# Fixture work\n",
  },
  diff: [
    "--- a/fixture.plan.md",
    "+++ b/fixture.plan.md",
    "@@ -1 +1,2 @@",
    " # Fixture work",
    "+The first module owns the shared state.",
    "",
  ].join("\n"),
  explorer: {
    objective: "Map the fixture area before planning.",
    questions: ["Which module owns the fixture state?", "Who consumes it?"],
    mapFile: "explorer-map.spec.context.md",
    scopeMapFile: "explorer-map.context.md",
  },
  // NOTE: pinned so a render never reads the host OS; win32 adds the Windows block to the host and child-orchestrator roles, so the orchestrator row is its largest.
  hostOs: "win32",
  commit: "a".repeat(40),
  verifier: { focus: "The first module serves the fixture state." },
  review: {
    scope: "Full review",
    turnTarget: 40,
    taskSummary: "Review the fixture change.",
  },
  delegate: {
    question: "Which module owns the fixture state?",
    context: "The fixture has one module.",
  },
} as const;

// SECTION: Static call sequences (source: the verb guides and review rules cited per entry)

const step = (action: string, flag?: string): SequenceCall =>
  flag === undefined ? { action } : { action, flag };

const append = (kind: string): SequenceCall => ({
  action: "ledger append",
  kind,
});

const TASK_HEAD = [step("worktree create", "--brief"), step("worktree land")];

export const CALL_SEQUENCES: readonly CallSequence[] = [
  {
    family: "task path",
    path: "normal",
    calls: TASK_HEAD,
    sources: ["skills/dispatch/references/verbs/implement.md:9-11"],
  },
  {
    family: "task path",
    path: "integrate conflict",
    calls: [...TASK_HEAD, step("worktree continue"), step("worktree land")],
    sources: ["skills/dispatch/references/verbs/implement.md:61"],
  },
  {
    // The repair itself is writer or orchestrator work, so only the check rerun adds a toolkit call.
    family: "task path",
    path: "check failure",
    calls: [...TASK_HEAD, step("check run", "--task")],
    sources: ["skills/dispatch/references/verbs/implement.md:12"],
  },
  {
    family: "review round",
    path: "no fixes",
    calls: [step("review run"), append("ruling")],
    sources: [
      "skills/dispatch/references/verbs/review.md:3",
      "skills/dispatch/references/review-rules.md:29",
    ],
  },
  {
    family: "review round",
    path: "plan/design fix batch",
    calls: [
      step("review run", "--note"),
      append("ruling"),
      step("lint run", "--edit --fix-review-lite"),
    ],
    sources: ["skills/dispatch/references/review-rules.md:52-55"],
  },
  {
    family: "review round",
    path: "code fix batch",
    calls: [
      step("review run"),
      append("ruling"),
      step("worktree commit", "--review-fix"),
      step("check run"),
    ],
    sources: ["skills/dispatch/references/review-fixes.md:23"],
  },
];

const callLabel = ({ action, flag, kind }: SequenceCall) => {
  if (kind !== undefined) {
    return `${action} (${kind})`;
  }

  return flag === undefined ? action : `${action} ${flag}`;
};

const sequenceLines = () =>
  CALL_SEQUENCES.map(
    ({ family, path: variant, calls }) =>
      `${family}, ${variant}: ${calls.length} calls — ${calls.map(callLabel).join(", ")}`
  );

// SECTION: Fixture identity and portable bytes

/** Names the fixed inputs of every pack row. */
export const fixtureIdentity = () =>
  `Fixture: host ${PACK_FIXTURE.host} · level ${PACK_FIXTURE.level} · fixed config · os ${PACK_FIXTURE.hostOs} (dispatch-rules render)`;

interface PathRoot {
  root: string;
  placeholder: string;
}

// Ends a path run inside prose: whitespace, quotes, the backtick and list punctuation.
const PATH_END = String.raw`\s"'<>|*?()\[\]{},;` + String.fromCodePoint(96);

const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/** CRLF becomes LF; each root becomes its placeholder and the separators of the path run after it become `/`. Other backslashes stay. */
export const portableText = (text: string, roots: readonly PathRoot[]) => {
  let normalized = text.replaceAll("\r\n", "\n");

  // Longest roots first: the skill root sits inside the repository root.
  for (const { root, placeholder } of roots.toSorted(
    (a, b) => b.root.length - a.root.length
  )) {
    const prefix = root
      .replace(/[\\/]+$/u, "")
      .split(/[\\/]+/u)
      .map(escapeRegExp)
      .join(String.raw`[\\/]+`);

    // A prefix must end at a path boundary, so a sibling such as `<root>-other` stays.
    const pattern = new RegExp(
      String.raw`${prefix}(?:(?<rest>[\\/][^${PATH_END}]*)|(?![\w.-]))`,
      process.platform === "win32" ? "giu" : "gu"
    );

    normalized = normalized.replaceAll(
      pattern,
      (_match: string, rest: string | undefined) =>
        placeholder + (rest ?? "").replaceAll("\\", "/")
    );
  }

  return normalized;
};

// SECTION: Fixture session and renderers

const unusedRuntime = (): never => {
  throw new Error("path-bytes report has no CLI runtime");
};

const fixtureGit: GitDeps["run"] = async (argv) => {
  await Promise.resolve();

  if (argv[1] === "ls-files") {
    return { exit: 0, stdout: "", stderr: "" };
  }

  // The test-cleanup pack classifies the open integration's diff: a HEAD past the opening base and one code path.
  if (argv[1] === "rev-parse") {
    return { exit: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
  }

  if (argv[1] === "diff" && argv.includes("--name-only")) {
    return { exit: 0, stdout: "src/fixture.ts\0", stderr: "" };
  }

  if (argv[1] === "diff") {
    return { exit: 1, stdout: PACK_FIXTURE.diff, stderr: "" };
  }

  throw new Error(`Unexpected Git call: ${argv.join(" ")}`);
};

// NOTE: the toolkit loads on demand, so the no-argument workload gate keeps its startup cost.
const loadToolkit = async () => {
  const [
    brief,
    lite,
    prompts,
    domainPrompt,
    artifacts,
    confirmations,
    state,
    entry,
  ] = await Promise.all([
    import("../skills/dispatch/scripts/toolkit/brief.ts"),
    import("../skills/dispatch/scripts/toolkit/fix-review-lite.ts"),
    import("../skills/dispatch/scripts/toolkit/prompts.ts"),
    import("../skills/dispatch/scripts/toolkit/domain/prompt.ts"),
    import("../skills/dispatch/scripts/toolkit/artifacts.ts"),
    import("../skills/dispatch/scripts/toolkit/confirmations.ts"),
    import("../skills/dispatch/scripts/toolkit/review-state.ts"),
    import("../skills/dispatch/scripts/dispatch.ts"),
  ]);

  return {
    brief,
    lite,
    prompts,
    domainPrompt,
    artifacts,
    confirmations,
    state,
    entry,
  };
};

type Toolkit = Awaited<ReturnType<typeof loadToolkit>>;

interface Pack {
  label: string;
  render: () => Promise<string> | string;
}

const writeJson = (file: string, value: unknown) => {
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
};

const json = (value: unknown) => ({ json: JSON.stringify(value) });

const writeLedger = (sessionDir: string, records: readonly object[]) => {
  fs.writeFileSync(
    path.join(sessionDir, "ledger.jsonl"),
    `${records
      .map((entry, index) =>
        JSON.stringify({
          seq: index + 1,
          at: PACK_FIXTURE.at,
          key: `record-${index + 1}`,
          by: "orchestrator",
          ...entry,
        })
      )
      .join("\n")}\n`
  );
};

// Each brief renderer writes its file under the session; the pack is that file as the actor reads it.
const briefFile = async (
  result: Promise<{ value: unknown }>,
  key: "path" | "briefPath"
) => {
  const { value } = await result;
  const file = isRecord(value) ? value[key] : undefined;

  if (typeof file !== "string") {
    throw new TypeError(`The renderer returned no ${key}`);
  }

  return fs.readFileSync(file, "utf-8");
};

// NOTE: renderers read `config.local.jsonc`, then `config.jsonc`, under the skill root. The first is git-ignored, so a checkout that holds it and a linked worktree that does not differed in the writer and explorer rows (119 B in the explorer rows). Pack rows render against this fixed config instead.
const FIXED_CONFIG = JSON.stringify({
  reasoning: {
    claude: {
      targets: [{ low: { model: "claude-haiku-5-5", effort: "high" } }],
    },
  },
  coding: {
    claude: {
      low: { model: "claude-haiku-5-5", effort: "high" },
      medium: { model: "claude-haiku-5-5", effort: "xhigh" },
      high: { model: "claude-sonnet-5-5", effort: "high" },
      max: { model: "claude-opus-5-5", effort: "medium" },
    },
  },
  utility: {
    claude: {
      model: "claude-haiku-5-5",
      effort: "medium",
      "context-limit": 150_000,
    },
  },
});

const isConfigFile = (name: string) =>
  CONFIG_CANDIDATES.some((candidate) => candidate === name);

/** Mirrors the skill tree without its config files and adds FIXED_CONFIG; directories link to the source instead of copying it. */
const mirrorSkillRoot = (source: string, target: string) => {
  fs.mkdirSync(target);

  for (const name of fs.readdirSync(source)) {
    if (isConfigFile(name)) {
      continue;
    }

    const from = path.join(source, name);
    const to = path.join(target, name);

    if (fs.statSync(from).isDirectory()) {
      fs.symlinkSync(from, to, "junction");
    } else {
      fs.copyFileSync(from, to);
    }
  }

  fs.writeFileSync(path.join(target, "config.jsonc"), FIXED_CONFIG);
};

/** Seeds the fixture session and repository, then lists each pack with the production renderer that builds it. */
const seedPacks = (
  fixtureRoot: string,
  skillRoot: string,
  kit: Toolkit,
  run: GitDeps["run"]
): Pack[] => {
  const fixture = PACK_FIXTURE;
  const repo = path.join(fixtureRoot, "repo");

  const manifest: Manifest = {
    schemaVersion: 1,
    folderName: "20260101T0000Z-path-bytes",
    sessionId: "path-bytes",
    safeSessionId: "path-bytes",
    repositoryRoot: repo,
    sessionTitle: "path-bytes fixture",
    createdAt: fixture.at,
    lastUsedAt: fixture.at,
    location: "workspace",
  };

  const session = path.join(fixtureRoot, manifest.folderName);
  const integration = path.join(fixtureRoot, "integration");
  const specPath = path.join(repo, fixture.specFile);
  const planPath = path.join(repo, fixture.planFile);
  const designPath = path.join(repo, fixture.designFile);
  const specHash = kit.artifacts.artifactHash("spec", fixture.spec);

  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(session, ".state/worktrees/integration"), {
    recursive: true,
  });
  // The verifier brief appends a record, which reads the manifest and needs the folder name to match.
  writeJson(path.join(session, "manifest.json"), manifest);
  fs.writeFileSync(specPath, fixture.spec);
  fs.writeFileSync(planPath, fixture.plan);

  // The fix-review-lite pack needs one completed plan round whose only finding is accepted.
  const review = kit.confirmations.reviewId("plan", planPath);
  const reviewDir = kit.state.reviewDirectory(session, review);
  const roundDir = kit.state.reviewRoundDirectory(reviewDir, 1);
  fs.mkdirSync(roundDir, { recursive: true });

  writeJson(kit.state.reviewRoundFile(roundDir), {
    artifactPath: planPath,
    spec: { path: specPath, hash: specHash },
  });

  writeJson(kit.state.reviewFindingsFile(roundDir), {
    findings: [
      {
        id: fixture.round.findingId,
        severity: fixture.round.severity,
        locus: fixture.round.locus,
        defect: fixture.round.defect,
        proposedFix: fixture.round.proposedFix,
      },
    ],
  });

  fs.writeFileSync(
    path.join(reviewDir, "round-1.input.md"),
    fixture.round.input
  );

  // The writer gate needs a confirmed spec, an approved plan, a level and an open launch.
  const planHash = kit.artifacts.artifactHash("plan", fixture.plan);

  const records = [
    { kind: "bind", data: { spec: fixture.specFile, plan: fixture.planFile } },
    {
      kind: "confirm",
      by: "user",
      quote: "Approved",
      data: { spec: specHash },
    },
    { kind: "level", data: { level: fixture.level } },
    {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "integration",
        base: fixture.commit,
        dest: { path: repo, branch: "main" },
      },
    },
    {
      kind: "approval",
      by: "user",
      quote: "Approved",
      data: { spec: specHash, plan: planHash },
    },
    {
      kind: "writer",
      data: {
        phase: "launched",
        task: fixture.task,
        path: `.state/worktrees/${fixture.task}-1`,
        base: {
          commit: fixture.commit,
          taskSection: `sha256:${"b".repeat(64)}`,
          seq: 1,
        },
      },
    },
    {
      kind: "ruling",
      data: {
        subject: `review:${review}:${fixture.round.findingId}`,
        ruling: "accepted",
        rationale: fixture.round.rationale,
        fix: "proposed",
      },
    },
  ];

  writeLedger(session, records);

  // The orchestrator row reads a design session whose ledger holds an approval, a completed increment and the seeded one.
  const designSession = path.join(fixtureRoot, "design-session");
  const { orchestrator } = BRIEF_GOLDEN_INPUTS;
  const walkthrough = path.join(repo, orchestrator.walkthroughFile);

  const designManifest: Manifest = {
    ...manifest,
    folderName: "design-session",
    sessionId: "path-bytes-design",
    safeSessionId: "path-bytes-design",
  };

  fs.mkdirSync(designSession);
  fs.mkdirSync(path.dirname(walkthrough), { recursive: true });
  fs.writeFileSync(walkthrough, "I01 done\n");
  fs.writeFileSync(
    path.join(repo, orchestrator.designFile),
    incrementDesignSource(orchestrator.rows)
  );

  for (const [id] of orchestrator.rows) {
    fs.mkdirSync(path.join(repo, goldenIncrementFolder(id)), {
      recursive: true,
    });
  }

  writeJson(path.join(designSession, "manifest.json"), designManifest);

  writeLedger(
    designSession,
    goldenDesignRecords({
      spec: specHash,
      design: kit.artifacts.artifactHash(
        "design",
        incrementDesignSource(orchestrator.rows)
      ),
    })
  );

  const deps: CliDeps = {
    delegate: unusedRuntime,
    modes: unusedRuntime,
    orchestrator: { platform: fixture.host, model: null },
    liveness: {},
    run,
    stdout: unusedRuntime,
    env: {},
    clock: () => Date.now(),
    sleep: unusedRuntime,
    pid: process.pid,
    host: "path-bytes",
    isAlive: () => true,
    skillRoot,
    hostOs: fixture.hostOs,
  };

  const context = (
    args: string[],
    values: HandlerContext["values"] = {}
  ): HandlerContext => ({ session, manifest, args, values, deps });

  const reviewContext = {
    skillRoot,
    spec: { path: specPath, hash: specHash },
    scope: fixture.review.scope,
    turnTarget: fixture.review.turnTarget,
    round: 1,
  };

  const { questions, objective } = fixture.explorer;

  // A map whose `outputPath` ends in `.spec.context.md` is pre-spec.
  const mapValues = () =>
    json({
      objective,
      questions,
      outputPath: path.join(fixtureRoot, fixture.explorer.mapFile),
    });

  const scopeValues = () =>
    json({
      objective,
      questions,
      outputPath: path.join(fixtureRoot, fixture.explorer.scopeMapFile),
    });

  return [
    {
      label: "host brief",
      render: () =>
        kit.entry.renderHostBrief(fixture.host, {
          skillRoot,
          hostOs: fixture.hostOs,
        }),
    },
    {
      label: "writer brief (no RED capture)",
      render: async () =>
        await briefFile(kit.brief.renderBrief(context([fixture.task])), "path"),
    },
    {
      label: "increment orchestrator brief",
      render: async () =>
        await briefFile(
          kit.brief.renderOrchestratorBrief({
            ...context([], {
              increment: orchestrator.increment,
              "parent-model-effort": orchestrator.parentModelEffort,
            }),
            session: designSession,
            manifest: designManifest,
          }),
          "briefPath"
        ),
    },
    {
      label: "explorer brief (pre-spec map)",
      render: async () =>
        await briefFile(
          kit.brief.renderExplorerBrief(context([], mapValues())),
          "briefPath"
        ),
    },
    {
      label: "explorer brief (scope map)",
      render: async () =>
        await briefFile(
          kit.brief.renderExplorerBrief(context([], scopeValues())),
          "briefPath"
        ),
    },
    {
      label: "explorer brief (research)",
      render: async () =>
        await briefFile(
          kit.brief.renderExplorerBrief(
            context([], json({ objective, questions }))
          ),
          "briefPath"
        ),
    },
    {
      label: "test-cleanup brief",
      render: async () =>
        await briefFile(
          kit.brief.renderTestCleanupBrief(
            context(
              [],
              json({ base: fixture.commit, integrationPath: integration })
            )
          ),
          "briefPath"
        ),
    },
    {
      label: "verifier brief",
      render: async () =>
        await briefFile(
          kit.brief.renderVerifierBrief(
            context(
              [],
              json({
                checkoutPath: integration,
                base: fixture.commit,
                specPath,
                cycle: "1",
                focus: fixture.verifier.focus,
              })
            )
          ),
          "briefPath"
        ),
    },
    {
      label: "fix-review-lite brief",
      render: async () =>
        await briefFile(
          kit.lite.renderFixReviewLiteBrief(context([planPath])),
          "briefPath"
        ),
    },
    {
      label: "review prompt (code)",
      render: () =>
        kit.prompts.reviewPrompt("code", {
          ...reviewContext,
          artifact: "integration",
          planPath,
          taskSummary: fixture.review.taskSummary,
        }),
    },
    {
      label: "review prompt (plan)",
      render: () =>
        kit.prompts.reviewPrompt("plan", {
          ...reviewContext,
          artifact: planPath,
        }),
    },
    {
      label: "review prompt (design)",
      render: () =>
        kit.prompts.reviewPrompt("design", {
          ...reviewContext,
          artifact: designPath,
        }),
    },
    {
      label: "delegate prompt",
      render: () =>
        kit.domainPrompt.delegatePrompt(
          fixture.delegate.question,
          fixture.delegate.context
        ),
    },
  ];
};

/** One message per ceiling a row exceeds, and one per ceiling whose row is absent. */
export const checkPackCeilings = (
  rows: readonly PackRow[],
  ceilings: readonly PackCeiling[] = PACK_CEILINGS
) =>
  ceilings.flatMap(({ label, portable }) => {
    const row = rows.find((candidate) => candidate.label === label);

    if (row === undefined) {
      return [`${label}: no such pack row`];
    }

    return row.portable > portable
      ? [
          `${label} grew to ${row.portable} portable bytes above ceiling ${portable}`,
        ]
      : [];
  });

const failureReason = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Renders every actor pack in a throwaway fixture session and removes it, even when a render fails. */
export const renderPackRows = async (options: ReportOptions = {}) => {
  const created = fs.mkdtempSync(
    path.join(options.fixtureParent ?? os.tmpdir(), "path-bytes-fixture-")
  );

  try {
    // NOTE: the real path matches the paths the renderers resolve (Windows short names, macOS /var).
    const fixtureRoot = fs.realpathSync.native(created);
    const kit = await loadToolkit();
    const skillRoot = path.join(fixtureRoot, "skill");
    mirrorSkillRoot(options.skillRoot ?? SKILL_ROOT, skillRoot);

    const packs = seedPacks(
      fixtureRoot,
      skillRoot,
      kit,
      options.run ?? fixtureGit
    );

    const roots = [...new Set([fixtureRoot, created])].map((root) => ({
      root,
      placeholder: "<fixture>",
    }));

    roots.push({ root: skillRoot, placeholder: "<skill-root>" });

    for (const [dir, placeholder] of [
      [SKILL_ROOT, "<skill-root>"],
      [REPO_ROOT, "<repo-root>"],
    ] as const) {
      for (const root of new Set([dir, fs.realpathSync.native(dir)])) {
        roots.push({ root, placeholder });
      }
    }

    const rows: PackRow[] = [];

    for (const { label, render } of packs) {
      let text: string;

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- packs render in order: they share one session ledger and briefs folder.
        text = await render();
      } catch (error) {
        throw new Error(`${label}: ${failureReason(error)}`, { cause: error });
      }

      rows.push({
        label,
        text,
        rendered: Buffer.byteLength(text),
        portable: Buffer.byteLength(portableText(text, roots)),
      });
    }

    return rows;
  } finally {
    fs.rmSync(created, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
};

const outputOf = ({ stdout, stderr }: ReportOptions): Output => ({
  stdout: stdout ?? PROCESS_OUTPUT.stdout,
  stderr: stderr ?? PROCESS_OUTPUT.stderr,
});

/** Prints the fixture identity, per-verb reading, actor-pack bytes and static call sequences; resolves to the exit code. */
export const report = async (options: ReportOptions = {}) => {
  const io = outputOf(options);
  let rows: PackRow[];

  try {
    rows = await renderPackRows(options);
  } catch (error) {
    io.stderr(`${failureReason(error)}\n`);

    return 1;
  }

  const figures: Partial<Record<PathName, Figures>> = {};
  measureManifest(readSkillFile, undefined, io, figures);

  const misses = checkPackCeilings(rows, options.ceilings);

  io.stdout(
    [
      fixtureIdentity(),
      "",
      "Per-verb mandatory reading (after model, bytes)",
      formatReport(figures),
      "Actor packs (static fixture; rendered = raw UTF-8 bytes the actor receives; portable = paths and line endings normalized)",
      ...rows.map(
        ({ label, rendered, portable }) =>
          `${label}: ${rendered} rendered, ${portable} portable`
      ),
      "",
      "Static toolkit-call sequences (static; observed counts come from diagnostics render)",
      ...sequenceLines(),
      "",
    ].join("\n")
  );

  for (const miss of misses) {
    io.stderr(`${miss}\n`);
  }

  return misses.length ? 1 : 0;
};

/** Runs `--report`, or one of the synchronous forms through `main`. */
export const cli = async (
  args: string[] = process.argv.slice(2),
  options: ReportOptions = {}
) =>
  args.length === 1 && args[0] === "--report"
    ? await report(options)
    : main(args, undefined, undefined, outputOf(options));

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = await cli();
}
