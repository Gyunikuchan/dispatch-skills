import assert from "node:assert/strict";

import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type { SeedRow } from "../../../../skills/dispatch/scripts/lib/session-db.ts";
import { recordSchemas } from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import type {
  LedgerRecord,
  RecordInput,
} from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import type { JsonObject } from "../../../helpers/guards.ts";

/** An append input before its kind and phase are checked. */
export interface LedgerInput {
  kind: string;
  by: string;
  key?: string;
  quote?: string;
  data: JsonObject;
}

interface Row extends LedgerInput {
  seq: number;
  key: string;
  at: string;
}

/** The kind is a ledger kind and a phased kind's data names one of its phases; field rules stay unchecked. */
const knownPhase = ({ kind, data }: LedgerInput) => {
  const schema = recordSchemas().find((entry) => entry.kind === kind);

  return (
    schema !== undefined &&
    (!schema.phased ||
      schema.phases.some(({ phase }) => phase === data["phase"]))
  );
};

const isLedgerRow = (row: Row): row is Row & LedgerRecord => knownPhase(row);

const isRecordInput = (
  input: LedgerInput
): input is LedgerInput & RecordInput => knownPhase(input);

/** An in-memory fixture row as a `LedgerRecord`, so a fixture may hold data that `validateRecord` refuses. */
export const ledgerRow = (row: Row): LedgerRecord => {
  assert.ok(
    isLedgerRow(row),
    `fixture ${row.kind} is not a ledger kind and phase`
  );

  return row;
};

/** A fixture append input as a `RecordInput`, so a fixture may hold data that `validateRecord` refuses. */
export const recordInput = (input: LedgerInput): RecordInput => {
  assert.ok(
    isRecordInput(input),
    `fixture ${input.kind} is not a ledger kind and phase`
  );

  return input;
};

const isSeedRow = (value: unknown): value is SeedRow =>
  isRecord(value) &&
  typeof value["seq"] === "number" &&
  typeof value["kind"] === "string" &&
  typeof value["key"] === "string" &&
  typeof value["by"] === "string" &&
  typeof value["at"] === "string";

/** Fixture records as `SeedRow`s for `insertLedgerRows`, so a fixture may hold data that `validateRecord` refuses. */
export const seedRows = (rows: readonly unknown[]) =>
  rows.map((row): SeedRow => {
    const copy: unknown = structuredClone(row);
    assert.ok(isSeedRow(copy), "fixture row lacks a seed field");

    return copy;
  });
