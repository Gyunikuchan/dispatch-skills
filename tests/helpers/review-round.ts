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
import { defined } from "./guards.ts";
import type { JsonObject } from "./guards.ts";

const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

// SECTION: One stored round

type StoredFields<T> = JsonObject & T;

export type SlotFile =
  | SlotOutcome
  | StoredFields<{ readonly slot: string; readonly state?: string }>;

export interface StoredRound {
  /** Fields of `round.json` over the defaults: the first generation of a full round with cap 2 and no roster. */
  metadata?: StoredFields<{ readonly generation?: number }>;
  /** The rejections that a confirmation round asks about. */
  requests?: readonly object[] | undefined;
  /** The slot files of the current generation. */
  slots?: readonly SlotFile[];
  /** The failure entries of the current generation. */
  attempts?: readonly object[];
  /** A round without findings is unfinished. */
  findings?: readonly unknown[] | undefined;
  /** Further fields of `findings.json`. */
  result?: object;
}

export const roundDirectory = (
  session: string,
  review: string,
  round: number
) => reviewRoundDirectory(reviewDirectory(session, review), round);

export const slotPath = (dir: string, slot: string, generation = 1) =>
  slotFile(reviewGenerationDirectory(dir, generation), slot);

/** Saves the outcome of one slot in the round at `dir`. */
export const saveSlot = (dir: string, outcome: SlotFile, generation = 1) => {
  writeJson(slotPath(dir, outcome.slot, generation), outcome);
};

/** Saves the failure entries of one generation of the round at `dir`. */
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

  const { generation, ...fields } = { generation: 1, ...metadata };

  writeJson(reviewRoundFile(dir), {
    round,
    generation,
    mode: "full",
    cap: 2,
    roster: [],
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
      findings,
      failed: slots.filter(({ state }) => state === "failed"),
      ...result,
    });
  }

  return dir;
};

// SECTION: The rows of a round

export const CLEAN_REPLY = JSON.stringify({ status: "CLEAN", findings: [] });

export const doneSlot = (slot: string, over: JsonObject = {}) => ({
  slot,
  state: "done",
  text: CLEAN_REPLY,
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
