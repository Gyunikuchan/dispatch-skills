import crypto from "node:crypto";

import { isRecord } from "../lib/json.ts";
import {
  getDoc,
  listDocs,
  putDoc,
  readDb,
  writeDb,
} from "../lib/session-db.ts";
import { STATE_DIR } from "../lib/session-paths.ts";
import type { HostStage } from "../lib/usage/rows.ts";
import {
  BUILD_SNAPSHOT,
  capturedInvocation,
  COUNTER_MAX,
  launchRecords,
  recoveryExecution,
  recoverySelection,
} from "./domain/diagnostics-facts.ts";
import {
  count,
  hostId,
  millis,
  positive,
  refusalText,
  subjectId,
  token,
} from "./domain/diagnostics-gates.ts";
import { listOf, object, oneOf, optional } from "./domain/gate.ts";
import type { Gate, Infer } from "./domain/gate.ts";
import { stableValue } from "./domain/stable-value.ts";

/** The last millisecond a `Date` can hold. */
const MAX_DATE_MS = 8_640_000_000_000_000;

const instant: Gate<number> = (raw) => {
  const ms = millis(raw);

  return ms !== undefined && ms <= MAX_DATE_MS ? ms : undefined;
};

/** One toolkit call as its own process saw it. */
const captureRecord = object({
  tool: token,
  action: token,
  /** The review kind that the caller named. */
  kind: optional(token),
  start: instant,
  /** What the end of the call adds; a killed call has none. */
  result: optional(
    object({
      end: instant,
      /** `ok`, or the reason of the failure. */
      outcome: optional(token),
      /** The summary of a refusal that the report lists. */
      message: optional(refusalText),
      recoverySelection: optional(recoverySelection),
      recoveryExecution: optional(recoveryExecution),
    })
  ),
  storageFailed: optional(count),
  host: optional(token),
  hostThread: optional(subjectId),
  hostId: optional(hostId),
  ...BUILD_SNAPSHOT,
  launches: optional(launchRecords),
  invocations: listOf(capturedInvocation),
});

export type CaptureRecord = Infer<typeof captureRecord>;

export type StoredCapture = CaptureRecord & { ref: string };

const failureMarker = object({
  kind: oneOf(["storage-failure"] as const),
  count: positive,
} satisfies Record<string, Gate<unknown>>);

/** The call's name in phase and workload tables: `tool-action`, with the kind for a review. */
export const callKeyOf = ({
  tool,
  action,
  kind,
}: Pick<CaptureRecord, "tool" | "action" | "kind">) =>
  `${tool}-${action}${tool === "review" ? `-${kind ?? "code"}` : ""}`;

/** The host stage a call belongs to; a review call maps by its review kind. */
export const callStageOf = ({
  tool,
  action,
  kind,
}: Pick<CaptureRecord, "tool" | "action" | "kind">): HostStage => {
  if (tool === "delegate") {
    return "delegate";
  }

  if (tool === "brief" && action === "verifier") {
    return "verification";
  }

  if (tool !== "review") {
    return "implementation";
  }

  if (kind === "plan") {
    return "plan review";
  }

  return kind === "design" ? "design review" : "code review";
};

// SECTION: Rows

const STORE = "diagnostics";
const PREFIX = `${STATE_DIR}/diagnostics/`;
const CAPTURE = ".json";
const FAILURE = ".json.failure.json";

/** Largest stored body, in UTF-8 bytes, that `readCapture` accepts. */
const MAX_CAPTURE_BYTES = 128 * 1024;

/** Saves one capture as its call proceeds. A failed save keeps the stored row and leaves a marker that counts the losses. */
export const captureWriter = (session: string) => {
  const ref = crypto.randomUUID();
  let storageFailed = 0;

  const put = (suffix: string, body: unknown) => {
    try {
      writeDb(session, (tx) => {
        putDoc(tx, STORE, `${PREFIX}${ref}${suffix}`, body);
      });

      return true;
    } catch {
      return false;
    }
  };

  return {
    ref,
    /** Whether the row now holds `record`. */
    save(record: CaptureRecord) {
      const saved = put(
        CAPTURE,
        captureRecord({
          ...record,
          ...(storageFailed > 0 && { storageFailed }),
        })
      );

      if (!saved) {
        storageFailed = Math.min(COUNTER_MAX, storageFailed + 1);
        put(FAILURE, { kind: "storage-failure", count: storageFailed });
      }

      return saved;
    },
  };
};

export const readCapture = (session: string, ref: string) => {
  const body = readDb(session, (db) =>
    getDoc(db, STORE, `${PREFIX}${ref}${CAPTURE}`)
  );

  // NOTE: re-serializing the parsed body reproduces the stored text byte for byte.
  return isRecord(body) &&
    Buffer.byteLength(JSON.stringify(body)) <= MAX_CAPTURE_BYTES
    ? captureRecord(body)
    : undefined;
};

const contentOf = (capture: StoredCapture) =>
  stableValue({ ...capture, ref: "" });

/** Every capture of the session by start; a tie goes by content, because refs are random. Throws when the store cannot be read. */
export const readCaptures = (session: string) => {
  const captures: StoredCapture[] = [];
  const failures = new Map<string, number>();
  let corrupt = 0;
  let markers = 0;

  const raise = (ref: string, lost: number) => {
    failures.set(ref, Math.max(failures.get(ref) ?? 0, lost));
  };

  for (const { key, body } of readDb(session, (db) =>
    listDocs(db, STORE, PREFIX)
  )) {
    if (key.endsWith(FAILURE)) {
      const marker = failureMarker(body);
      markers += 1;

      if (marker) {
        raise(key.slice(PREFIX.length, -FAILURE.length), marker.count);
      } else {
        corrupt += 1;
      }

      continue;
    }

    const record = captureRecord(body);

    if (record) {
      const ref = key.slice(PREFIX.length, -CAPTURE.length);
      captures.push({ ...record, ref });
      raise(ref, record.storageFailed ?? 0);
    } else {
      corrupt += 1;
    }
  }

  return {
    captures: captures.toSorted(
      (a, b) => a.start - b.start || contentOf(a).localeCompare(contentOf(b))
    ),
    corrupt,
    markers,
    storageFailed: [...failures.values()].reduce((sum, n) => sum + n, 0),
  };
};
