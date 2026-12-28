import type { CostRange } from "../../lib/cost.ts";
import { errorMessage } from "../../lib/fs-ext.ts";
import { isRecord, parseJson } from "../../lib/json.ts";
import type { JsonObject, JsonValue } from "../../lib/json.ts";
import type { ReportModel } from "./diagnostics-model.ts";
import type { CostValue, CountValue, TextValue } from "./report-values.ts";

const SCHEMA_VERSION = 7;

export const serializeDiagnostics = (model: ReportModel) => ({
  schemaVersion: SCHEMA_VERSION,
  ...model,
});

/** A value as JSON of an earlier build holds it: every object field may be absent. */
type Stored<T> = T extends readonly (infer E)[]
  ? Stored<E>[]
  : T extends object
    ? { [K in keyof T]?: Stored<T[K]> }
    : T;

export const storedCost = (
  cost: Stored<CostValue> | undefined
): CostRange | undefined =>
  cost !== undefined &&
  "low" in cost &&
  cost.low !== undefined &&
  cost.high !== undefined
    ? { low: cost.low, high: cost.high }
    : undefined;

/** A lower bound counts as its value. */
export const storedNumber = (count: Stored<CountValue> | undefined) =>
  count !== undefined && "value" in count ? count.value : undefined;

export const storedText = (text: Stored<TextValue> | undefined) =>
  text?.state === "value" ? text.value : undefined;

/** The model as a stored report holds it: a file of this schema version can lack a field that a later build added. */
export type StoredReport = Stored<ReportModel>;

const isStoredReport = (
  report: JsonObject
): report is JsonObject & StoredReport =>
  report["schemaVersion"] === SCHEMA_VERSION;

export const parseDiagnostics = (
  text: string
): { report: JsonObject & StoredReport } | { skipped: string } => {
  let report: JsonValue;

  try {
    report = parseJson(text);
  } catch (error) {
    return { skipped: `malformed: ${errorMessage(error)}` };
  }

  if (!isRecord(report)) {
    return { skipped: "malformed: not an object" };
  }

  const isTruncated = report["truncated"] === true;

  if (!isStoredReport(report)) {
    return {
      skipped: `schema version ${JSON.stringify(report["schemaVersion"])}, not ${SCHEMA_VERSION}; render it again to read it`,
    };
  }

  return isTruncated ? { skipped: "truncated" } : { report };
};
