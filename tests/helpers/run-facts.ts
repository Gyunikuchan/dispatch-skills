import type { RunFacts } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";

/** The facts of a run with no capture, review or retro note. */
export const EMPTY_RUN: RunFacts = {
  phases: [],
  invocations: [],
  reviews: [],
  provenance: [],
  collection: {
    completed: 0,
    partial: 0,
    corrupt: 0,
    unreadable: 0,
    incomplete: 0,
    storageFailed: 0,
  },
  retroState: "missing",
};
