import crypto from "node:crypto";

import { isRecord, sortedJson } from "../lib/json.ts";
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
import { REVIEW_KINDS, reviewStageOf } from "./domain/ids.ts";

const MAX_DATE_MS = 8_640_000_000_000_000;

const instant: Gate<number> = (raw) => {
  const ms = millis(raw);

  return ms !== undefined && ms <= MAX_DATE_MS ? ms : undefined;
};

const captureRecord = object({
  tool: token,
  action: token,
  kind: optional(token),
  start: instant,
  /** Absent for a killed call. */
  result: optional(
    object({
      end: instant,
      /** `ok`, or the reason of the failure. */
      outcome: optional(token),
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
  /** A render that reached the walkthrough page; `storyAt` is when its story file was last written. */
  walkthrough: optional(object({ storyAt: optional(instant) })),
  invocations: listOf(capturedInvocation),
});

export type CaptureRecord = Infer<typeof captureRecord>;

export type StoredCapture = CaptureRecord & { ref: string };

const failureMarker = object({
  kind: oneOf(["storage-failure"] as const),
  count: positive,
} satisfies Record<string, Gate<unknown>>);

export const callKeyOf = ({
  tool,
  action,
  kind,
}: Pick<CaptureRecord, "tool" | "action" | "kind">) =>
  `${tool}-${action}${tool === "review" ? `-${kind ?? "code"}` : ""}`;

/** The host stage of each action: `review` takes the stage of its review kind, and null marks an action that is not captured, because it reads what the captures hold. A `report render` capture only dates the walkthrough work and names its agents, so no count of toolkit calls holds it. */
export const CALL_STAGES = {
  "delegate run": "delegate",
  "review run": "review",
  "report render": "walkthrough",
  "report complete": null,
  "brief render": "implementation",
  "brief explorer": "implementation",
  "brief fix-review-lite": "implementation",
  "brief orchestrator": "implementation",
  "worktree continue": "implementation",
  "worktree commit": "implementation",
  "worktree abort": "implementation",
  "worktree deliver": "implementation",
  "worktree reopen": "implementation",
  "worktree drop": "implementation",
  "worktree squash": "implementation",
  "worktree close": "implementation",
  "worktree cleanup": "implementation",
  "worktree create": "implementation",
  "worktree land": "implementation",
  "worktree abandon": "implementation",
  "check run": "implementation",
  "brief verifier": "verification",
  "ledger append": "implementation",
  "ledger query": "implementation",
  "doctor run": "implementation",
  "status show": "implementation",
  "lint run": "implementation",
  "diagnostics render": null,
} as const satisfies Readonly<Record<string, HostStage | "review" | null>>;

export type ToolAction = keyof typeof CALL_STAGES;

export const isToolAction = (name: string): name is ToolAction =>
  Object.hasOwn(CALL_STAGES, name);

export const callStageOf = ({
  tool,
  action,
  kind,
}: Pick<CaptureRecord, "tool" | "action" | "kind">): HostStage => {
  const name = `${tool} ${action}`;
  const stage = isToolAction(name) ? CALL_STAGES[name] : null;

  if (stage === "review") {
    return reviewStageOf(
      REVIEW_KINDS.find((known) => known === kind) ?? "code"
    );
  }

  // A stored capture can name an action that this version no longer has.
  return stage ?? "implementation";
};

// SECTION: Rows

const STORE = "diagnostics";
const PREFIX = `${STATE_DIR}/diagnostics/`;
const CAPTURE = ".json";
const FAILURE = ".json.failure.json";

const MAX_CAPTURE_BYTES = 128 * 1024;

/** A failed save keeps the stored row and leaves a marker that counts the losses. */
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
  sortedJson({ ...capture, ref: "" });

/** In start order; a tie goes by content, because refs are random. Throws when the store cannot be read. */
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
