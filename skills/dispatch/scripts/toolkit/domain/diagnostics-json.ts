import { errorMessage } from "../../lib/fs-ext.ts";
import { isRecord, parseJson } from "../../lib/json.ts";
import type { JsonObject, JsonValue } from "../../lib/json.ts";
import type { ReportModel } from "./diagnostics-types.ts";

const SCHEMA_VERSION = 5;

/** Builds the schema version 5 object from the compacted model: every model key, in the model's order; a cut render keeps only its two keys. */
export const serializeDiagnostics = (model: ReportModel) => ({
  schemaVersion: SCHEMA_VERSION,
  ...model,
});

/** A value as JSON of an earlier build holds it: every object field may be absent. */
export type Stored<T> = T extends readonly (infer E)[]
  ? Stored<E>[]
  : T extends object
    ? { [K in keyof T]?: Stored<T[K]> }
    : T;

/** The model as a stored report holds it: a file of this schema version can lack a field that a later build added. */
export type StoredReport = Stored<Extract<ReportModel, { truncated: false }>>;

const isStoredReport = (
  report: JsonObject
): report is JsonObject & StoredReport =>
  report["schemaVersion"] === SCHEMA_VERSION;

/** A stored `diagnostics.json` that this version reads, or the reason that it is skipped. */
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
