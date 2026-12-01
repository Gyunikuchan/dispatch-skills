import type { ReportModel } from "./diagnostics-types.ts";

export const DIAGNOSTICS_SCHEMA_VERSION = 1;

/** Builds the schema version 1 object from the compacted model; a cut render keeps only its two keys. */
export const serializeDiagnostics = (model: ReportModel) => {
  if (model.truncated) {
    return { schemaVersion: DIAGNOSTICS_SCHEMA_VERSION, truncated: true };
  }

  return {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    truncated: false,
    summary: model.summary,
    reviewHealth: model.reviewHealth,
    roles: model.roles,
    stages: model.stages,
    costDrivers: model.costDrivers,
    agents: model.agents,
    findings: model.findings,
    invocations: model.invocations,
    omitted: model.omitted,
  };
};
