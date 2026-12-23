import { saveRound } from "../../../helpers/review-round.ts";
import type { SlotFile } from "../../../helpers/review-round.ts";

export const rosterSlot = (
  slot: string,
  platform: string,
  options: { native?: boolean; reserve?: boolean; model?: string } = {}
) => ({
  slot,
  platform,
  index: 0,
  native: options.native ?? false,
  reserve: options.reserve ?? false,
  model: options.model ?? "model-a",
});

/** Saves a round of a high-level run whose slot outcomes and findings the diagnostics read. */
export const saveReviewedRound = ({
  session,
  review,
  round,
  roster,
  outcomes,
  findings,
  result,
  cap = 4,
  generation = 1,
}: {
  session: string;
  review: string;
  round: number;
  roster: ReturnType<typeof rosterSlot>[];
  outcomes: readonly SlotFile[];
  findings?: readonly unknown[] | undefined;
  /** Further fields of `findings.json`. */
  result?: object;
  cap?: number;
  generation?: number;
}) =>
  saveRound(session, review, round, {
    metadata: {
      generation,
      cap,
      level: "high",
      roster,
      scope: "Full review",
      startSeq: 0,
      spec: { path: "spec.md", hash: `sha256:${"a".repeat(64)}` },
      target: { base: "a".repeat(40), head: "b".repeat(40) },
    },
    slots: outcomes,
    findings,
    result: { cap, level: "high", clusters: [], ...result },
  });
