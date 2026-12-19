import path from "node:path";

import { GRADES } from "./claim-table.ts";
import type { ClaimRow } from "./claim-table.ts";
import type { CoverageState } from "./coverage.ts";
import { formatDuration } from "./domain/diagnostics-types.ts";
import {
  RESOLUTION_HEADING,
  RESOLUTION_TITLE,
} from "./domain/document-lint.ts";
import { foldDetails, headingSlug } from "./domain/markdown-structure.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import {
  cell,
  line,
  neutralizeComments,
  plural,
  stripControls,
} from "./domain/sanitize.ts";
import { criterionStatusCounts } from "./evidence.ts";
import type { CriterionStatus } from "./evidence.ts";
import type { ProofView } from "./proof-view.ts";
import type { ReviewFix } from "./records.ts";
import { renderFindingsSection } from "./review-findings.ts";
import type { ReviewRow, RoundLink } from "./review-findings.ts";

type Status = CriterionStatus;

interface Owner {
  id: string;
  title: string;
}

export interface ReviewFixReport {
  commit: string;
  reason: string;
  metadata: ReviewFix;
  status: "re-reviewed" | "verified but not re-reviewed" | "not verified";
  paths: string[];
  verification?: {
    tree: string;
    criteria: string[];
    contract: string[];
  };
}

/** Plan checks paired with their criterion states, so an unrun suite never reads as executed. */
export interface VerificationContext {
  seams: readonly string[];
  executedChecks: readonly string[];
  waivedChecks: readonly string[];
  inspectedChecks: readonly string[];
  declaredUnrunChecks: readonly string[];
}

const VERIFICATION_TITLE = "Verification & Runtime Proof";

export interface WalkthroughView {
  title: string;
  specPath: string;
  specHash: string;
  planPath: string;
  planHash?: string;
  repositoryRoot?: string;
  designPath?: string;
  designHash?: string;
  risk?: string;
  /** The plan `Risk` text after the tier and an em dash. */
  riskReason?: string;
  verificationContext?: VerificationContext;
  delivered: {
    integrated: number;
    total: number;
    source: string | null;
    /** The caller commit that holds the delivered content; for a no-op, the commit that already did. */
    commit: string | null;
    noop: boolean;
    branch: string;
    ref: string;
  } | null;
  glance?: { what: string; how?: string; visuals?: string } | null;
  /** Parent-design visuals used only when the bound plan has no At a Glance visuals. */
  visuals?: string;
  focus?: {
    bullets?: readonly { text: string; evidence: string }[];
    visual?: string;
  } | null;
  tasks?: readonly {
    id: string;
    title: string;
    outcome: string;
    behaviour?: readonly string[];
  }[];
  statuses: readonly Status[];
  changes: readonly {
    action: "NEW" | "MODIFY" | "DELETE";
    path: string;
    owners: readonly Owner[];
  }[];
  edits: readonly {
    seq: number;
    artifact: string;
    class: string;
    rationale: string;
    diffRef: string;
    affects: readonly string[];
  }[];
  unplannedPaths: readonly string[];
  openEscalations: readonly { id: string; summary: string }[];
  deferredRulings: readonly { review: string; finding: string }[];
  deferredEscalations: readonly { id: string; summary: string }[];
  userRecords: readonly {
    seq: number;
    kind: string;
    summary: string;
    quote: string;
  }[];
  reviewRows: readonly ReviewRow[];
  reviewRounds: readonly RoundLink[];
  reviewFixes?: readonly ReviewFixReport[];
  coverage?: CoverageState | "unreadable";
  runtimeProof?: ProofView;
  testCleanup?: {
    from: string;
    deleted: number;
    merged: number;
  };
}

const code = (value: string) => {
  const text = line(value);

  const delimiter = "`".repeat(
    Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length)) + 1
  );

  return `${delimiter}${text}${delimiter}`;
};

// Escaped comment openers are inert, so keep Mermaid arrows and similar `-->` text intact.
const visualLine = (value: string) =>
  neutralizeComments(value).replaceAll("--&gt;", "-->");

const markdownLines = (value: string) =>
  value
    .replaceAll(/\r\n?/gu, "\n")
    .replaceAll(/^(?:\n)+|(?:\n)+$/gu, "")
    .split("\n")
    .map(visualLine);

const hashPrefix = (value: string | undefined) => {
  if (value === undefined || value === "" || value === "unavailable") {
    return "unavailable";
  }

  const hex = value.replace(/^sha256:/u, "");

  return `sha256:${hex.slice(0, 12)}`;
};

// SECTION: proof section
// Record-derived text is plain text: it adds no image, Markdown link or HTML element.
const plain = (value: unknown) =>
  line(
    // oxlint-disable-next-line typescript/no-base-to-string -- renderer input is a scalar string or nullish; String renders its scalar text.
    stripControls(String(value ?? "")).replaceAll(
      /[\\`*_[\]!<>&~]/gu,
      String.raw`\$&`
    )
  );

// Record-derived code text drops terminal controls like plain text; other sections keep `code` as is.
const proofCode = (value: string) => code(stripControls(value));

const cellText = (text: string) => text.replaceAll("|", String.raw`\|`);

const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|svg)$/iu;
const HTTPS_ENTRY = /^https:\/\//iu;

// oxlint-disable-next-line eslint/no-control-regex -- C0, DEL and C1 controls are escaped too, so a stored URL cannot break the Markdown destination.
const HTTPS_UNSAFE = /[\u0000-\u001F\u007F-\u009F()<>|\\]/gu;

// UTF-8 escapes for characters encodeURIComponent encodes, so a decoded destination equals the stored text.
const percentEncode = (text: string, unsafe: RegExp) =>
  text.replaceAll(unsafe, (char) => {
    const encoded = encodeURIComponent(char);

    return encoded === char
      ? `%${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`
      : encoded;
  });

// encodeURIComponent throws on a lone surrogate, which a stored path can hold.
const LONE_SURROGATE = /[\uD800-\uDFFF]/gu;

// A session path encodes per segment; an HTTPS entry keeps its text, so the decoded destination equals the stored URL.
const destination = (entry: string) =>
  HTTPS_ENTRY.test(entry)
    ? percentEncode(entry, HTTPS_UNSAFE).replaceAll("&", "&amp;")
    : entry
        .split("/")
        .map((segment) =>
          percentEncode(
            encodeURIComponent(segment.replaceAll(LONE_SURROGATE, "\uFFFD")),
            /[!'()*]/gu
          )
        )
        .join("/");

const link = (entry: string, label: string, image = false) =>
  `${image ? "!" : ""}[${plain(label)}](${destination(entry)})`;

// A relative focus path may end in a `#fragment`, which stays a fragment; only the path part encodes per segment.
const focusLink = (entry: string) => {
  const hash = HTTPS_ENTRY.test(entry) ? -1 : entry.indexOf("#");

  return hash < 0
    ? link(entry, entry)
    : `[${plain(entry)}](${destination(entry.slice(0, hash))}#${percentEncode(entry.slice(hash + 1), HTTPS_UNSAFE)})`;
};

// Only a session path embeds as an image; an HTTPS entry stays a link.
const embedsImage = (entry: string) =>
  !HTTPS_ENTRY.test(entry) && IMAGE_EXTENSION.test(entry);

const evidenceLink = (entry: string, embed = false) =>
  link(
    entry,
    HTTPS_ENTRY.test(entry) ? entry : (entry.split("/").at(-1) ?? entry),
    embed && embedsImage(entry)
  );

const claimDetail = (row: ClaimRow) => {
  if (row.grade === "observed" || row.grade === "tested") {
    const detail = [row.action, row.observed]
      .filter((part) => part !== undefined && part !== "")
      .join(" → ");

    // A tested row proves by the check output it cites, so the detail names that output.
    return detail === "" && row.grade === "tested"
      ? `ran ${row.evidence.map((entry) => entry.split("/").at(-1)).join(", ")}`
      : detail;
  }

  if (row.grade === "not proved") {
    return row.reason;
  }

  return row.grade === "failed" ? row.issue : "";
};

const claimTable = (rows: readonly ClaimRow[]) => [
  "| ID | REQ | Claim | Grade | Detail | Cycle | Evidence | Source |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map(
    (row) =>
      `| ${[
        cellText(plain(row.id)),
        cellText(plain(row.req)),
        cellText(plain(row.claim)),
        cellText(plain(row.grade)),
        cellText(plain(claimDetail(row))),
        row.cycle,
        row.evidence.map((entry) => cellText(evidenceLink(entry))).join(" "),
        row.source.map((entry) => cellText(proofCode(entry))).join(" "),
      ].join(" | ")} |`
  ),
];

const gradeCounts = (rows: readonly ClaimRow[]) =>
  GRADES.flatMap((grade) => {
    const count = rows.filter((row) => row.grade === grade).length;

    // The count line always names the unproved and failed tallies, so a zero reads as a result.
    return count || grade === "not proved" || grade === "failed"
      ? [`${grade} ${count}`]
      : [];
  }).join(" · ");

const claimBlock = (rows: readonly ClaimRow[]) =>
  foldDetails(
    `Claims (${rows.length})`,
    claimTable(rows),
    rows.some((row) => row.grade === "failed")
  );

const bulletList = (label: string, items: readonly string[]) =>
  items.length
    ? [`- **${label}:**`, ...items.map((item) => `  - ${item}`)]
    : [];

const fixState = (fix: ProofView["fixes"][number]) => {
  if (fix.state === "re-checked") {
    return `re-checked in cycle ${fix.cycle}`;
  }

  return fix.state === "unaddressed"
    ? "unaddressed"
    : `unaffected: ${plain(fix.rationale)}`;
};

// Record text often ends in a sentence mark; one is added only when missing.
const sentence = (value: unknown) => plain(value).replace(/(?<![.!?])$/u, ".");

const concernText = (concern: ProofView["concerns"][number]) =>
  `${plain(concern.id)} (cycle ${concern.cycle}): ${sentence(concern.questions)} Evidence: ${sentence(concern.evidence)} Alternative: ${sentence(concern.alternative)} Disposition: ${
    concern.disposition
      ? `${plain(concern.disposition.ruling)} — ${plain(concern.disposition.rationale)}`
      : "none"
  }`;

const claimIssue = (row: ClaimRow) =>
  `${plain(row.id)} (${plain(row.req)}): ${plain(row.claim)} — ${plain(claimDetail(row))}`;

// A fold with its leading blank line, or nothing when there is no body to fold.
const fold = (summary: string, body: readonly string[]) =>
  body.length ? ["", ...foldDetails(summary, body)] : [];

/** True when the proof still holds a failed or unproved claim, an open re-check, an unresolved concern or an unaddressed fix. */
const proofHasOpenItems = (proof: ProofView | undefined) =>
  proof !== undefined &&
  (proof.rows.some(
    (row) => row.grade === "failed" || row.grade === "not proved"
  ) ||
    proof.rechecks.length > 0 ||
    proof.concerns.some((concern) => !concern.disposition) ||
    proof.fixes.some((fix) => fix.state === "unaddressed"));

const codeList = (items: readonly string[]) => items.map(proofCode).join(" · ");

// A plain-language account of the checks and claims behind the verdict, for a reader who ran none of them.
const testedLines = (
  proof: ProofView | undefined,
  context: VerificationContext | undefined
) => {
  const lines: string[] = [];

  if (context) {
    lines.push(
      `  - Checks run (${context.executedChecks.length}): ${context.executedChecks.length ? codeList(context.executedChecks) : "none"}`
    );

    if (context.waivedChecks.length) {
      lines.push(
        `  - Waived by the user, not passing (${context.waivedChecks.length}): ${codeList(context.waivedChecks)}`
      );
    }

    if (context.inspectedChecks.length) {
      lines.push(
        `  - Orchestrator inspection, no command run (${context.inspectedChecks.length}): ${codeList(context.inspectedChecks)}`
      );
    }

    if (context.declaredUnrunChecks.length) {
      lines.push(
        `  - Declared but not run (${context.declaredUnrunChecks.length}): ${codeList(context.declaredUnrunChecks)}`
      );
    }

    if (context.seams.length) {
      lines.push(`  - Test seams: ${context.seams.map(line).join("; ")}`);
    }
  }

  if (proof) {
    lines.push(
      proof.rows.length
        ? `  - Runtime claims (${proof.rows.length}): ${gradeCounts(proof.rows)}`
        : "  - Runtime claims: none recorded",
      `  - Coverage limits: ${proof.limits.length ? `${proof.limits.length} recorded, see Limits & warnings` : "none"}`
    );
  }

  return lines.length ? ["- **How it was tested:**", ...lines] : [];
};

// SECTION: shared proof body
/**
 * The section body of one proof view; the walkthrough and the summary file share it.
 * Only exceptions stay visible; passing detail folds. `foldMetadata` folds the raw record fields (HEAD, Spec, reports, Cycles); the summary file keeps them inline.
 * `verificationContext` adds the plan checks; without it the body claims no automated check.
 */
// oxlint-disable-next-line eslint/complexity -- one branch per proof field that is visible or folded.
const proofSection = (
  proof: ProofView,
  {
    foldMetadata = false,
    verificationContext,
  }: { foldMetadata?: boolean; verificationContext?: VerificationContext } = {}
) => {
  const folded: string[] = [];

  const meta = (lines: string[]) =>
    foldMetadata ? (folded.push(...lines), []) : lines;

  const resolved = proof.concerns.filter((concern) => concern.disposition);
  const open = proof.concerns.filter((concern) => !concern.disposition);

  // Unaddressed fixes lead the fold, because a reader opening it is looking for what still lacks proof.
  const fixes = [
    ...proof.fixes
      .toSorted(
        (a, b) =>
          Number(b.state === "unaddressed") - Number(a.state === "unaddressed")
      )
      .map(
        (fix) =>
          `- Fix ${proofCode(fix.commit)}: ${plain(fix.reason)} — ${fixState(fix)}`
      ),
    ...proof.laterNoOps.map(
      (record) => `- No-op, cycle ${record.cycle}: ${plain(record.reason)}`
    ),
  ];

  const screenshots = proof.rows.flatMap((row) =>
    row.evidence
      .filter(embedsImage)
      .map((entry) => `- ${plain(row.id)}: ${evidenceLink(entry, true)}`)
  );

  const warnings = [
    ...proof.limits.map(
      (limit) => `- Limit, cycle ${limit.cycle}: ${plain(limit.text)}`
    ),
    ...proof.warnings.map((warning) => `- Warning: ${plain(warning)}`),
  ];

  return [
    `- **Outcome:** ${plain(proof.outcome)} (cycle ${proof.cycle})`,
    ...meta([
      `- **HEAD:** ${proofCode(proof.head)}${proof.dirty === true ? " plus uncommitted changes" : ""}`,
    ]),
    `- **Reason:** ${plain(proof.reason)}`,
    ...meta([
      ...(proof.spec
        ? [
            `- **Spec:** ${proofCode(proof.spec.path)}${proof.spec.hash === undefined ? "" : ` · ${hashPrefix(proof.spec.hash)}`}`,
          ]
        : []),
      ...(proof.report === undefined
        ? []
        : [`- **Report:** ${link(proof.report, proof.report)}`]),
      ...bulletList(
        "Reports",
        proof.reports.map((report) => link(report, report))
      ),
    ]),
    ...meta(
      proof.cycles.length
        ? [
            "- **Cycles:**",
            ...proof.cycles.map(
              ({ cycle, span, verifiers, briefs }) =>
                `  - cycle ${cycle}: ${typeof span === "string" ? span : formatDuration(span.ms)} · reports returned ${verifiers} · briefs rendered ${briefs}`
            ),
          ]
        : []
    ),
    ...testedLines(proof, verificationContext),
    ...bulletList(
      "Failed claims",
      proof.rows.filter((row) => row.grade === "failed").map(claimIssue)
    ),
    ...bulletList(
      "Re-check open",
      proof.rechecks.map(
        ({ cycle, head, reason }) =>
          `cycle ${cycle} at ${proofCode(head)}: ${plain(reason)}`
      )
    ),
    ...bulletList("Unresolved concerns", open.map(concernText)),
    ...(proof.rows.length ? ["", ...claimBlock(proof.rows)] : []),
    ...fold(`Evidence screenshots (${screenshots.length})`, screenshots),
    ...fold("Limits & warnings", warnings),
    ...fold(
      "Concerns",
      resolved.map((concern) => `- ${concernText(concern)}`)
    ),
    ...fold("Fixes & no-ops", fixes),
    ...fold("Run metadata", folded),
    ...fold(
      `Artifacts (${proof.artifacts.length})`,
      proof.artifacts.map((artifact) => `- ${link(artifact, artifact)}`)
    ),
  ];
};

/** The standalone file for records of another tree; it claims no automated check unless the caller passes the plan checks. */
export const renderVerificationSummary = (
  proof: ProofView,
  verificationContext?: VerificationContext
) =>
  `${[
    "# Verification summary",
    "",
    "- **Target:** other tree (working tree or named revision)",
    ...proofSection(proof, {
      ...(verificationContext && { verificationContext }),
    }),
  ].join("\n")}\n`;

const reviewFixFindings = (fix: ReviewFixReport) =>
  fix.metadata.findings.length
    ? fix.metadata.findings.map(line).join(", ")
    : line(fix.commit).slice(0, 12);

const statusTable = (statuses: readonly Status[], state: Status["state"]) => {
  const rows = statuses.filter((row) => row.state === state);

  if (!rows.length) {
    return ["None."];
  }

  const out = ["| SC | Evidence |", "| --- | --- |"];

  for (const row of rows) {
    let evidence = "no eligible evidence";

    if (row.state === "verified") {
      evidence = row.evidence ?? "verified evidence";
    }

    out.push(`| ${cell(row.criterion)} | ${cell(evidence)} |`);
  }

  return out;
};

const exceptionSection = (
  statuses: readonly Status[],
  state: Extract<Status["state"], "inspected" | "manual" | "waived" | "missing">
) => {
  const rows = statuses.filter((row) => row.state === state);

  if (!rows.length) {
    return [];
  }

  const title = state.charAt(0).toUpperCase() + state.slice(1);

  const details = rows.flatMap((row) => {
    if (row.state === "inspected") {
      return [
        `${cell(row.criterion)} · Orchestrator ruling: ${cell(row.evidence ?? "no rationale recorded")}`,
      ];
    }

    if (row.state === "manual") {
      return [
        `${cell(row.criterion)} · User evidence: ${cell(row.evidence ?? "not supplied")}; quote: ${cell(row.quote ?? "")}`,
      ];
    }

    // Every command row holds the same plan commands, so the `contract` row alone lists them once with the user's words; a `check` criterion points to it.
    const waived =
      row.criterion === "contract"
        ? (row.waived ?? []).map(
            (item) =>
              `${cell(row.criterion)} · ${cell(item.command)} · Reason: ${cell(item.reason ?? "")}; quote: ${cell(item.quote ?? "")}`
          )
        : [];

    if (row.state === "waived" && row.waived) {
      return waived.length > 0
        ? waived
        : [`${cell(row.criterion)} · Waived commands; see contract`];
    }

    if (row.state === "waived") {
      return [
        `${cell(row.criterion)} · Reason: ${cell(row.reason ?? "")}; quote: ${cell(row.quote ?? "")}`,
      ];
    }

    return [
      `${cell(row.criterion)} · ${
        row.commands
          ? `No pass or waiver${row.criterion === "contract" ? `: ${row.commands.map(cell).join(", ")}` : "; see contract"}`
          : cell(row.reason ?? "no eligible evidence")
      }`,
      ...waived,
    ];
  });

  return bulletList(`${title} (${rows.length})`, details);
};

// oxlint-disable-next-line eslint/complexity -- focus branches per escalation bucket, review-row state, and fix presence.
const reviewFocus = (view: WalkthroughView) => {
  const tier = view.risk ?? "low";
  const attention: string[] = [];

  for (const item of view.openEscalations) {
    attention.push(
      `- Open escalation ${line(item.id)} — see Deviations & Follow-ups`
    );
  }

  for (const item of view.deferredRulings) {
    attention.push(
      `- Deferred finding ${line(item.review)}:${line(item.finding)} — see Deviations & Follow-ups`
    );
  }

  for (const item of view.deferredEscalations) {
    attention.push(
      `- Deferred escalation ${line(item.id)} — see Deviations & Follow-ups`
    );
  }

  for (const row of view.reviewRows) {
    if (row.ruling === null) {
      attention.push(
        `- Open finding ${line(row.review)}:${line(row.id)} (${line(row.severity)}) — see ${RESOLUTION_TITLE}`
      );
    }
  }

  // An inspection satisfies its criterion, so it adds a line but never ends the delivery-matched statement.
  const inspections: string[] = [];

  for (const row of view.statuses) {
    if (row.state === "verified") {
      continue;
    }

    if (row.state === "inspected") {
      inspections.push(
        `- Orchestrator inspection of criterion ${line(row.criterion)} — see ${VERIFICATION_TITLE}`
      );
      continue;
    }

    const label = row.state.charAt(0).toUpperCase() + row.state.slice(1);
    attention.push(
      `- ${label} criterion ${line(row.criterion)} — see ${VERIFICATION_TITLE}`
    );
  }

  const proof = view.runtimeProof;
  const see = ` — see ${VERIFICATION_TITLE}`;

  for (const row of proof?.rows ?? []) {
    if (row.grade === "failed" || row.grade === "not proved") {
      const label = row.grade === "failed" ? "Failed" : "Unproved";
      attention.push(`- ${label} claim ${line(row.id)}${see}`);
    }
  }

  for (const concern of proof?.concerns ?? []) {
    if (!concern.disposition) {
      attention.push(`- Unresolved concern ${line(concern.id)}${see}`);
    }
  }

  for (const recheck of proof?.rechecks ?? []) {
    attention.push(`- Open re-check of cycle ${recheck.cycle}${see}`);
  }

  for (const fix of proof?.fixes ?? []) {
    if (fix.state === "unaddressed") {
      attention.push(
        `- Unaddressed fix ${line(fix.commit).slice(0, 12)}${see}`
      );
    }
  }

  if (proof !== undefined && proof.limits.length > 0) {
    attention.push(`- Runtime limits recorded (${proof.limits.length})${see}`);
  }

  for (const fix of view.reviewFixes ?? []) {
    if (fix.status !== "re-reviewed") {
      attention.push(
        `- Review fix ${reviewFixFindings(fix)}: ${fix.status} — see Deviations & Follow-ups`
      );
    }
  }

  for (const file of view.unplannedPaths) {
    attention.push(
      `- Unplanned path ${line(file)} — see Deviations & Follow-ups`
    );
  }

  for (const row of view.reviewRows) {
    if (
      row.ruling === "rejected" &&
      (row.severity === "MUST" || row.severity === "SHOULD")
    ) {
      attention.push(
        `- Rejected ${line(row.severity)} finding ${line(row.review)}:${line(row.id)} — see ${RESOLUTION_TITLE}`
      );
    }
  }

  for (const row of view.reviewRows) {
    if (row.downgradedFrom !== undefined && row.downgradedFrom !== "") {
      attention.push(
        `- Downgraded finding ${line(row.review)}:${line(row.id)} (${line(row.downgradedFrom)} to ${line(row.severity)}) — see ${RESOLUTION_TITLE}`
      );
    }
  }

  for (const edit of view.edits) {
    if (!["intent", "dependency", "discard"].includes(edit.class)) {
      continue;
    }

    let artifact: string;

    if (edit.artifact === "plan") {
      artifact = "Plan";
    } else if (edit.artifact === "design") {
      artifact = "Design";
    } else {
      artifact = line(edit.artifact);
    }

    attention.push(
      `- ${artifact} edit (${line(edit.class)}) seq ${edit.seq} — see Deviations & Follow-ups`
    );
  }

  const reason = line(view.riskReason) ? ` — ${line(view.riskReason)}` : "";
  const head = `- **Merge risk:** ${tier}${reason}`;

  const lines = attention.length
    ? [head, ...attention.map((item) => `  ${item}`)]
    : [
        `${head} · Delivery matched the plan and all criteria are ${inspections.length ? "satisfied" : "verified"}.`,
      ];

  lines.push(...inspections.map((item) => `  ${item}`));

  for (const bullet of view.focus?.bullets ?? []) {
    lines.push(
      `- ${line(bullet.text)} — Evidence: ${focusLink(bullet.evidence)}`
    );
  }

  return lines;
};

const coverageLines = (state: WalkthroughView["coverage"]) => {
  if (state === undefined) {
    return [];
  }

  const lines =
    state === "unreadable"
      ? ["- Coverage state unreadable"]
      : [
          ...(state.open.length
            ? [
                `- Open coverage slots: ${state.open.map(line).join(", ")}${state.decision === "majority" ? `; reduced coverage accepted under the majority rule (${state.completed.length} of ${state.targets.length} target slots completed)` : ""}`,
              ]
            : []),
          ...state.overridden.map(
            (item) =>
              `- Coverage override: ${line(item.slot)} at seq ${item.seq}; user quote: ${line(item.quote)}`
          ),
          ...(state.coverageRounds.length
            ? [`- Coverage rounds: ${state.coverageRounds.join(", ")}`]
            : []),
        ];

  return lines;
};

// oxlint-disable-next-line eslint/complexity -- walkthrough branches per delivered state, glance visuals, and criterion counts.
export const renderWalkthrough = (view: WalkthroughView, fromDir = ".") => {
  const { statuses } = view;
  const criteria = statuses.filter((row) => row.criterion !== "contract");

  const { verified, inspected, manual, waived, missing } =
    criterionStatusCounts(criteria);

  const satisfied = verified + inspected + manual + waived;

  const added = view.changes.filter((change) => change.action === "NEW").length;

  const modified = view.changes.filter(
    (change) => change.action === "MODIFY"
  ).length;

  const deleted = view.changes.filter(
    (change) => change.action === "DELETE"
  ).length;

  const changeSummary = `${plural(view.changes.length, "file")} (${added} new · ${modified} modified · ${deleted} deleted)`;

  const openReviews = view.reviewRows.filter(
    (row) => row.ruling === null
  ).length;

  const deferredFollowUps =
    view.deferredRulings.length + view.deferredEscalations.length;

  let delivery = "not delivered";

  if (view.delivered?.source === null) {
    delivery = `not delivered (${view.delivered.integrated}/${view.delivered.total} tasks integrated)`;
  } else if (view.delivered) {
    delivery = `${line(view.delivered.branch)} · ${line(view.delivered.commit).slice(0, 12)}`;
  }

  const exceptionCount =
    statuses.filter(
      (row) => row.state !== "verified" && row.state !== "inspected"
    ).length + Number(proofHasOpenItems(view.runtimeProof));

  const href = (artifact: string) =>
    toPosixPath(
      path.relative(
        fromDir,
        path.resolve(view.repositoryRoot ?? fromDir, artifact)
      )
    );

  const planHref = href(view.planPath);

  const replacement =
    view.focus?.visual !== undefined && view.focus.visual.trim() !== ""
      ? view.focus.visual
      : "";

  let plannedVisual = "";

  if (view.glance?.visuals !== undefined && view.glance?.visuals !== "") {
    plannedVisual = `See [plan visuals](${planHref}#at-a-glance).`;
  } else if (
    view.visuals !== undefined &&
    view.visuals !== "" &&
    view.designPath !== undefined &&
    view.designPath !== ""
  ) {
    plannedVisual = `See [design visuals](${href(view.designPath)}#at-a-glance).`;
  }

  const out = [
    `# ${line(view.title)}`,
    "",
    "## At a Glance",
    "",
    ...(line(view.glance?.what)
      ? [`- **What:** ${line(view.glance?.what)}`]
      : []),
    `- **Delivery:** ${delivery}`,
    `- **Artifacts:** [spec](${href(view.specPath)}) · [plan](${planHref})${view.designPath !== undefined && view.designPath !== "" ? ` · [design](${href(view.designPath)})` : ""}`,
    `- **Summary:** ${satisfied}/${criteria.length} criteria satisfied · ${plural(view.changes.length, "file")} changed · ${plural(openReviews, "open finding")} · ${plural(deferredFollowUps, "deferred follow-up")}`,
    "",
    ...foldDetails("Detailed counts", [
      `- **Counts:** ${satisfied}/${criteria.length} criteria (verified ${verified}${inspected > 0 ? ` · inspected ${inspected}` : ""} · manual ${manual} · waived ${waived} · missing ${missing}); ${changeSummary}; ${plural(view.edits.length, "recorded edit")}; ${plural(view.unplannedPaths.length, "unplanned path")}; ${plural(view.openEscalations.length, "open escalation")}; ${plural(view.deferredRulings.length, "deferred ruling")}; ${plural(view.deferredEscalations.length, "deferred escalation")}; ${plural(view.reviewRows.length, "finding")} (${openReviews} open)`,
    ]),
    "",
    "## Review Focus",
    "",
    ...reviewFocus(view),
    "",
    ...(replacement !== "" || plannedVisual !== ""
      ? [
          "## Visuals",
          "",
          ...(replacement ? markdownLines(replacement) : [plannedVisual]),
          "",
        ]
      : []),
    "## Behaviour Changes",
    "",
  ];

  const tasks = view.tasks ?? [];

  const actionLabel: Record<
    WalkthroughView["changes"][number]["action"],
    string
  > = {
    NEW: "created",
    MODIFY: "modified",
    DELETE: "deleted",
  };

  const changeLine = (change: WalkthroughView["changes"][number]) =>
    `  - ${code(change.path)} · ${actionLabel[change.action]}`;

  const taskIds = new Set(tasks.map((task) => task.id));

  const ownedBy = (task: { id: string }) =>
    view.changes.filter((change) =>
      change.owners.some((owner) => owner.id === task.id)
    );

  const unplannedChanges = view.changes.filter(
    (change) => !change.owners.some((owner) => taskIds.has(owner.id))
  );

  const groups = [
    ...tasks.map((task) => ({
      label: `${line(task.id)} — ${line(task.title)}`,
      changes: ownedBy(task),
    })),
    { label: "Unplanned changes", changes: unplannedChanges },
  ].filter((group) => group.changes.length);

  if (!tasks.length && !view.changes.length) {
    out.push("None.", "");
  }

  if (tasks.length) {
    out.push(
      "| Task | Outcome | Files |",
      "| --- | --- | --- |",
      ...tasks.map(
        (task) =>
          `| [${cell(`${task.id} — ${task.title}`)}](${planHref}#${headingSlug(`${line(task.id)} — ${line(task.title)}`)}) | ${cell(task.outcome)} | ${ownedBy(task).length} |`
      ),
      ""
    );
  }

  if (groups.length) {
    out.push(
      ...foldDetails(
        `Changed files (${view.changes.length})`,
        groups.flatMap((group) => [
          `- **${group.label}**`,
          ...group.changes.map(changeLine),
        ])
      ),
      ""
    );
  }

  out.push(
    `## ${VERIFICATION_TITLE}`,
    "",
    `- **Status:** ${exceptionCount ? "exceptions recorded" : "complete"}`
  );

  if (view.testCleanup) {
    const cleanup = view.testCleanup;

    out.push(
      `- **Test cleanup:** deleted ${cleanup.deleted} · merged ${cleanup.merged} tests`
    );
  }

  out.push(
    ...exceptionSection(statuses, "inspected"),
    ...exceptionSection(statuses, "manual"),
    ...exceptionSection(statuses, "waived"),
    ...exceptionSection(statuses, "missing"),
    ...(view.runtimeProof
      ? proofSection(view.runtimeProof, {
          foldMetadata: true,
          ...(view.verificationContext && {
            verificationContext: view.verificationContext,
          }),
        })
      : [
          ...testedLines(undefined, view.verificationContext),
          "- **Runtime proof:** Not recorded.",
        ]),
    ""
  );

  const deviations = view.edits.map(
    (edit) =>
      `- Deviation: ${line(edit.artifact)} edit (${line(edit.class)}) seq ${edit.seq}: ${line(edit.rationale)}; diff ${line(edit.diffRef)}; affects ${edit.affects.length ? edit.affects.map(line).join(", ") : "none"}`
  );

  deviations.push(
    ...view.unplannedPaths.map(
      (unplanned) => `- Deviation: unplanned change ${line(unplanned)}`
    ),
    ...(view.reviewFixes ?? []).map(
      (fix) =>
        `- Deviation: review fix ${reviewFixFindings(fix)}: ${fix.status}; commit ${line(fix.commit).slice(0, 12)}; paths ${fix.paths.length ? fix.paths.map(line).join(", ") : "none"}`
    )
  );

  const followUps = [
    ...view.openEscalations.map(
      (item) =>
        `- Follow-up: escalation ${line(item.id)}: ${line(item.summary)}`
    ),
    ...view.deferredRulings.map(
      (item) =>
        `- Follow-up: deferred ${line(item.review)}:${line(item.finding)}`
    ),
    ...view.deferredEscalations.map(
      (item) =>
        `- Follow-up: deferred escalation ${line(item.id)}: ${line(item.summary)}`
    ),
  ];

  let integrationRecord: string;

  if (view.delivered === null) {
    integrationRecord = "not delivered";
  } else if (view.delivered.source === null) {
    integrationRecord = `${view.delivered.integrated} of ${view.delivered.total} tasks integrated; not delivered`;
  } else {
    integrationRecord = `source ${line(view.delivered.source)} · ${view.delivered.noop ? "held by" : "commit"} ${line(view.delivered.commit)} · branch ${line(view.delivered.branch)} · ref ${line(view.delivered.ref)}`;
  }

  out.push("## Deviations & Follow-ups", "");

  if (followUps.length) {
    out.push(...followUps, "");
  }

  if (deviations.length) {
    out.push(
      ...foldDetails(`Deviations (${deviations.length})`, deviations),
      ""
    );
  }

  if (!deviations.length && !followUps.length) {
    out.push("None.", "");
  }

  // The findings renderer owns the count line and per-round folds; coverage lines need a round to attach to.
  const coverage = coverageLines(view.coverage);

  out.push(
    RESOLUTION_HEADING,
    "",
    renderFindingsSection(
      view.reviewRows,
      view.reviewRounds,
      fromDir,
      undefined,
      coverage
    ),
    ""
  );

  if (!view.reviewRounds.length && coverage.length) {
    out.push(...coverage, "");
  }

  const appendix = [
    "### Provenance",
    "",
    `- Spec: [${line(view.specPath)}](${href(view.specPath)}) · ${hashPrefix(view.specHash)}`,
    `- Plan: [${line(view.planPath)}](${planHref}) · ${hashPrefix(view.planHash)}`,
    ...(view.designPath !== undefined && view.designPath !== ""
      ? [
          `- Design: [${line(view.designPath)}](${href(view.designPath)}) · ${hashPrefix(view.designHash)}`,
        ]
      : []),
    `- Integration: ${integrationRecord}`,
    "",
    "### Verified Evidence",
    "",
    ...statusTable(statuses, "verified"),
    "",
    "### User-Attributed Records",
    "",
  ];

  appendix.push(
    ...(view.userRecords.length
      ? [
          "| Seq | Kind | Record | User quote |",
          "| --- | --- | --- | --- |",
          ...view.userRecords.map(
            (record) =>
              `| ${record.seq} | ${cell(record.kind)} | ${cell(record.summary)} | ${cell(record.quote)} |`
          ),
        ]
      : ["None."])
  );

  out.push("## Appendix", "", ...foldDetails("Audit records", appendix));

  return `${out.join("\n").replace(/\s+$/u, "")}\n`;
};
