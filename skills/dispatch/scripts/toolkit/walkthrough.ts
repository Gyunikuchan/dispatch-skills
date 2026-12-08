import path from "node:path";

import type { CoverageState } from "./coverage.ts";
import { formatDuration } from "./domain/diagnostics.ts";
import {
  RESOLUTION_HEADING,
  RESOLUTION_TITLE,
} from "./domain/document-lint.ts";
import { neutralizeComments, stripControls } from "./domain/sanitize.ts";
import { criterionStatusCounts } from "./evidence.ts";
import type { CriterionStatus } from "./evidence.ts";
import type { LateFix, VerificationCycle } from "./integration-state.ts";
import { GRADES } from "./records.ts";
import type { ClaimRow, LimitEntry } from "./records.ts";
import type { ReviewFixReport } from "./report.ts";
import { renderFindingsSection } from "./review-findings.ts";
import type { RoundLink } from "./review-findings.ts";

type Status = CriterionStatus;

interface Owner {
  id: string;
  title: string;
}

export interface ProofConcern {
  id: string;
  cycle: number;
  questions: string;
  evidence: string;
  alternative: string;
  disposition?: { ruling: string; rationale: string };
}

/** The selected verification record of one target kind, as ledger records give it; the renderer reads no file. */
export interface ProofView {
  outcome: string;
  cycle: number;
  head: string;
  reason: string;
  dirty?: boolean;
  spec?: { path: string; hash?: string };
  report?: string;
  /** The other cycle and lane reports of the selected records. */
  reports: string[];
  /** Re-checks that no verification or ruling has closed yet. */
  rechecks: { cycle: number; head: string; reason: string }[];
  artifacts: string[];
  rows: ClaimRow[];
  limits: LimitEntry[];
  concerns: ProofConcern[];
  warnings: string[];
  cycles: {
    cycle: number;
    span: VerificationCycle["span"];
    verifiers: number;
    briefs: number;
  }[];
  laterNoOps: { cycle: number; reason: string }[];
  fixes: {
    commit: string;
    reason: string;
    state: LateFix["state"];
    cycle?: number;
    rationale?: string;
  }[];
}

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
  reviewRows: readonly {
    review: string;
    id: string;
    round: number;
    severity: string;
    /** The reviewer's severity when a ruling correction lowered it. */
    downgradedFrom?: string;
    /** `model/effort` of each source slot, or the slot id when the roster lacks it. */
    sources?: readonly string[];
    ruling: "accepted" | "rejected" | "duplicate" | "deferred" | null;
    rationale: string;
    recurrence?: string;
    unresolved?: string;
    origin?: string;
  }[];
  reviewRounds: readonly RoundLink[];
  reviewFixes?: readonly ReviewFixReport[];
  coverage?: CoverageState | "unreadable";
  reviewedCodeBaseline?: string;
  runtimeProof?: ProofView;
  /** Criteria whose tests the cleanup commit removed keep evidence at their recorded `trees` entry. */
  testCleanup?: {
    from: string;
    trees: Readonly<Record<string, string>>;
    removed: readonly string[];
    deleted: number;
    merged: number;
  };
}

const line = (value: unknown) =>
  neutralizeComments(
    // oxlint-disable-next-line typescript/no-base-to-string -- renderer input is a scalar string or nullish; String renders its scalar text.
    String(value ?? "")
      .replaceAll(/\r\n?/gu, "\n")
      .replaceAll("\n", " ")
      .trim()
  );

const cell = (value: unknown) =>
  neutralizeComments(
    // oxlint-disable-next-line typescript/no-base-to-string -- renderer input is a scalar string or nullish; String renders its scalar text.
    String(value ?? "")
      .replaceAll(/\r\n?/gu, "\n")
      .replaceAll("\n", " ")
      .replaceAll("\\", String.raw`\\`)
      .replaceAll("|", String.raw`\|`)
      .trim()
  );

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

// Only a session path embeds as an image; an HTTPS entry stays a link.
const embedsImage = (entry: string) =>
  !HTTPS_ENTRY.test(entry) && IMAGE_EXTENSION.test(entry);

const evidenceLink = (entry: string) =>
  link(
    entry,
    HTTPS_ENTRY.test(entry) ? entry : (entry.split("/").at(-1) ?? entry),
    embedsImage(entry)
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
        cellText(plain(row.id)) + (row.added === true ? " (added)" : ""),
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

// Worst grade first, so failures and owed proof lead the count line.
const GRADE_ORDER = GRADES.toReversed();

// A native fold; blank lines around the body keep its Markdown rendering.
const fold = (summary: string, body: readonly string[], open = false) => [
  open ? "<details open>" : "<details>",
  `<summary>${summary}</summary>`,
  "",
  ...body,
  "",
  "</details>",
];

// The count line stays visible; the table folds unless a failure or an embedded screenshot needs eyes.
const claimBlock = (rows: readonly ClaimRow[]) => {
  const counts = GRADE_ORDER.flatMap((grade) => {
    const count = rows.filter((row) => row.grade === grade).length;

    return count ? [`${grade} ${count}`] : [];
  });

  const open = rows.some(
    (row) => row.grade === "failed" || row.evidence.some(embedsImage)
  );

  return [
    `- **Grades:** ${counts.join(" · ")}`,
    "",
    ...fold(`Claims (${rows.length})`, claimTable(rows), open),
  ];
};

const bulletList = (label: string, items: readonly string[]) =>
  items.length
    ? [`- **${label}:**`, ...items.map((item) => `  - ${item}`)]
    : [];

const fixState = (fix: ProofView["fixes"][number]) => {
  if (fix.state === "re-checked") {
    return `re-checked in cycle ${fix.cycle}`;
  }

  return fix.state === "unaffected"
    ? `unaffected: ${plain(fix.rationale)}`
    : "unaddressed";
};

/**
 * The section body of one proof view; the walkthrough and the summary file share it.
 * `foldMetadata` folds the raw record fields (HEAD, Spec, reports, Cycles); the summary file keeps them inline.
 */
const proofSection = (
  proof: ProofView,
  { foldMetadata = false }: { foldMetadata?: boolean } = {}
) => {
  const folded: string[] = [];

  const meta = (lines: string[]) =>
    foldMetadata ? (folded.push(...lines), []) : lines;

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
    ...bulletList(
      "Re-check open",
      proof.rechecks.map(
        ({ cycle, head, reason }) =>
          `cycle ${cycle} at ${proofCode(head)}: ${plain(reason)}`
      )
    ),
    ...meta(
      proof.cycles.length
        ? [
            "- **Cycles:**",
            ...proof.cycles.map(
              ({ cycle, span, verifiers, briefs }) =>
                `  - cycle ${cycle}: ${typeof span === "string" ? span : formatDuration(span.ms)} · verifiers returned ${verifiers} · briefs rendered ${briefs}`
            ),
          ]
        : []
    ),
    ...(folded.length ? ["", ...fold("Run metadata", folded)] : []),
    "",
    ...(proof.rows.length
      ? claimBlock(proof.rows)
      : ["No claim rows recorded."]),
    "",
    ...(proof.limits.length
      ? bulletList(
          "Limits",
          proof.limits.map(
            (limit) => `cycle ${limit.cycle}: ${plain(limit.text)}`
          )
        )
      : ["- **Limits:** none"]),
    ...bulletList(
      "Concerns",
      proof.concerns.map(
        (concern) =>
          `${plain(concern.id)} (cycle ${concern.cycle}): ${plain(concern.questions)}. Evidence: ${plain(concern.evidence)}. Alternative: ${plain(concern.alternative)}. Disposition: ${
            concern.disposition
              ? `${plain(concern.disposition.ruling)} — ${plain(concern.disposition.rationale)}`
              : "none"
          }`
      )
    ),
    ...bulletList("Warnings", proof.warnings.map(plain)),
    ...bulletList(
      "Later no-op records",
      proof.laterNoOps.map(
        (record) => `cycle ${record.cycle}: ${plain(record.reason)}`
      )
    ),
    ...proof.fixes.map(
      (fix) =>
        `- Fix ${proofCode(fix.commit)}: ${plain(fix.reason)} — ${fixState(fix)}`
    ),
    ...(proof.artifacts.length
      ? [
          "",
          ...fold(
            `Artifacts (${proof.artifacts.length})`,
            proof.artifacts.map((artifact) => `- ${link(artifact, artifact)}`)
          ),
        ]
      : []),
  ];
};

/** The standalone file for records of another tree. */
export const renderVerificationSummary = (proof: ProofView) =>
  `${[
    "# Verification summary",
    "",
    "- **Target:** other tree (working tree or named revision)",
    ...proofSection(proof),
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
      evidence =
        (row.reason?.endsWith("tests removed in cleanup") === true &&
        row.evidence !== undefined &&
        row.evidence !== ""
          ? `[source evidence](${row.evidence})`
          : (row.evidence ?? "verified evidence")) +
        (row.reason !== undefined && row.reason !== ""
          ? `; ${row.reason}`
          : "");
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

  const details = rows.map((row) => {
    if (row.state === "inspected") {
      return `- ${cell(row.criterion)} · Orchestrator ruling: ${cell(row.evidence ?? "no rationale recorded")}`;
    }

    if (row.state === "manual") {
      return `- ${cell(row.criterion)} · User evidence: ${cell(row.evidence ?? "not supplied")}; quote: ${cell(row.quote ?? "")}`;
    }

    if (row.state === "waived") {
      return `- ${cell(row.criterion)} · Reason: ${cell(row.reason ?? "")}; quote: ${cell(row.quote ?? "")}`;
    }

    return `- ${cell(row.criterion)} · ${cell(row.reason ?? "no eligible evidence")}`;
  });

  return [`### ${title}`, "", ...details, ""];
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
        `- Orchestrator inspection of criterion ${line(row.criterion)} — see Verification`
      );
      continue;
    }

    const label = row.state.charAt(0).toUpperCase() + row.state.slice(1);
    attention.push(
      `- ${label} criterion ${line(row.criterion)} — see Verification`
    );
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

  const lines = attention.length
    ? [`- Risk: ${tier}`, ...attention]
    : [
        `- Risk: ${tier} · Delivery matched the plan and all criteria are ${inspections.length ? "satisfied" : "verified"}.`,
      ];

  lines.push(...inspections);

  for (const bullet of view.focus?.bullets ?? []) {
    const evidence = line(bullet.evidence);
    lines.push(`- ${line(bullet.text)} — Evidence: [${evidence}](${evidence})`);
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

  return lines.length ? ["", ...lines] : [];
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

  const changeSummary = `${view.changes.length} files (${added} new · ${modified} modified · ${deleted} deleted)`;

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

  const exceptionCount = statuses.filter(
    (row) => row.state !== "verified" && row.state !== "inspected"
  ).length;

  const href = (artifact: string) =>
    path
      .relative(fromDir, path.resolve(view.repositoryRoot ?? fromDir, artifact))
      .replaceAll("\\", "/");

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
    `- **Summary:** ${satisfied}/${criteria.length} criteria satisfied · ${view.changes.length} files changed · ${openReviews} open findings · ${deferredFollowUps} deferred follow-ups`,
    "",
    ...fold("Detailed counts", [
      `- **Counts:** ${satisfied}/${criteria.length} criteria (verified ${verified}${inspected > 0 ? ` · inspected ${inspected}` : ""} · manual ${manual} · waived ${waived} · missing ${missing}); ${changeSummary}; ${view.edits.length} recorded edits; ${view.unplannedPaths.length} unplanned paths; ${view.openEscalations.length} open escalations; ${view.deferredRulings.length} deferred rulings; ${view.deferredEscalations.length} deferred escalations; ${view.reviewRows.length} findings (${openReviews} open)`,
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
    `- ${code(change.path)} · ${actionLabel[change.action]}`;

  const changesFold = (changes: typeof view.changes) => [
    ...fold(
      `Changed files (${changes.length})`,
      changes.length ? changes.map(changeLine) : ["None."]
    ),
    "",
  ];

  if (!tasks.length && !view.changes.length) {
    out.push("None.", "");
  }

  for (const task of tasks) {
    out.push(`### ${line(task.id)} — ${line(task.title)}`, "");

    const fragment = `${line(task.id)} — ${line(task.title)}`
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N} _-]/gu, "")
      .replaceAll(" ", "-");

    out.push(
      `- ${line(task.outcome)} ([plan task](${planHref}#${fragment}))`,
      "",
      ...changesFold(
        view.changes.filter((change) =>
          change.owners.some((owner) => owner.id === task.id)
        )
      )
    );
  }

  const taskIds = new Set(tasks.map((task) => task.id));

  const unplannedChanges = view.changes.filter(
    (change) => !change.owners.some((owner) => taskIds.has(owner.id))
  );

  if (unplannedChanges.length) {
    out.push(
      "### Unplanned changes",
      "",
      "- No planned task owns these changed paths.",
      "",
      ...changesFold(unplannedChanges)
    );
  }

  out.push(
    "## Verification",
    "",
    `- **Status:** ${exceptionCount ? "exceptions recorded" : "complete"}`
  );

  if (view.testCleanup) {
    const cleanup = view.testCleanup;

    const removed = cleanup.removed.length
      ? cleanup.removed
          .map(
            (id) =>
              `${line(id)} at ${line(cleanup.trees[id] ?? "").slice(0, 12)}`
          )
          .join(", ")
      : "none";

    out.push(
      `- **Test cleanup:** deleted ${cleanup.deleted} · merged ${cleanup.merged} tests; criteria with tests removed: ${removed}`
    );
  }

  out.push(
    "",
    ...exceptionSection(statuses, "inspected"),
    ...exceptionSection(statuses, "manual"),
    ...exceptionSection(statuses, "waived"),
    ...exceptionSection(statuses, "missing"),
    "## Runtime Proof",
    "",
    ...(view.runtimeProof
      ? proofSection(view.runtimeProof, { foldMetadata: true })
      : ["Not recorded."]),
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
    out.push(...fold(`Deviations (${deviations.length})`, deviations), "");
  }

  if (!deviations.length && !followUps.length) {
    out.push("None.", "");
  }

  const findingCount = view.reviewRows.length;

  const findings = renderFindingsSection(
    view.reviewRows,
    view.reviewRounds,
    fromDir
  );

  out.push(
    RESOLUTION_HEADING,
    "",
    `${findingCount} findings across ${view.reviewRounds.length} rounds (${openReviews} open)`,
    ...coverageLines(view.coverage),
    ""
  );

  if (findingCount) {
    out.push(...fold(`Findings table (${findingCount})`, [findings]), "");
  } else {
    out.push(findings, "");
  }

  out.push(
    "## Appendix",
    "",
    "<details>",
    "",
    "<summary>Audit records</summary>",
    "",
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
    ""
  );

  if (view.userRecords.length) {
    out.push(
      "| Seq | Kind | Record | User quote |",
      "| --- | --- | --- | --- |"
    );

    for (const record of view.userRecords) {
      out.push(
        `| ${record.seq} | ${cell(record.kind)} | ${cell(record.summary)} | ${cell(record.quote)} |`
      );
    }

    out.push("");
  } else {
    out.push("None.", "");
  }

  out.push("</details>");

  return `${out.join("\n").replace(/\s+$/u, "")}\n`;
};
