import type { PlatformId } from "../platform-registry.ts";
import type {
  Activity,
  Counters,
  BandedCounters,
  DiagnosticModelUsage,
  Surcharges,
} from "./counters.ts";
import type {
  HostResponseBasis,
  CallEvidence,
  SessionQuery,
  HostUsageFs,
  ResponseCoverage,
} from "./store.ts";

export type ActorUsage = BandedCounters &
  Pick<Activity, "turns"> & {
    agent?: string;
    parent?: string;
    role: "host" | "delegate" | "subagent";
    model: string;
    effort: string | null;
    depth?: number;
    evidence: CallEvidence;
  };

export interface ResponseCounts extends Omit<Activity, "turns"> {
  coverage: ResponseCoverage;
  observed?: number;
  uncachedInput?: number;
  cacheWrite?: number;
}

export interface DelegateResponse extends ResponseCounts {
  role: "delegate" | "subagent";
  basis: HostResponseBasis | "unavailable";
  /** The platform's raw agent id; in memory only, so a writer drops it. */
  actor?: string;
}

/** The most models one captured launch names; a stored capture that names more reads as ambiguous. */
export const MAX_ACTUAL_MODELS = 8;

export type MeasuredUsage = Counters &
  Activity &
  Surcharges & {
    evidence?: CallEvidence;
    actors?: ActorUsage[];
    actualModels?: string[];
    models?: Record<string, DiagnosticModelUsage>;
    actualEffort?: string | null;
  };

export type DiagnosticUsage = MeasuredUsage & { provenance: UsageSource };

/** A fixed enum, so exception text never renders. */
export const COVERAGE_REASONS = [
  "no usage",
  "transcript unavailable",
  "invalid counters",
  "unverified zero",
  "unrecorded steps",
] as const;

export type CoverageReason = (typeof COVERAGE_REASONS)[number];

type UsageSource = "session" | "stdout";

export interface DelegateQuery extends SessionQuery {
  platform: PlatformId;
  resumed: boolean;
  cwd: string;
  fs: HostUsageFs;
}
