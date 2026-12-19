import fs from "node:fs";

import {
  listOf,
  numeric,
  readJson,
  text,
  withFields,
} from "../../../helpers/guards.ts";

const isAttempts = withFields({
  lanes: listOf(
    withFields({ attempts: listOf(withFields({ n: numeric, report: text })) })
  ),
});

/** The stored attempts of each lane, in lane order. */
export const storedAttempts = (manifestFile: string) =>
  readJson(manifestFile, isAttempts).lanes.map(({ attempts }) => attempts);

/** Rewrites a lane manifest as an earlier Dispatch version stored it: each attempt holds only its number and report. */
export const dropAttemptStates = (manifestFile: string) => {
  const manifest = readJson(manifestFile, isAttempts);

  fs.writeFileSync(
    manifestFile,
    JSON.stringify({
      ...manifest,
      lanes: manifest.lanes.map((lane) => ({
        ...lane,
        attempts: lane.attempts.map(({ n, report }) => ({ n, report })),
      })),
    })
  );
};
