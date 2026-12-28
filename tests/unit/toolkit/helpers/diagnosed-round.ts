import { saveRound } from "../../../helpers/review-round.ts";
import type { SlotFile } from "../../../helpers/review-round.ts";

export const rosterSlot = <P extends string>(
  slot: string,
  platform: P,
  options: { native?: boolean; reserve?: boolean; model?: string } = {}
) => ({
  slot,
  platform,
  native: options.native ?? false,
  reserve: options.reserve ?? false,
  models: [options.model ?? "model-a"],
});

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
    ...(result && { result }),
  });
