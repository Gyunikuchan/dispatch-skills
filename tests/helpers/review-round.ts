import fs from "node:fs";
import path from "node:path";

import {
  attemptsFile,
  slotFile,
} from "../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import type { SlotOutcome } from "../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import { integrationRecord } from "../../skills/dispatch/scripts/toolkit/integration-state.ts";
import {
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { binding } from "../../skills/dispatch/scripts/toolkit/records.ts";
import {
  reviewDirectory,
  reviewFindingsFile,
  reviewGenerationDirectory,
  reviewRoundDirectory,
  reviewRoundFile,
} from "../../skills/dispatch/scripts/toolkit/review-state.ts";
import { writeJson } from "./files.ts";
import { defined } from "./guards.ts";
import type { JsonObject } from "./guards.ts";
import { CLEAN } from "./review-fixture.ts";

// SECTION: One stored round

type StoredFields<T> = JsonObject & T;

export type SlotFile =
  | SlotOutcome
  | StoredFields<{ readonly slot: string; readonly state?: string }>;

export interface StoredRound {
  /** Fields of `round.json` over the defaults: the first generation of a full round at medium with cap 2, no roster, and a spec and target that name nothing real. */
  metadata?: StoredFields<{
    readonly generation?: number;
    readonly startSeq?: number;
    readonly roster?: readonly JsonObject[];
  }>;
  /** The rejections that a confirmation round asks about. */
  requests?: readonly object[] | undefined;
  slots?: readonly SlotFile[];
  attempts?: readonly object[];
  /** A round without findings is unfinished. */
  findings?: readonly unknown[] | undefined;
  result?: object;
}

export const roundDirectory = (
  session: string,
  review: string,
  round: number
) => reviewRoundDirectory(reviewDirectory(session, review), round);

export const slotPath = (dir: string, slot: string, generation = 1) =>
  slotFile(reviewGenerationDirectory(dir, generation), slot);

export const saveSlot = (dir: string, outcome: SlotFile, generation = 1) => {
  writeJson(slotPath(dir, outcome.slot, generation), {
    ...(outcome.state === "native" && { models: [] }),
    ...outcome,
  });
};

export const saveAttempts = (
  dir: string,
  attempts: readonly object[],
  generation = 1
) => {
  writeJson(attemptsFile(reviewGenerationDirectory(dir, generation)), attempts);
};

/** Saves a review round as `review run` leaves it, and returns its directory. */
export const saveRound = (
  session: string,
  review: string,
  round: number,
  {
    metadata = {},
    requests,
    slots = [],
    attempts,
    findings,
    result,
  }: StoredRound = {}
) => {
  const dir = roundDirectory(session, review, round);

  const { generation, roster, ...fields } = {
    generation: 1,
    roster: [],
    ...metadata,
  };

  writeJson(reviewRoundFile(dir), {
    round,
    generation,
    mode: "full",
    cap: 2,
    level: "medium",
    startSeq: 0,
    spec: { path: "unnamed.spec.md", hash: "unnamed" },
    ...(review.startsWith("code-")
      ? { target: { base: "0".repeat(40), head: "1".repeat(40) } }
      : { target: "unnamed", artifactPath: "unnamed.md" }),
    roster: roster.map((slot) => ({ models: [], ...slot })),
    ...fields,
    ...(requests && { requests }),
  });

  // Each earlier generation leaves its folder.
  for (let number = 1; number <= generation; number += 1) {
    fs.mkdirSync(reviewGenerationDirectory(dir, number), { recursive: true });
  }

  for (const outcome of slots) {
    saveSlot(dir, outcome, generation);
  }

  if (attempts) {
    saveAttempts(dir, attempts, generation);
  }

  if (findings) {
    writeJson(reviewFindingsFile(dir), {
      review,
      round,
      // As publication stamps it, so a later user decision covers the findings.
      asOfSeq: foldLedger(session).lastSeq,
      findings,
      failed: slots.filter(({ state }) => state === "failed"),
      ...result,
    });
  }

  return dir;
};

// SECTION: The rows of a round

export const doneSlot = (slot: string, over: JsonObject = {}) => ({
  slot,
  state: "done",
  text: CLEAN,
  ...over,
});

export const failedSlot = (slot: string) => ({
  slot,
  state: "failed",
  cls: "timeout",
  reason: "slow",
});

/** The failure entry that a failed slot leaves beside its slot file; `seq` is the ledger position of the failure. */
export const failedAttempt = (slot: string, seq: number) => ({
  slot,
  seq,
  wholeTarget: true,
  outcome: "timeout",
});

// SECTION: A round of the integration

/** Saves the finished round that a delivery gate accepts: one clean slot on the integration at `head`. */
export const saveIntegrationRound = (
  { session, root }: { session: string; root: string },
  head: string,
  { round = 1, findings = [] }: { round?: number; findings?: object[] } = {}
) => {
  const fold = foldLedger(session);
  const artifacts = currentHashes(root, binding(fold));
  const { base } = defined(integrationRecord(fold), "opened").data;

  return saveRound(session, "code-integration", round, {
    metadata: {
      startSeq: fold.lastSeq,
      cap: 3,
      roster: [{ slot: "reviewer" }, { slot: "unused-reserve", reserve: true }],
      scope: "Full review",
      artifacts,
      spec: { path: path.join(root, "work.spec.md"), hash: artifacts.spec },
      target: { base, head },
    },
    slots: [
      doneSlot("reviewer", {
        responder: {
          slot: "reviewer",
          platform: "codex",
          model: null,
          native: false,
        },
      }),
    ],
    findings,
  });
};
