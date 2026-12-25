import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { readCaptures } from "../../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import type { Fold } from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import { writeJson } from "../../../helpers/files.ts";
import {
  defined,
  listOf,
  narrow,
  optional,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import { sessionFixture } from "../../../helpers/session-world.ts";
import { minimalConfig } from "../../../helpers/skill-copy.ts";
import { missingDb } from "../../../helpers/usage-fs.ts";
import { ledgerRow } from "./ledger-row.ts";
import {
  clearCaptures,
  listCaptures,
  writeCapture,
  captureBody,
} from "./session.ts";

/** A session in memory whose skill config turns diagnostics on, or off. */
export const diagnosedSession = ({ enabled = true } = {}) => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");
  writeJson(
    path.join(skill, "config.jsonc"),
    minimalConfig({ diagnostics: enabled })
  );
  f.deps.skillRoot = skill;

  return f;
};

/** The capture bodies of `session` in name order. */
export const captureBodies = (session: string) =>
  listCaptures(session).map(({ body }) => {
    assert.ok(isRecord(body));

    return body;
  });

/** What the store reads back when `fields` join a capture body. */
export const readBack = (session: string, fields: unknown) => {
  clearCaptures(session);
  writeCapture(session, "probe.json", {
    ...captureBody("delegate-run", { start: 0, end: 1 }),
    ...(isRecord(fields) && fields),
  });

  return defined(readCaptures(session).captures[0]);
};

/** The one capture of `session`. */
export const onlyCapture = (session: string) => {
  const [capture, ...rest] = captureBodies(session);
  assert.deepEqual(rest, []);

  return defined(capture);
};

const launchEntry = withFields({ role: text, file: text });

/** The launch records a capture holds; undefined when it holds none. */
export const launchesOf = (capture: unknown) =>
  narrow(capture, withFields({ launches: optional(listOf(launchEntry)) }))
    .launches;

export const isoTime = (ms: number) => new Date(ms).toISOString();

export const finding = (
  id: string,
  marker: {
    recurrence?: { of: string };
    unresolved?: { of: string };
    severity?: string;
    sources?: string[];
  } = {}
) => ({
  id,
  severity: marker.severity ?? "SHOULD",
  category: "correctness",
  locus: "scripts/dispatch.ts:L1",
  defect: `Finding ${id} describes a repeat`,
  proposedFix: `Resolve ${id}`,
  sources: marker.sources ?? ["claude[0]"],
  scope: "in",
  ...(marker.recurrence && { recurrence: marker.recurrence }),
  ...(marker.unresolved && { unresolved: marker.unresolved }),
});

export const roundSubject = (
  session: string,
  review: string,
  round: number,
  generation = 1
) =>
  crypto
    .createHash("sha256")
    .update(
      path.join(
        session,
        ".state",
        "reviews",
        review,
        `round-${round}`,
        `gen-${generation}`
      )
    )
    .digest("hex")
    .slice(0, 16);

export const workloadCapture = (
  session: string,
  name: string,
  times: { start: number; end?: number },
  call: string,
  invocations: unknown[] = [],
  meta: { host?: string; hostId?: string; hostThread?: string } = {}
) => {
  writeCapture(
    session,
    `${name}.json`,
    captureBody(call, { ...times, ...meta, invocations })
  );
};

export const reviewRun = (subject: string) => ({
  subject,
  attempt: 1,
  platform: "claude",
  model: "m",
  surface: "cli",
  launched: true,
  outcome: "ok",
  slot: "claude[0]",
});

export const usageLine = (
  id: string,
  at: number,
  input: number,
  output: number
) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: {
      id,
      model: "m",
      usage: { input_tokens: input, output_tokens: output },
    },
  });

// Claude host thread plus one subagent transcript, read through the injected filesystem port.
export const claudeHostDeps = (
  f: ReturnType<typeof sessionFixture>,
  input: { clock: number; main: string[]; subagent?: string[] }
) => {
  const main = Buffer.from(input.main.join("\n"));
  const subagent = Buffer.from((input.subagent ?? []).join("\n"));

  return {
    ...f.deps,
    clock: () => input.clock,
    env: { CLAUDE_CODE_SESSION_ID: "host-1" },
    hostUsageFs: {
      list: (dir: string) => {
        if (dir.endsWith("projects")) {
          return ["p"];
        }

        return dir.endsWith("subagents") ? ["agent-1.jsonl"] : [];
      },
      stat: (file: string) => {
        if (file.endsWith("host-1.jsonl")) {
          return { size: main.length, mtimeMs: input.clock };
        }

        return file.endsWith("agent-1.jsonl")
          ? { size: subagent.length, mtimeMs: input.clock }
          : null;
      },
      read: (file: string) =>
        file.endsWith("agent-1.jsonl") ? subagent : main,
      decompress: null,
      readDb: missingDb,
    },
  };
};

export const choiceRuling = (
  seq: number,
  subject: string,
  ruling: string,
  extra: Record<string, string> = {}
) => ({
  seq,
  key: `ruling-${seq}`,
  at: "2026-01-01T00:00:00Z",
  kind: "ruling" as const,
  by: "orchestrator",
  data: { subject, ruling, rationale: "Checked against the source.", ...extra },
});

export const choiceFold = (
  ...records: ReturnType<typeof choiceRuling>[]
): Fold => ({ records, lastSeq: records.length });

const STAGE_T0 = Date.parse("2026-11-01T10:00:00.000Z");

export const stageMin = (minutes: number) => STAGE_T0 + minutes * 60_000;

export const stageRecord = (
  seq: number,
  kind: string,
  minutes: number,
  data: JsonObject
) =>
  ledgerRow({
    seq,
    key: `${kind}-${seq}`,
    by: "tool",
    kind,
    at: isoTime(stageMin(minutes)),
    data,
  });

export const cycleRecord = (
  seq: number,
  minutes: number,
  cycle: number,
  extra: JsonObject = {}
) =>
  stageRecord(seq, "integrate", minutes, {
    phase: "verification",
    cycle,
    outcome: "proved",
    claims: [`verification/${cycle}/claims.json`],
    ...extra,
  });

export const launchDigest = (relativePath: string) =>
  crypto.createHash("sha256").update(relativePath).digest("hex").slice(0, 16);

// NOTE: a worker render on a detected host refuses an invalid config, so a hosted fixture config carries the required reasoning table.
export const HOSTED_CONFIG = {
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
};

export const attempt = (
  subject: string,
  input: {
    slot: string;
    platform: string;
    model: string;
    attempt?: number;
    targetSlot?: string;
    outcome?: string;
    launched?: boolean;
    tokens?: number;
  }
) => ({
  subject,
  attempt: input.attempt ?? 1,
  platform: input.platform,
  model: input.model,
  mode: "cli",
  surface: "cli",
  launched: input.launched ?? true,
  outcome: input.outcome ?? "ok",
  slot: input.slot,
  ...((input.targetSlot ?? "").length > 0 && { targetSlot: input.targetSlot }),
  ...(!(input.tokens === undefined) && {
    usage: { input: input.tokens, output: 0 },
  }),
});
