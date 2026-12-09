import assert from "node:assert/strict";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { recordSchemas } from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import type {
  LedgerRecord,
  RecordInput,
} from "../../../../skills/dispatch/scripts/toolkit/records.ts";

interface Input {
  kind: string;
  by: string;
  key?: string;
  quote?: string;
  data: JsonObject;
}

interface Row extends Input {
  seq: number;
  key: string;
  at: string;
  batchEndSeq?: number;
}

/** The kind is a ledger kind and a phased kind's data names one of its phases; field rules stay unchecked. */
const knownPhase = ({ kind, data }: Input) => {
  const schema = recordSchemas().find((entry) => entry.kind === kind);

  return (
    schema !== undefined &&
    (!schema.phased ||
      schema.phases.some(({ phase }) => phase === data["phase"]))
  );
};

const isLedgerRow = (row: Row): row is Row & LedgerRecord => knownPhase(row);

const isRecordInput = (input: Input): input is Input & RecordInput =>
  knownPhase(input);

/** An in-memory fixture row as a `LedgerRecord`, so a fixture may hold data that `validateRecord` refuses. */
export const ledgerRow = (row: Row): LedgerRecord => {
  assert.ok(
    isLedgerRow(row),
    `fixture ${row.kind} is not a ledger kind and phase`
  );

  return row;
};

/** A fixture append input as a `RecordInput`, so a fixture may hold data that `validateRecord` refuses. */
export const recordInput = (input: Input): RecordInput => {
  assert.ok(
    isRecordInput(input),
    `fixture ${input.kind} is not a ledger kind and phase`
  );

  return input;
};
