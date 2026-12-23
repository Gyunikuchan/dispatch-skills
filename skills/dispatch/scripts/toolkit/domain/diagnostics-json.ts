import { errorMessage } from "../../lib/fs-ext.ts";
import { isRecord, parseJson } from "../../lib/json.ts";
import type { JsonObject, JsonValue } from "../../lib/json.ts";
import type { ReportModel } from "./diagnostics-types.ts";

const SCHEMA_VERSION = 5;

const PARTIAL_COVERAGE = "- Coverage warning: partial";

/** Builds the schema version 5 object from the compacted model: every model key, in the model's order; a cut render keeps only its two keys. */
export const serializeDiagnostics = (model: ReportModel) => ({
  schemaVersion: SCHEMA_VERSION,
  ...model,
});

/** The warning line of a report with a measured gap; `hasPartialCoverage` finds it in a stored report. */
export const partialCoverageWarning = (reasons: readonly string[]) =>
  `${PARTIAL_COVERAGE} (${reasons.join(", ")})`;

/** A stored `diagnostics.json` that this version reads, or the reason that it is skipped. */
export const parseDiagnostics = (
  text: string
): { report: JsonObject } | { skipped: string } => {
  let report: JsonValue;

  try {
    report = parseJson(text);
  } catch (error) {
    return { skipped: `malformed: ${errorMessage(error)}` };
  }

  if (!isRecord(report)) {
    return { skipped: "malformed: not an object" };
  }

  if (report["schemaVersion"] !== SCHEMA_VERSION) {
    return {
      skipped: `schema version ${JSON.stringify(report["schemaVersion"])}, not ${SCHEMA_VERSION}; render it again to read it`,
    };
  }

  return report["truncated"] === true ? { skipped: "truncated" } : { report };
};

export const hasPartialCoverage = ({ warnings }: JsonObject) =>
  Array.isArray(warnings) &&
  warnings.some(
    (line) => typeof line === "string" && line.startsWith(PARTIAL_COVERAGE)
  );
