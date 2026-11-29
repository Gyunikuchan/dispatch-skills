import type { Fold } from "./ledger.ts";
import { textValue } from "./narrow.ts";
import type { LedgerRecord } from "./records.ts";

export const integrationRecord = (fold: Fold) =>
  fold.records.findLast(
    (r) => r.kind === "integrate" && r.data["phase"] === "opened"
  );

export const integrationEnded = (fold: Fold, task: string, after: number) =>
  fold.records.some(
    (row) =>
      row.kind === "integrate" &&
      row.seq > after &&
      row.data["task"] === task &&
      (row.data["phase"] === "done" || row.data["phase"] === "abandoned")
  );

export const pendingIntegration = (fold: Fold) =>
  fold.records.findLast(
    (row) =>
      row.kind === "integrate" &&
      row.data["phase"] === "started" &&
      !integrationEnded(fold, textValue(row.data["task"]), row.seq)
  );

// A record without a target reads as integration, so earlier sessions behave as before.
export const isIntegrationTarget = (row: LedgerRecord) =>
  row.data["target"] !== "other";

// A ruling on `verification:<cycle>:V<n>` spares integration proof only when every record of that cycle targets another tree; an unparsable subject, a cycle without records or mixed targets invalidates.
const concernsOtherTargetOnly = (
  ruling: LedgerRecord,
  verifications: LedgerRecord[]
) => {
  const cycle = /^verification:(?<cycle>\d+):V\d+$/u.exec(
    textValue(ruling.data["subject"])
  )?.groups?.["cycle"];

  const ofCycle = verifications.filter(
    (row) => cycle !== undefined && row.data["cycle"] === Number(cycle)
  );

  return ofCycle.length > 0 && !ofCycle.some((row) => isIntegrationTarget(row));
};

export const currentRuntimeVerification = (fold: Fold, openingSeq: number) => {
  const verifications = fold.records.filter(
    (row) =>
      row.seq > openingSeq &&
      row.kind === "integrate" &&
      row.data["phase"] === "verification"
  );

  const integration = verifications.filter((row) => isIntegrationTarget(row));

  // A no-op record verified nothing, so it never replaces an earlier record's proof or open issues.
  const proof =
    integration.findLast((row) => row.data["outcome"] !== "no-op") ??
    integration.at(-1);

  const open: unknown = proof?.data["open"];

  if (!proof || !Array.isArray(open) || open.length) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the early-exit and valued branches.
    return undefined;
  }

  const invalidated = fold.records.some(
    (row) =>
      row.seq > proof.seq &&
      row.kind === "ruling" &&
      textValue(row.data["subject"]).startsWith("verification:") &&
      row.data["ruling"] === "accepted" &&
      !concernsOtherTargetOnly(row, verifications)
  );

  return invalidated ? undefined : proof;
};
