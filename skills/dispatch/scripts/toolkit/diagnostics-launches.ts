import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { launchDigest } from "../lib/usage/dispatch-role.ts";
import type { StoredCapture } from "./capture-store.ts";
import { callKeyOf } from "./capture-store.ts";
import type { SubagentSpan } from "./diagnostics-hosts.ts";
import type { ReviewedRound, placesOf } from "./diagnostics-rounds.ts";
import { recordedModel, slotRunKey } from "./diagnostics-rounds.ts";
import { opt } from "./domain/defined.ts";
import { UNRECORDED_NAME } from "./domain/diagnostic-events.ts";
import type {
  InvocationFacts,
  CapturedInvocation,
} from "./domain/diagnostics-facts.ts";
import { nativePromptName, PROMPTS_DIR } from "./fanout/store.ts";
import type { SlotOutcome } from "./fanout/store.ts";
import { slotRecord } from "./review-state.ts";

const nativeRank = (row: InvocationFacts) => {
  if (row.nativeState === "completed") {
    return 3;
  }

  return row.nativeState === "invalid" || row.nativeState === "failed" ? 2 : 1;
};

const nativeStateOf = (
  outcome: SlotOutcome
): NonNullable<InvocationFacts["nativeState"]> => {
  if (outcome.state === "done") {
    return "completed";
  }

  if (outcome.state === "failed" || outcome.failure) {
    return "failed";
  }

  return outcome.error === undefined ? "pending" : "invalid";
};

/** Whether a descriptor's saved state is older than the terminal state its capture holds, as when the final slot save was interrupted. */
const outlives = (
  saved: InvocationFacts["nativeState"],
  captured: InvocationFacts["nativeState"]
): captured is "completed" | "failed" | "invalid" =>
  captured === "completed"
    ? saved === "pending" || saved === "invalid"
    : saved === "pending" && captured !== undefined && captured !== "pending";

/** Whether the slot had a native reviewer: its stored outcome says so, or a capture or the roster does and no CLI responder answered. */
const wasNative = (
  { target, outcome, responder }: ReturnType<typeof slotRecord>,
  captured: InvocationFacts | undefined
) =>
  responder?.native ??
  (outcome?.state === "native" ||
    target?.native === true ||
    captured !== undefined);

/** The native launch a slot outcome records, over the native row its captures left; `undefined` for a slot that only the CLI ran. */
const recordedNative = (
  { current, roster }: ReviewedRound,
  outcome: SlotOutcome,
  captured: InvocationFacts | undefined
): CapturedInvocation | undefined => {
  const record = slotRecord({ roster, slots: [outcome] }, outcome.slot);

  if (!wasNative(record, captured)) {
    return undefined;
  }

  const descriptor = outcome.state === "native" ? outcome : undefined;

  // The descriptor or the responder names the actor; without one, the latest captured actor stays, then the roster entry.
  const actor = descriptor ??
    record.responder ??
    captured ?? {
      platform: record.target?.platform ?? UNRECORDED_NAME,
      model: record.target?.model,
      effort: undefined,
    };

  const settings = {
    platform: actor.platform,
    model: recordedModel(actor.model),
    ...opt("effort", actor.effort),
  };

  const seen =
    captured !== undefined &&
    captured.platform === settings.platform &&
    captured.model === settings.model &&
    captured.effort === settings.effort
      ? captured
      : undefined;

  const state = nativeStateOf(outcome);

  const recorded = {
    outcome: state === "completed" ? "ok" : `native-${state}`,
    nativeState: state,
  };

  return {
    ...settings,
    launched: false,
    surface: "native",
    slot: outcome.slot,
    subject: current.subject,
    ...(descriptor && seen && outlives(state, seen.nativeState)
      ? { outcome: seen.outcome, nativeState: seen.nativeState }
      : recorded),
    ...opt("attempt", seen?.attempt),
  };
};

// Rows lacking any of subject, slot or start have no identity, so they are never treated as repeats.
const launchIdentityOf = (row: CapturedInvocation) =>
  row.subject === undefined ||
  row.slot === undefined ||
  row.startMs === undefined
    ? undefined
    : [row.subject, row.slot, row.startMs].join("|");

const nativeKey = (subject: string, slot: string | undefined) =>
  JSON.stringify([subject, slot]);

/** Every launch once: the CLI launches of the captures, then one native row per slot from its captures and its stored outcome. */
export const launchesOf = (
  captures: readonly StoredCapture[],
  rounds: readonly ReviewedRound[],
  places: ReturnType<typeof placesOf>
) => {
  const cli: InvocationFacts[] = [];
  const identities = new Set<string>();
  const native = new Map<string, { row: InvocationFacts; atMs: number }>();

  const add = (captured: CapturedInvocation, call: string, atMs: number) => {
    const place = places.get(captured.subject ?? "");

    const row: InvocationFacts = {
      ...captured,
      phase: place?.round.key ?? call,
      ...opt("reviewRound", place?.round.round),
      ...(place &&
        place.generation !== place.round.current && {
          superseded: true as const,
        }),
    };

    if (row.surface !== "native") {
      const identity = launchIdentityOf(row);

      // A recovered launch row repeats the row of the process that ended; the first captured copy wins.
      if (identity === undefined || !identities.has(identity)) {
        cli.push(row);
      }

      if (identity !== undefined) {
        identities.add(identity);
      }

      return;
    }

    const key = nativeKey(row.subject ?? row.phase, row.slot);
    const previous = native.get(key);

    // Later captures and saved descriptors replace settings; tied captures preserve terminal evidence.
    if (
      !previous ||
      atMs > previous.atMs ||
      (atMs === previous.atMs && nativeRank(row) >= nativeRank(previous.row))
    ) {
      native.set(key, { row, atMs });
    }
  };

  for (const capture of captures) {
    for (const row of capture.invocations) {
      add(row, callKeyOf(capture), capture.start);
    }
  }

  for (const round of rounds) {
    for (const outcome of round.current.slots) {
      const row = recordedNative(
        round,
        outcome,
        native.get(nativeKey(round.current.subject, outcome.slot))?.row
      );

      if (row) {
        add(row, round.key, Infinity);
      }
    }
  }

  return [...cli, ...[...native.values()].map(({ row }) => row)];
};

/** The launches, each native one with the span of the one host subagent whose first prompt names the slot's prompt file; zero or several matches leave it untimed. */
export const withNativeSpans = (
  session: string,
  rounds: readonly ReviewedRound[],
  spans: readonly SubagentSpan[],
  invocations: readonly InvocationFacts[]
) => {
  const spanOf = new Map<string, SubagentSpan>();

  for (const { roster, current } of spans.length > 0 ? rounds : []) {
    for (const { slot } of roster) {
      const prompt = launchDigest(
        toPosixPath(
          path.relative(
            session,
            path.join(current.dir, PROMPTS_DIR, nativePromptName(slot))
          )
        )
      );

      const [only, ...others] = spans.filter((span) =>
        span.files.includes(prompt)
      );

      if (only !== undefined && others.length === 0) {
        spanOf.set(slotRunKey({ subject: current.subject, slot }), only);
      }
    }
  }

  return invocations.map((row) => {
    const span =
      row.surface === "native" ? spanOf.get(slotRunKey(row)) : undefined;

    return span ? { ...row, startMs: span.startMs, endMs: span.endMs } : row;
  });
};
