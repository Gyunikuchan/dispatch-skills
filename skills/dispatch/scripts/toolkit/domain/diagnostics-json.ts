import type { ReportModel } from "./diagnostics-types.ts";

const DIAGNOSTICS_SCHEMA_VERSION = 1;

/** Builds the schema version 1 object from the compacted model: every model key, in the model's order; a cut render keeps only its two keys. */
export const serializeDiagnostics = (model: ReportModel) => ({
  schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
  ...model,
});
