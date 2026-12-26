import { formatDuration } from "./domain/format.ts";
import { foldDetails } from "./domain/markdown-structure.ts";
import { HTTPS_LINK, isScreenshot } from "./domain/relative-path.ts";
import { line, stripControls } from "./domain/sanitize.ts";
import { GRADES } from "./domain/types.ts";
import type { ClaimRow } from "./domain/types.ts";
import type { ProofView } from "./proof-view.ts";

const proofCode = (value: string) => {
  const text = line(stripControls(value));

  const delimiter = "`".repeat(
    Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length)) + 1
  );

  return `${delimiter}${text}${delimiter}`;
};

const hashPrefix = (hash: string) => hash.slice(0, "sha256:".length + 12);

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

const cellText = (text: string) => text.replaceAll("|", String.raw`\|`);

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
  HTTPS_LINK.test(entry)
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

const evidenceLink = (entry: string, embed = false) =>
  link(
    entry,
    HTTPS_LINK.test(entry) ? entry : (entry.split("/").at(-1) ?? entry),
    embed && isScreenshot(entry)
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

const sentence = (value: unknown) => plain(value).replace(/(?<![.!?])$/u, ".");

const concernText = (concern: ProofView["concerns"][number]) =>
  `${plain(concern.id)} (cycle ${concern.cycle}): ${sentence(concern.questions)} Evidence: ${sentence(concern.evidence)} Alternative: ${sentence(concern.alternative)} Disposition: ${
    concern.disposition
      ? `${plain(concern.disposition.ruling)} — ${plain(concern.disposition.rationale)}`
      : "none"
  }`;

const claimIssue = (row: ClaimRow) =>
  `${plain(row.id)} (${plain(row.req)}): ${plain(row.claim)} — ${plain(claimDetail(row))}`;

const fold = (summary: string, body: readonly string[]) =>
  body.length ? ["", ...foldDetails(summary, body)] : [];

const testedLines = (proof: ProofView) => [
  "- **How it was tested:**",
  proof.rows.length
    ? `  - Runtime claims (${proof.rows.length}): ${gradeCounts(proof.rows)}`
    : "  - Runtime claims: none recorded",
  `  - Coverage limits: ${proof.limits.length ? `${proof.limits.length} recorded, see Limits & warnings` : "none"}`,
];

// SECTION: proof body
const proofSection = (proof: ProofView, warnings: readonly string[]) => {
  const resolved = proof.concerns.filter((concern) => concern.disposition);
  const open = proof.concerns.filter((concern) => !concern.disposition);

  const screenshots = proof.rows.flatMap((row) =>
    row.evidence
      .filter(isScreenshot)
      .map((entry) => `- ${plain(row.id)}: ${evidenceLink(entry, true)}`)
  );

  const limits = [
    ...proof.limits.map(
      (limit) => `- Limit, cycle ${limit.cycle}: ${plain(limit.text)}`
    ),
    ...warnings.map((warning) => `- Warning: ${plain(warning)}`),
  ];

  return [
    `- **Outcome:** ${plain(proof.outcome)} (cycle ${proof.cycle})`,
    `- **HEAD:** ${proofCode(proof.head)}${proof.dirty === true ? " plus uncommitted changes" : ""}`,
    `- **Reason:** ${plain(proof.reason)}`,
    ...(proof.spec
      ? [
          `- **Spec:** ${proofCode(proof.spec.path)} · ${hashPrefix(proof.spec.hash)}`,
        ]
      : []),
    ...(proof.report === undefined
      ? []
      : [`- **Report:** ${link(proof.report, proof.report)}`]),
    ...bulletList(
      "Reports",
      proof.reports.map((report) => link(report, report))
    ),
    ...(proof.cycles.length
      ? [
          "- **Cycles:**",
          ...proof.cycles.map(
            ({ cycle, span, verifiers, briefs }) =>
              `  - cycle ${cycle}: ${typeof span === "string" ? span : formatDuration(span.ms)} · reports returned ${verifiers} · briefs rendered ${briefs}`
          ),
        ]
      : []),
    ...testedLines(proof),
    ...bulletList(
      "Failed claims",
      proof.rows.filter((row) => row.grade === "failed").map(claimIssue)
    ),
    ...bulletList("Unresolved concerns", open.map(concernText)),
    ...(proof.rows.length ? ["", ...claimBlock(proof.rows)] : []),
    ...fold(`Evidence screenshots (${screenshots.length})`, screenshots),
    ...fold("Limits & warnings", limits),
    ...fold(
      "Concerns",
      resolved.map((concern) => `- ${concernText(concern)}`)
    ),
    ...fold(
      "Later no-ops",
      proof.laterNoOps.map(
        (record) => `- No-op, cycle ${record.cycle}: ${plain(record.reason)}`
      )
    ),
    ...fold(
      `Artifacts (${proof.artifacts.length})`,
      proof.artifacts.map((artifact) => `- ${link(artifact, artifact)}`)
    ),
  ];
};

/** The standalone file for records of another tree; the plan checks ran on this one, so it claims no automated check. */
export const renderVerificationSummary = (
  proof: ProofView,
  warnings: readonly string[]
) =>
  `${[
    "# Verification summary",
    "",
    "- **Target:** other tree (working tree or named revision)",
    ...proofSection(proof, warnings),
  ].join("\n")}\n`;
